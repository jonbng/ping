import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bytesToBase64 } from "../src/base64";
import { encodeFrame } from "../src/protocol";
import { ElevenLabsRealtimeTranscriber, type LiveTranscript, type SocketLike, type StreamingTranscriber } from "../src/realtime";
import { startRelay, type Relay } from "../src/server";

const pcm = (...samples: number[]) => {
  const b = new Uint8Array(samples.length * 2);
  const v = new DataView(b.buffer);
  samples.forEach((s, i) => v.setInt16(i * 2, s, true));
  return b;
};

class FakeSocket implements SocketLike {
  sent: any[] = [];
  closed = false;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  send(d: string) {
    this.sent.push(JSON.parse(d));
  }
  close() {
    this.closed = true;
  }
  emit(e: unknown) {
    this.onmessage?.({ data: JSON.stringify(e) });
  }
}

function realtime(finalTimeoutMs = 1000) {
  let sock!: FakeSocket;
  let headers: Record<string, string> = {};
  let url = "";
  const t = new ElevenLabsRealtimeTranscriber("xi-x", {
    finalTimeoutMs,
    connect: (u, h) => {
      url = u;
      headers = h;
      return (sock = new FakeSocket());
    },
  });
  const texts: string[] = [];
  const s = t.open((x) => texts.push(x));
  return { s, sock, texts, url, headers };
}

describe("ElevenLabsRealtimeTranscriber", () => {
  test("configures a 16 kHz scribe_v3_live session, holds audio until it starts, streams text, commits at the end", async () => {
    const { s, sock, texts, url, headers } = realtime();
    expect(url).toBe("wss://api.elevenlabs.io/v1/speech-to-text/realtime?model_id=scribe_v3_live&audio_format=pcm_16000&commit_strategy=manual");
    expect(headers["xi-api-key"]).toBe("xi-x");
    s.push(pcm(1, 2, 3, 4));
    expect(sock.sent).toEqual([]); // held until the session has started
    sock.emit({ message_type: "session_started" });
    expect(sock.sent).toEqual([{ message_type: "input_audio_chunk", audio_base_64: bytesToBase64(pcm(1, 2, 3, 4)), commit: false, sample_rate: 16000 }]);
    s.push(pcm(5, 6));
    expect(sock.sent.at(-1)).toMatchObject({ audio_base_64: bytesToBase64(pcm(5, 6)), commit: false });
    sock.emit({ message_type: "partial_transcript", text: " Hej" });
    sock.emit({ message_type: "partial_transcript", text: " Hej Maja" });
    sock.emit({ message_type: "partial_transcript", text: "" }); // keepalive: nothing new
    expect(texts).toEqual(["Hej", "Hej Maja"]); // later partials replace earlier ones
    const done = s.finish();
    expect(sock.sent.at(-1)).toEqual({ message_type: "input_audio_chunk", audio_base_64: "", commit: true, sample_rate: 16000 });
    sock.emit({ message_type: "committed_transcript", text: " Hej Maja. " });
    expect(await done).toBe("Hej Maja.");
    expect(sock.closed).toBe(true);
  });

  test("languages and keyterms go in the URL; the prompt rides the first chunk", () => {
    let sock!: FakeSocket;
    let url = "";
    const t = new ElevenLabsRealtimeTranscriber("k", { languages: ["da", "en"], connect: (u) => ((url = u), (sock = new FakeSocket())) });
    const s = t.open(() => {}, { prompt: "A voice message from Ann to Bo.", keywords: ["Ann", "Bo", "Ann"] });
    expect(url).toBe(
      "wss://api.elevenlabs.io/v1/speech-to-text/realtime?model_id=scribe_v3_live&audio_format=pcm_16000&commit_strategy=manual"
        + "&language_code=da&secondary_languages=en&multilang_mode=true&keyterms=Ann&keyterms=Bo",
    );
    sock.emit({ message_type: "session_started" });
    s.push(pcm(1, 2));
    expect(sock.sent[0]).toMatchObject({ previous_text: "A voice message from Ann to Bo." });
    s.push(pcm(3, 4));
    expect(sock.sent[1]).not.toHaveProperty("previous_text"); // only the first chunk may carry it
  });

  test("ending before the session has started commits once it does", async () => {
    const { s, sock } = realtime();
    s.push(pcm(1, 2));
    const done = s.finish();
    sock.emit({ message_type: "session_started" });
    expect(sock.sent).toEqual([
      { message_type: "input_audio_chunk", audio_base_64: bytesToBase64(pcm(1, 2)), commit: false, sample_rate: 16000 },
      { message_type: "input_audio_chunk", audio_base_64: "", commit: true, sample_rate: 16000 },
    ]);
    sock.emit({ message_type: "committed_transcript", text: "ok" });
    expect(await done).toBe("ok");
  });

  test("segments the model commits itself (long audio) join into the final text", async () => {
    const { s, sock, texts } = realtime();
    sock.emit({ message_type: "session_started" });
    s.push(pcm(1, 2));
    sock.emit({ message_type: "committed_transcript", text: "first part" }); // auto-commit at ~36 s
    sock.emit({ message_type: "partial_transcript", text: "and " });
    expect(texts).toEqual(["first part and"]);
    const done = s.finish();
    sock.emit({ message_type: "committed_transcript", text: " second part " });
    expect(await done).toBe("first part second part");
  });

  test("a partial delivered as bytes or a blob still streams", async () => {
    const { sock, texts } = realtime();
    const started = new TextEncoder().encode(JSON.stringify({ message_type: "session_started" }));
    sock.onmessage?.({ data: started });
    const partial = new Blob([JSON.stringify({ message_type: "partial_transcript", text: " Hej" })]);
    await sock.onmessage?.({ data: partial });
    expect(texts).toEqual(["Hej"]);
  });

  test("an error, a dropped socket or no committed transcript rejects finish()", async () => {
    const a = realtime();
    a.sock.emit({ message_type: "error", error: "nope" });
    await expect(a.s.finish()).rejects.toThrow("nope");

    const b = realtime();
    const pending = b.s.finish();
    b.sock.onclose?.({ code: 1006 });
    await expect(pending).rejects.toThrow("closed");

    const c = realtime(20);
    c.sock.emit({ message_type: "session_started" });
    await expect(c.s.finish()).rejects.toThrow("no committed transcript");

    const d = realtime();
    d.sock.emit({ message_type: "auth_error", error: "bad key" });
    await expect(d.s.finish()).rejects.toThrow("bad key");
  });
});

