import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db";
import { BunMessageLog } from "../src/history.bun";
import type { StoredMessage } from "../src/messageStore";
import { encodeFrame } from "../src/protocol";
import { startRelay, type Relay } from "../src/server";
import { OpenAiTranscriber, TranscriptionQueue, type Transcriber } from "../src/transcribe";

let relay: Relay | undefined;
let dir: string | undefined;
afterEach(() => {
  relay?.stop();
  relay = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const silent = () => {};

test("OpenAiTranscriber sends model + file and returns trimmed text", async () => {
  let url = "";
  let init: RequestInit | undefined;
  const fakeFetch = (async (u: any, i: any) => {
    url = String(u);
    init = i;
    return new Response(JSON.stringify({ text: " hej " }), { status: 200 });
  }) as unknown as typeof fetch;
  const t = new OpenAiTranscriber("sk-secret", { fetchFn: fakeFetch });
  const text = await t.transcribe(new Uint8Array([1, 2, 3]), "audio/wav");
  expect(text).toBe("hej");
  expect(url).toBe("https://api.openai.com/v1/audio/transcriptions");
  expect((init!.headers as Record<string, string>).Authorization).toBe("Bearer sk-secret");
  const form = init!.body as FormData;
  expect(form.get("model")).toBe("gpt-transcribe");
  expect(form.getAll("languages[]")).toEqual([]);
  expect(form.get("prompt")).toBeNull();
  const file = form.get("file") as File;
  expect(file.name.endsWith(".wav")).toBe(true);
  expect(file.type).toBe("audio/wav");
  expect(file.size).toBe(3);
});

test("OpenAiTranscriber sends languages, the prompt and cleaned keywords", async () => {
  let form: FormData | undefined;
  const fakeFetch = (async (_u: any, i: any) => ((form = i.body), new Response('{"text":"x"}'))) as unknown as typeof fetch;
  const t = new OpenAiTranscriber("k", { fetchFn: fakeFetch, languages: ["da", "en"] });
  await t.transcribe(new Uint8Array([1]), "audio/wav", { prompt: "A voice message from Ann to Bo.", keywords: ["Ann", "Bo", "Ann", "<b>Ole\n", " "] });
  expect(form!.getAll("languages[]")).toEqual(["da", "en"]);
  expect(form!.get("prompt")).toBe("A voice message from Ann to Bo.");
  expect(form!.getAll("keywords[]")).toEqual(["Ann", "Bo", "b Ole"]);
});

test("OpenAiTranscriber throws with status and body, never the key", async () => {
  const fakeFetch = (async () => new Response("bad things", { status: 401 })) as unknown as typeof fetch;
  const t = new OpenAiTranscriber("sk-secret", { fetchFn: fakeFetch });
  const err = await t.transcribe(new Uint8Array([1]), "audio/wav").catch((e) => e as Error);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toContain("401");
  expect((err as Error).message).toContain("bad things");
  expect((err as Error).message).not.toContain("sk-secret");
});

test("queue retries once, then marks failed; later jobs still run", async () => {
  const saved: [string, string, string | undefined][] = [];
  const calls: string[] = [];
  const logs: string[] = [];
  const transcriber: Transcriber = {
    transcribe: async (bytes) => {
      calls.push(String(bytes[0]));
      if (bytes[0] === 1) throw new Error("boom");
      return "ok";
    },
  };
  const q = new TranscriptionQueue({
    transcriber,
    load: async (id) => ({ bytes: new Uint8Array([id === "bad" ? 1 : 2]), mime: "audio/wav" }),
    save: (id, status, text) => {
      saved.push([id, status, text]);
    },
    log: (l) => logs.push(l),
  });
  q.enqueue("bad");
  q.enqueue("good");
  await q.idle();
  expect(calls).toEqual(["1", "1", "2"]);
  expect(saved).toEqual([
    ["bad", "failed", undefined],
    ["good", "done", "ok"],
  ]);
  expect(logs.some((l) => l.startsWith("[transcribe] bad FAILED"))).toBe(true);
});

test("a save that throws on done does not retry the transcription", async () => {
  let calls = 0;
  const logs: string[] = [];
  const saved: string[] = [];
  const q = new TranscriptionQueue({
    transcriber: { transcribe: async () => (++calls, "ok") },
    load: async () => ({ bytes: new Uint8Array([2]), mime: "audio/wav" }),
    save: (id, status) => {
      saved.push(`${id}:${status}`);
      if (status === "done") throw new Error("disk full");
    },
    log: (l) => logs.push(l),
  });
  q.enqueue("m1");
  q.enqueue("m2");
  await q.idle();
  expect(calls).toBe(2); // one per job
  expect(saved).toEqual(["m1:done", "m2:done"]);
  expect(logs.filter((l) => l.startsWith("[transcribe] m1 SAVE FAILED")).length).toBe(1);
  expect(logs.some((l) => l.includes("m1 FAILED"))).toBe(false);
});

test("a hung OpenAI request times out, the job fails and the next job runs", async () => {
  let n = 0;
  const hang = ((_u: any, init: RequestInit) =>
    ++n > 2 ? Promise.resolve(new Response('{"text":"ok"}')) : new Promise((_res, rej) => {
      init.signal!.addEventListener("abort", () => rej(init.signal!.reason));
    })) as unknown as typeof fetch;
  const saved: string[] = [];
  const q = new TranscriptionQueue({
    transcriber: new OpenAiTranscriber("k", { fetchFn: hang, timeoutMs: 20 }),
    load: async (id) => (id === "next" ? { bytes: new Uint8Array([2]), mime: "audio/wav" } : { bytes: new Uint8Array([1]), mime: "audio/wav" }),
    save: (id, status) => {
      saved.push(`${id}:${status}`);
    },
    log: silent,
  });
  q.enqueue("hung");
  q.enqueue("next");
  await q.idle();
  expect(saved).toEqual(["hung:failed", "next:done"]); // hung: 2 attempts both abort
});

test("OpenAiTranscriber truncates long error bodies", async () => {
  const f = (async () => new Response("x".repeat(1000), { status: 500 })) as unknown as typeof fetch;
  const err = await new OpenAiTranscriber("k", { fetchFn: f }).transcribe(new Uint8Array([1]), "audio/wav").catch((e) => e as Error);
  expect((err as Error).message.length).toBeLessThan(300);
});

test("queue marks failed when load returns nothing", async () => {
  const saved: string[] = [];
  const q = new TranscriptionQueue({
    transcriber: { transcribe: async () => "x" },
    load: async () => undefined,
    save: (id, status) => {
      saved.push(`${id}:${status}`);
    },
    log: silent,
  });
  q.enqueue("gone");
  await q.idle();
  expect(saved).toEqual(["gone:failed"]);
});

test("no transcriber → none", async () => {
  const saved: [string, string, string | undefined][] = [];
  const q = new TranscriptionQueue({
    load: async () => {
      throw new Error("must not load");
    },
    save: (id, status, text) => {
      saved.push([id, status, text]);
    },
  });
  q.enqueue("m1");
  expect(saved).toEqual([["m1", "none", undefined]]);
  await q.idle();
});

test("relay started over a DB with pending rows re-queues them and emits transcript events", async () => {
  dir = mkdtempSync(join(tmpdir(), "ping-transcribe-"));
  const dbPath = join(dir, "t.sqlite");
  const audioDir = join(dir, "audio");
  const db = openDb(dbPath);
  const log = new BunMessageLog(db, audioDir);
  const m: StoredMessage = {
    msgId: "m1", from: "a", to: "b", senderName: "A", codec: "pcm16/16000", startedAt: 1000, endedAt: 2000,
    frames: Array.from({ length: 50 }, (_, seq) =>
      encodeFrame({ seq, captureOffsetMs: seq * 20, payload: new Uint8Array(640).fill(1) })),
  };
  await log.started({ msgId: "m1", from: "a", to: "b", codec: m.codec, startedAt: 1000 });
  await log.ended(m);
  expect((await log.get("m1"))!.transcriptStatus).toBe("pending");
  db.close();

  let sawBytes = 0;
  relay = await startRelay({
    port: 0,
    secret: "s",
    dbPath,
    audioDir,
    log: silent,
    router: { wake: async () => ({ via: "none", sentAt: Date.now() }), notifyMissed: async () => {}, attachControl: () => () => {} },
    transcriber: {
      transcribe: async (bytes, mime) => {
        sawBytes = bytes.length;
        expect(mime).toBe("audio/wav");
        return "hello";
      },
    },
  });
  const events: any[] = [];
  relay.hub.subscribe("a", (e) => events.push(e));
  relay.hub.subscribe("b", (e) => events.push(e));
  await relay.transcriptions.idle();
  expect(sawBytes).toBe(44 + 32000);
  expect(await relay.messages.get("m1")).toMatchObject({ transcriptStatus: "done", transcript: "hello" });
  expect(events).toEqual([
    { type: "transcript", msgId: "m1", status: "done", text: "hello" },
    { type: "transcript", msgId: "m1", status: "done", text: "hello" },
  ]);
});
