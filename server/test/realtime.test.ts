import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeFrame } from "../src/protocol";
import { OpenAiRealtimeTranscriber, Upsampler, type LiveTranscript, type SocketLike, type StreamingTranscriber } from "../src/realtime";
import { startRelay, type Relay } from "../src/server";

const pcm = (...samples: number[]) => {
  const b = new Uint8Array(samples.length * 2);
  const v = new DataView(b.buffer);
  samples.forEach((s, i) => v.setInt16(i * 2, s, true));
  return b;
};

describe("Upsampler", () => {
  test("3 samples out for every 2 in, interpolated, the same however the input is split", () => {
    const whole = new Upsampler();
    const all = [...whole.push(pcm(0, 300, 600, 900, 1200)), ...whole.flush()];
    expect(all).toEqual([0, 200, 400, 600, 800, 1000, 1200]);
    const split = new Upsampler();
    const bytes = pcm(0, 300, 600, 900, 1200);
    const parts = [bytes.subarray(0, 3), bytes.subarray(3, 5), bytes.subarray(5)].flatMap((p) => [...split.push(p)]);
    expect([...parts, ...split.flush()]).toEqual(all);
  });

  test("negative samples survive", () => {
    const u = new Upsampler();
    expect([...u.push(pcm(-300, -300, -300)), ...u.flush()]).toEqual([-300, -300, -300, -300]);
  });
});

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
  types() {
    return this.sent.map((m) => m.type);
  }
}