// ── Relay wiring ──

const SECRET = "s3cret";
let relay: Relay | undefined;
const sockets: WebSocket[] = [];
afterEach(() => {
  for (const s of sockets.splice(0)) s.close();
  relay?.stop();
  relay = undefined;
});

/** Says "w0 w1 …" one word per frame, and finishes with `final` (or fails). */
function fakeStreaming(final: string | Error) {
  const pushed: number[] = [];
  const t: StreamingTranscriber & { aborted: number } = {
    aborted: 0,
    open(onText): LiveTranscript {
      const words: string[] = [];
      return {
        push: (p) => {
          pushed.push(p.length);
          words.push(`w${words.length}`);
          onText(words.join(" "));
        },
        finish: () => (final instanceof Error ? Promise.reject(final) : Promise.resolve(final)),
        abort: () => void t.aborted++,
      };
    },
  };
  return { t, pushed };
}

async function boot(extra: Partial<Parameters<typeof startRelay>[0]>) {
  relay = await startRelay({
    port: 0,
    secret: SECRET,
    waitForStartMs: 200,
    liveGraceMs: 20,
    audioDir: mkdtempSync(join(tmpdir(), "rt-srv-")),
    router: { wake: async () => ({ via: "none", sentAt: Date.now() }), notifyMissed: async () => {}, attachControl: () => () => {} },
    log: () => {},
    ...extra,
  });
  const a = await relay.users.create({ name: "Ann", color: "#ff6b4a", eyes: "dots", shape: "round" });
  const b = await relay.users.create({ name: "Bo", color: "#4aa8ff", eyes: "wide", shape: "bean" });
  await relay.users.addFriendship(a.user.id, b.user.id);
  const q = (id: string, t: string) => `deviceId=${id}&token=${t}&secret=${SECRET}`;
  return { ws: `ws://localhost:${relay.port}`, A: a.user.id, B: b.user.id, tA: a.token, tB: b.token, qA: q(a.user.id, a.token), qB: q(b.user.id, b.token) };
}

type Conn = { ws: WebSocket; texts: any[] };
function open(url: string): Promise<Conn> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    sockets.push(ws);
    const c: Conn = { ws, texts: [] };
    ws.onmessage = (e) => typeof e.data === "string" && c.texts.push(JSON.parse(e.data));
    ws.onopen = () => resolve(c);
    ws.onerror = () => reject(new Error("ws error"));
  });
}
const send = (c: Conn, m: unknown) => c.ws.send(JSON.stringify(m));
const start = (msgId: string, from: string, to: string, mode?: "live") => ({ type: "start", msgId, from, to, codec: "pcm16/16000", clientPressAt: 0, ...(mode ? { mode } : {}) });
const frame = (seq: number) => encodeFrame({ seq, captureOffsetMs: seq * 20, payload: new Uint8Array(640) });
const tick = (ms = 40) => Bun.sleep(ms);

