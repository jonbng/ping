import { expect, test } from "bun:test";
import { asHttp, connectOutbound } from "../workers/src/do/outboundSocket";

test("outbound websocket fetch uses http(s), which workerd can upgrade", () => {
  expect(asHttp("wss://api.elevenlabs.io/v1/speech-to-text/realtime?model_id=scribe_v3_live&audio_format=pcm_16000")).toBe(
    "https://api.elevenlabs.io/v1/speech-to-text/realtime?model_id=scribe_v3_live&audio_format=pcm_16000",
  );
  expect(asHttp("ws://127.0.0.1:9/realtime")).toBe("http://127.0.0.1:9/realtime");
  expect(asHttp("https://api.elevenlabs.io/v1/speech-to-text/realtime")).toBe("https://api.elevenlabs.io/v1/speech-to-text/realtime");
});

test("connectOutbound holds the caller until the upgrade fails", async () => {
  const original = globalThis.fetch;
  let seen = "";
  let rejectFetch: (e: unknown) => void = () => {};
  globalThis.fetch = ((input: string | URL | Request) => {
    seen = String(input);
    return new Promise<Response>((_resolve, reject) => {
      rejectFetch = reject;
    });
  }) as typeof fetch;
  try {
    const held: Promise<unknown>[] = [];
    const sock = connectOutbound("wss://api.elevenlabs.io/v1/speech-to-text/realtime?x=1", { "xi-api-key": "k" }, (p) => held.push(p));
    expect(seen).toBe("https://api.elevenlabs.io/v1/speech-to-text/realtime?x=1");
    expect(held).toHaveLength(1);
    let settled = false;
    void Promise.resolve(held[0]).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    sock.close(); // the socket never arrived: the hold releases and the fetch is dropped
    await held[0];
    expect(settled).toBe(true);
    rejectFetch(new Error("cancelled"));
  } finally {
    globalThis.fetch = original;
  }
});
