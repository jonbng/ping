import { expect, test } from "bun:test";
import { ElevenLabsPhraseTranslator, LiveVoiceTranslation } from "../src/liveTranslation";
import { decodeFrame } from "../src/protocol";

test("Creator pipeline requests Danish speech as wire-compatible PCM", async () => {
  const urls: string[] = [];
  const translator = new ElevenLabsPhraseTranslator("voice-key", "text-key", undefined, undefined, async (url, init) => {
    urls.push(url);
    const body = JSON.parse(init!.body as string);
    if (urls.length === 1) {
      expect(body.messages[0].content).toContain("da");
      return Response.json({ choices: [{ message: { content: "Hej verden." } }] });
    }
    expect(body.text).toBe("Hej verden.");
    expect(body.language_code).toBe("da");
    return new Response(new Uint8Array(640));
  });
  expect((await translator.speak("Hello world.", "da", new AbortController().signal)).length).toBe(640);
  expect(urls[1]).toContain("output_format=pcm_16000");
});
test("ordered phrases never repeat partial text, and final speech is not dropped", async () => {
  const spoken: string[] = [];
  const frames: Uint8Array[] = [];
  const voice = new LiveVoiceTranslation({ speak: async (text) => { spoken.push(text); return new Uint8Array(1280); } }, "da", (frame) => { frames.push(frame); return true; }, () => { throw new Error("must not fail"); });
  voice.text("Hello.");
  voice.text("Hello.");
  voice.text("Hello. A final phrase");
  await voice.finish("Hello. A final phrase");
  expect(spoken).toEqual(["Hello.", "A final phrase"]);
  expect(frames.map((frame) => decodeFrame(frame).seq)).toEqual([0, 1, 2, 3]);
  expect(decodeFrame(frames[3]!).captureOffsetMs).toBe(60);
});
test("switching off during synthesis drops late translated audio", async () => {
  let done!: (audio: Uint8Array) => void;
  let active = true;
  let frames = 0;
  const voice = new LiveVoiceTranslation({ speak: () => new Promise((resolve) => { done = resolve; }) }, "da", () => { frames++; return true; }, () => {}, () => active);
  const finished = voice.finish("Hello.");
  await Promise.resolve();
  active = false;
  done(new Uint8Array(640));
  await finished;
  expect(frames).toBe(0);
});
test("provider errors report failure without sending original speech", async () => {
  let failures = 0;
  let frames = 0;
  const voice = new LiveVoiceTranslation({ speak: async () => { throw new Error("no credits"); } }, "da", () => { frames++; return true; }, () => { failures++; });
  await voice.finish("Hello.");
  expect(failures).toBe(1);
  expect(frames).toBe(0);
});