describe("relay streaming transcripts", () => {
  test("a message's text streams to both people (duplicate frames skipped); a final pass over the audio is saved", async () => {
    const { t: streaming, pushed } = fakeStreaming("streamed words");
    const contexts: any[] = [];
    const t = await boot({ streamingTranscriber: streaming, transcriber: { transcribe: async (_b, _m, ctx) => (contexts.push(ctx), "final words") } });
    const evA = await open(`${t.ws}/events?secret=${SECRET}&token=${t.tA}`);
    const evB = await open(`${t.ws}/events?secret=${SECRET}&token=${t.tB}`);
    const tx = await open(`${t.ws}/tx?${t.qA}`);
    send(tx, start("m1", t.A, t.B));
    await tick();
    for (const seq of [0, 1, 1, 2]) tx.ws.send(frame(seq));
    await tick();
    send(tx, { type: "end" });
    await tick(80);
    expect(pushed).toEqual([640, 640, 640]);
    for (const ev of [evA, evB]) {
      const tr = ev.texts.filter((e) => e.type === "transcript");
      expect(tr.map((e) => [e.status, e.text])).toEqual([["partial", "w0"], ["partial", "w0 w1"], ["partial", "w0 w1 w2"], ["done", "final words"]]);
    }
    expect(await relay!.messages.get("m1")).toMatchObject({ transcriptStatus: "done", transcript: "final words" });
    expect(contexts).toEqual([{ prompt: "A voice message from Ann to their friend Bo.", keywords: ["Ann", "Bo", "Bo", "Ann"] }]);
  });

  test("when the final pass fails, the streamed text is saved", async () => {
    const { t: streaming } = fakeStreaming("streamed words");
    const t = await boot({ streamingTranscriber: streaming, transcriber: { transcribe: async () => { throw new Error("down"); } } });
    const tx = await open(`${t.ws}/tx?${t.qA}`);
    send(tx, start("m4", t.A, t.B));
    await tick();
    tx.ws.send(frame(0));
    send(tx, { type: "end" });
    await tick(80);
    expect(await relay!.messages.get("m4")).toMatchObject({ transcriptStatus: "done", transcript: "streamed words" });
  });

  test("when the stream fails, the saved audio is transcribed instead", async () => {
    const { t: streaming } = fakeStreaming(new Error("boom"));
    const t = await boot({ streamingTranscriber: streaming, transcriber: { transcribe: async () => "from batch" } });
    const tx = await open(`${t.ws}/tx?${t.qA}`);
    send(tx, start("m2", t.A, t.B));
    await tick();
    tx.ws.send(frame(0));
    send(tx, { type: "end" });
    await tick(80);
    await relay!.transcriptions.idle();
    expect(await relay!.messages.get("m2")).toMatchObject({ transcriptStatus: "done", transcript: "from batch" });
  });

  test("a discarded (empty) message drops its stream", async () => {
    const { t: streaming } = fakeStreaming("x");
    const t = await boot({ streamingTranscriber: streaming });
    const tx = await open(`${t.ws}/tx?${t.qA}`);
    send(tx, start("m3", t.A, t.B));
    await tick();
    send(tx, { type: "end" });
    await tick(80);
    expect(streaming.aborted).toBe(1);
  });

  test("latched talk streams each utterance's line into the open stretch", async () => {
    const { t: streaming } = fakeStreaming("hello there");
    const t = await boot({ streamingTranscriber: streaming });
    const ctlA = await open(`${t.ws}/ctl?${t.qA}`);
    const ctlB = await open(`${t.ws}/ctl?${t.qB}`);
    send(ctlA, { type: "here", on: true });
    send(ctlB, { type: "here", on: true });
    await tick();
    const evB = await open(`${t.ws}/events?secret=${SECRET}&token=${t.tB}`);
    send(ctlA, { type: "latch", with: t.B, on: true });
    await tick();
    const stretchId = relay!.live.stretchBetween(t.A, t.B)!;
    const tx = await open(`${t.ws}/tx?${t.qA}`);
    send(tx, start("u1", t.A, t.B, "live"));
    await tick();
    tx.ws.send(frame(0));
    tx.ws.send(frame(1));
    await tick();
    send(tx, { type: "end" });
    await tick(80);
    const utts = evB.texts.filter((e) => e.type === "utterance");
    expect(utts.map((e) => [e.stretchId, e.utterance.id, e.utterance.speaker, e.utterance.status, e.utterance.text])).toEqual([
      [stretchId, "u1", t.A, "pending", "w0"],
      [stretchId, "u1", t.A, "pending", "w0 w1"],
      [stretchId, "u1", t.A, "done", "hello there"],
    ]);
    expect(await relay!.messages.get("u1")).toBeUndefined();
    send(ctlA, { type: "latch", with: t.B, on: false });
    await tick(80);
    await relay!.liveIdle();
    expect((await relay!.liveLog.get(stretchId))!.utterances.map((u) => u.text)).toEqual(["hello there"]);
  });
});