function realtime(finalTimeoutMs = 1000) {
  let sock!: FakeSocket;
  let headers: Record<string, string> = {};
  let url = "";
  const t = new OpenAiRealtimeTranscriber("sk-x", {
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

describe("OpenAiRealtimeTranscriber", () => {
  test("configures a 24 kHz gpt-live-transcribe session, holds audio until it's ready, streams text, commits at the end", async () => {
    const { s, sock, texts, url, headers } = realtime();
    expect(url).toBe("wss://api.openai.com/v1/realtime?intent=transcription");
    expect(headers.Authorization).toBe("Bearer sk-x");
    s.push(pcm(1, 2, 3, 4));
    expect(sock.sent).toEqual([]);
    sock.emit({ type: "session.created" });
    expect(sock.sent[0]).toEqual({
      type: "session.update",
      session: { type: "transcription", audio: { input: { format: { type: "audio/pcm", rate: 24000 }, transcription: { model: "gpt-live-transcribe" }, turn_detection: null } } },
    });
    sock.emit({ type: "session.updated" });
    expect(sock.types()).toEqual(["session.update", "input_audio_buffer.append"]);
    s.push(pcm(5, 6));
    expect(sock.types().at(-1)).toBe("input_audio_buffer.append");
    sock.emit({ type: "conversation.item.input_audio_transcription.delta", delta: " Hej" });
    sock.emit({ type: "conversation.item.input_audio_transcription.delta", delta: " Maja" });
    expect(texts).toEqual(["Hej", "Hej Maja"]);
    const done = s.finish();
    expect(sock.types().at(-1)).toBe("input_audio_buffer.commit");
    sock.emit({ type: "conversation.item.input_audio_transcription.completed", transcript: " Hej Maja. " });
    expect(await done).toBe("Hej Maja.");
    expect(sock.closed).toBe(true);
  });

  test("languages, delay and the recording's hints go into the session", () => {
    let sock!: FakeSocket;
    const t = new OpenAiRealtimeTranscriber("k", { languages: ["da", "en"], delay: "high", connect: () => (sock = new FakeSocket()) });
    t.open(() => {}, { prompt: "A voice message from Ann to Bo.", keywords: ["Ann", "Bo", "Ann"] });
    sock.emit({ type: "session.created" });
    expect(sock.sent[0].session.audio.input.transcription).toEqual({
      model: "gpt-live-transcribe",
      languages: ["da", "en"],
      delay: "high",
      prompt: "A voice message from Ann to Bo.",
      keywords: ["Ann", "Bo"],
    });
  });

  test("ending before the session is ready commits once it is", async () => {
    const { s, sock } = realtime();
    s.push(pcm(1, 2));
    const done = s.finish();
    sock.emit({ type: "session.created" });
    sock.emit({ type: "session.updated" });
    expect(sock.types()).toEqual(["session.update", "input_audio_buffer.append", "input_audio_buffer.commit"]);
    sock.emit({ type: "conversation.item.input_audio_transcription.completed", transcript: "ok" });
    expect(await done).toBe("ok");
  });

  test("an error, a dropped socket or no final transcript rejects finish()", async () => {
    const a = realtime();
    a.sock.emit({ type: "error", error: { message: "nope" } });
    await expect(a.s.finish()).rejects.toThrow("nope");

    const b = realtime();
    const pending = b.s.finish();
    b.sock.onclose?.({ code: 1006 });
    await expect(pending).rejects.toThrow("closed");

    const c = realtime(20);
    c.sock.emit({ type: "session.created" });
    c.sock.emit({ type: "session.updated" });
    await expect(c.s.finish()).rejects.toThrow("no final transcript");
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

function boot(extra: Partial<Parameters<typeof startRelay>[0]>) {
  relay = startRelay({
    port: 0,
    secret: SECRET,
    waitForStartMs: 200,
    liveGraceMs: 20,
    audioDir: mkdtempSync(join(tmpdir(), "rt-srv-")),
    router: { wake: async () => ({ via: "none", sentAt: Date.now() }), notifyMissed: async () => {}, attachControl: () => () => {} },
    log: () => {},
    ...extra,
  });
  const a = relay.users.create({ name: "Ann", color: "#ff6b4a", eyes: "dots", shape: "round" });
  const b = relay.users.create({ name: "Bo", color: "#4aa8ff", eyes: "wide", shape: "bean" });
  relay.users.addFriendship(a.user.id, b.user.id);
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
    const t = boot({ streamingTranscriber: streaming, transcriber: { transcribe: async (_b, _m, ctx) => (contexts.push(ctx), "final words") } });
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
    expect(relay!.messages.get("m1")).toMatchObject({ transcriptStatus: "done", transcript: "final words" });
    expect(contexts).toEqual([{ prompt: "A voice message from Ann to their friend Bo.", keywords: ["Ann", "Bo", "Bo", "Ann"] }]);
  });

  test("when the final pass fails, the streamed text is saved", async () => {
    const { t: streaming } = fakeStreaming("streamed words");
    const t = boot({ streamingTranscriber: streaming, transcriber: { transcribe: async () => { throw new Error("down"); } } });
    const tx = await open(`${t.ws}/tx?${t.qA}`);
    send(tx, start("m4", t.A, t.B));
    await tick();
    tx.ws.send(frame(0));
    send(tx, { type: "end" });
    await tick(80);
    expect(relay!.messages.get("m4")).toMatchObject({ transcriptStatus: "done", transcript: "streamed words" });
  });

  test("when the stream fails, the saved audio is transcribed instead", async () => {
    const { t: streaming } = fakeStreaming(new Error("boom"));
    const t = boot({ streamingTranscriber: streaming, transcriber: { transcribe: async () => "from batch" } });
    const tx = await open(`${t.ws}/tx?${t.qA}`);
    send(tx, start("m2", t.A, t.B));
    await tick();
    tx.ws.send(frame(0));
    send(tx, { type: "end" });
    await tick(80);
    await relay!.transcriptions.idle();
    expect(relay!.messages.get("m2")).toMatchObject({ transcriptStatus: "done", transcript: "from batch" });
  });

  test("a discarded (empty) message drops its stream", async () => {
    const { t: streaming } = fakeStreaming("x");
    const t = boot({ streamingTranscriber: streaming });
    const tx = await open(`${t.ws}/tx?${t.qA}`);
    send(tx, start("m3", t.A, t.B));
    await tick();
    send(tx, { type: "end" });
    await tick(80);
    expect(streaming.aborted).toBe(1);
  });

  test("latched talk streams each utterance's line into the open stretch", async () => {
    const { t: streaming } = fakeStreaming("hello there");
    const t = boot({ streamingTranscriber: streaming });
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
    expect(relay!.messages.get("u1")).toBeUndefined();
    send(ctlA, { type: "latch", with: t.B, on: false });
    await tick(80);
    await relay!.liveIdle();
    expect(relay!.liveLog.get(stretchId)!.utterances.map((u) => u.text)).toEqual(["hello there"]);
  });
});
