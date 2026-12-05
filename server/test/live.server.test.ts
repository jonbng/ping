import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeFrame, decodeStreamFrame, encodeFrame } from "../src/protocol";
import { startRelay, type Relay } from "../src/server";

const SECRET = "s3cret";
let relay: Relay | undefined;
const sockets: WebSocket[] = [];
afterEach(() => {
  for (const s of sockets.splice(0)) s.close();
  relay?.stop();
  relay = undefined;
});

async function boot(extra: Partial<Parameters<typeof startRelay>[0]> = {}) {
  const wakes: string[] = [];
  relay = await startRelay({
    port: 0,
    secret: SECRET,
    waitForStartMs: 200,
    audioDir: mkdtempSync(join(tmpdir(), "live-srv-")),
    router: {
      wake: async (r, m) => {
        wakes.push(`${r}:${m.msgId}`);
        return { via: "none", sentAt: Date.now() };
      },
      notifyMissed: async () => {},
      attachControl: () => () => {},
    },
    ...extra,
  });
  const a = await relay.users.create({ name: "Ann", color: "#ff6b4a", eyes: "dots", shape: "round" });
  const b = await relay.users.create({ name: "Bo", color: "#4aa8ff", eyes: "wide", shape: "bean" });
  await relay.users.addFriendship(a.user.id, b.user.id);
  const q = (id: string, t: string) => `deviceId=${id}&token=${t}&secret=${SECRET}`;
  return {
    wakes,
    ws: `ws://localhost:${relay.port}`,
    http: `http://localhost:${relay.port}`,
    A: a.user.id,
    B: b.user.id,
    tA: a.token,
    tB: b.token,
    qA: q(a.user.id, a.token),
    qB: q(b.user.id, b.token),
  };
}

type Conn = { ws: WebSocket; texts: any[]; frames: number[]; closed: Promise<number> };

function open(url: string): Promise<Conn> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    sockets.push(ws);
    const c: Conn = { ws, texts: [], frames: [], closed: new Promise((res) => (ws.onclose = (e) => res(e.code))) };
    ws.onmessage = (e) => {
      if (typeof e.data === "string") c.texts.push(JSON.parse(e.data));
      else c.frames.push(decodeFrame(new Uint8Array(e.data as ArrayBuffer)).seq);
    };
    ws.onopen = () => resolve(c);
    ws.onerror = () => reject(new Error("ws error"));
  });
}

const send = (c: Conn, m: unknown) => c.ws.send(JSON.stringify(m));
const start = (msgId: string, from: string, to: string, mode?: "live" | "message") =>
  ({ type: "start", msgId, from, to, codec: "pcm16/16000", clientPressAt: 0, ...(mode ? { mode } : {}) });
const frame = (seq: number) => encodeFrame({ seq, captureOffsetMs: seq * 20, payload: new Uint8Array(640) });
const tick = (ms = 30) => Bun.sleep(ms);

async function here(ws: string, q: string): Promise<Conn> {
  const c = await open(`${ws}/ctl?${q}`);
  send(c, { type: "here", on: true });
  await tick();
  return c;
}

/** A /ctl that also records binary: live stream frames, decoded to {stream, seq}. */
type CtlConn = { ws: WebSocket; texts: any[]; streams: { stream: number; seq: number }[] };

function openCtl(url: string): Promise<CtlConn> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    sockets.push(ws);
    const c: CtlConn = { ws, texts: [], streams: [] };
    ws.onmessage = (e) => {
      if (typeof e.data === "string") c.texts.push(JSON.parse(e.data));
      else {
        const { stream, frame: inner } = decodeStreamFrame(new Uint8Array(e.data as ArrayBuffer));
        c.streams.push({ stream, seq: decodeFrame(inner).seq });
      }
    };
    ws.onopen = () => resolve(c);
    ws.onerror = () => reject(new Error("ws error"));
  });
}

/** here with streams:true — this app takes live audio over this same socket. */
async function hereStreams(c: CtlConn) {
  c.ws.send(JSON.stringify({ type: "here", on: true, streams: true }));
  await tick();
}

async function friends(http: string, token: string) {
  const r = await fetch(`${http}/friends?secret=${SECRET}&token=${token}`);
  return (await r.json()) as any[];
}

describe("live talk relay", () => {
  test("presence: /friends shows here; events go to friends; closing the socket drops it", async () => {
    const t = await boot();
    const evB = await open(`${t.ws}/events?secret=${SECRET}&token=${t.tB}`);
    const ctlA = await here(t.ws, t.qA);
    expect((await friends(t.http, t.tB))[0].here).toBe(true);
    ctlA.ws.close();
    await tick();
    expect((await friends(t.http, t.tB))[0].here).toBe(false);
    expect(evB.texts.filter((e) => e.type === "presence").map((e) => e.here)).toEqual([true, false]);
  });

  test("presence times out without pings", async () => {
    const t = await boot({ presenceTimeoutMs: 60 });
    await here(t.ws, t.qA);
    expect(relay!.presence.isHere(t.A)).toBe(true);
    await tick(120);
    expect(relay!.presence.isHere(t.A)).toBe(false);
  });

  test("latch is rejected unless the friend is here; accepted latches reach both", async () => {
    const t = await boot();
    const ctlA = await here(t.ws, t.qA);
    send(ctlA, { type: "latch", with: t.B, on: true });
    await tick();
    expect(ctlA.texts.at(-1)).toMatchObject({ type: "latch", on: false, rejected: "friend_not_here" });
    const ctlB = await here(t.ws, t.qB);
    send(ctlA, { type: "latch", with: t.B, on: true });
    await tick();
    expect(ctlB.texts.at(-1)).toMatchObject({ type: "latch", by: t.A, with: t.B, on: true });
    expect((await friends(t.http, t.tB))[0]).toMatchObject({ here: true, theirLatch: true, myLatch: false });
    expect(relay!.live.stretchBetween(t.A, t.B)).toBeString();
  });

  test("held talk to someone here skips the queue and the wake, and keeps its audio", async () => {
    const t = await boot();
    await here(t.ws, t.qA);
    const ctlB = await here(t.ws, t.qB);
    const tx = await open(`${t.ws}/tx?${t.qA}`);
    send(tx, start("h1", t.A, t.B));
    await tick();
    expect(ctlB.texts.at(-1)).toMatchObject({ type: "incoming", msgId: "h1", from: t.A, senderName: "Ann", live: true });
    expect(t.wakes).toEqual([]);
    const rx = await open(`${t.ws}/rx/h1?${t.qB}`);
    tx.ws.send(frame(0));
    tx.ws.send(frame(1));
    send(tx, { type: "end" });
    expect(await rx.closed).toBe(1000);
    expect(rx.frames).toEqual([0, 1]);
    await tick(50);
    expect((await relay!.messages.get("h1"))?.durationMs).toBe(40);
  });

  test("you can talk back while your friend is talking (no queue between you)", async () => {
    const t = await boot();
    const ctlA = await here(t.ws, t.qA);
    const ctlB = await here(t.ws, t.qB);
    const txA = await open(`${t.ws}/tx?${t.qA}`);
    send(txA, start("a1", t.A, t.B));
    const txB = await open(`${t.ws}/tx?${t.qB}`);
    send(txB, start("b1", t.B, t.A));
    await tick();
    expect(ctlB.texts.some((m) => m.msgId === "a1")).toBe(true);
    expect(ctlA.texts.some((m) => m.msgId === "b1")).toBe(true);
  });

  test("latched talk is a transcript-only utterance; a long stretch gets a summary", async () => {
    const said: string[] = [];
    const t = await boot({
      liveGraceMs: 20,
      transcriber: { transcribe: async () => (said.length ? "and you?" : (said.push("x"), "hello there")) },
      summarizer: { summarize: async (text) => `SUMMARY(${text})` },
    });
    const ctlA = await here(t.ws, t.qA);
    const ctlB = await here(t.ws, t.qB);
    const evA = await open(`${t.ws}/events?secret=${SECRET}&token=${t.tA}`);
    send(ctlA, { type: "latch", with: t.B, on: true });
    await tick();
    const stretchId = relay!.live.stretchBetween(t.A, t.B)!;
    // Make it count as long: pretend it started 3 minutes ago.
    (relay as any).liveLog["db"].query("UPDATE live_stretches SET started_at = started_at - 180000 WHERE id = ?").run(stretchId);
    for (const [id, from, to, q] of [["u1", t.A, t.B, t.qA], ["u2", t.B, t.A, t.qB]] as const) {
      const tx = await open(`${t.ws}/tx?${q}`);
      send(tx, start(id, from, to, "live"));
      tx.ws.send(frame(0));
      send(tx, { type: "end" });
      await tick();
    }
    expect(ctlB.texts.some((m) => m.type === "incoming" && m.msgId === "u1" && m.live)).toBe(true);
    expect(await relay!.messages.get("u1")).toBeUndefined(); // not a message
    send(ctlA, { type: "latch", with: t.B, on: false });
    await tick(80);
    await relay!.liveIdle();
    const s = (await relay!.liveLog.get(stretchId))!;
    expect(s.status).toBe("done");
    expect(s.utterances.map((u) => [u.speaker, u.text])).toEqual([[t.A, "hello there"], [t.B, "and you?"]]);
    expect(s.summary).toBe("SUMMARY(Ann: hello there\nBo: and you?)");
    expect(await relay!.liveLog.utterancePath("u1")).toBeUndefined(); // audio deleted
    const done = evA.texts.filter((e) => e.type === "live").at(-1);
    expect(done.stretch.status).toBe("done");
    const page = await (await fetch(`${t.http}/live?with=${t.A}&secret=${SECRET}&token=${t.tB}`)).json();
    expect(page[0].id).toBe(stretchId);
  });

  test("a short stretch has no summary", async () => {
    const t = await boot({ liveGraceMs: 10, summarizer: { summarize: async () => "nope" } });
    const ctlA = await here(t.ws, t.qA);
    await here(t.ws, t.qB);
    send(ctlA, { type: "latch", with: t.B, on: true });
    await tick();
    const id = relay!.live.stretchBetween(t.A, t.B)!;
    send(ctlA, { type: "latch", with: t.B, on: false });
    await tick(50);
    await relay!.liveIdle();
    expect(await relay!.liveLog.get(id)).toMatchObject({ status: "done", summary: null });
  });

  test("the receiver leaving mid-utterance turns it into a normal message on the cold path", async () => {
    const t = await boot();
    const ctlA = await here(t.ws, t.qA);
    const ctlB = await here(t.ws, t.qB);
    send(ctlA, { type: "latch", with: t.B, on: true });
    await tick();
    const tx = await open(`${t.ws}/tx?${t.qA}`);
    send(tx, start("u9", t.A, t.B, "live"));
    tx.ws.send(frame(0));
    await tick();
    send(ctlB, { type: "here", on: false });
    await tick();
    expect(relay!.live.latchedWith(t.A)).toBeUndefined(); // released
    expect(t.wakes).toEqual([`${t.B}:u9`]);
    expect(await relay!.messages.get("u9")).toBeDefined();
    tx.ws.send(frame(1));
    send(tx, { type: "end" });
    await tick(50);
    expect((await relay!.messages.get("u9"))?.durationMs).toBe(40); // audio kept, from frame 0
  });

  test("live mode without an open stretch is just a message", async () => {
    const t = await boot();
    await here(t.ws, t.qA);
    await here(t.ws, t.qB);
    const tx = await open(`${t.ws}/tx?${t.qA}`);
    send(tx, start("m5", t.A, t.B, "live"));
    tx.ws.send(frame(0));
    send(tx, { type: "end" });
    await tick(50);
    expect(await relay!.messages.get("m5")).toBeDefined();
  });
});

describe("live audio over /ctl (streams)", () => {
  test("a receiver that takes streams gets the frames on its control socket, no /rx needed", async () => {
    const t = await boot();
    await here(t.ws, t.qA);
    const ctlB = await openCtl(`${t.ws}/ctl?${t.qB}`);
    await tick(); // the hello races the socket's open event — slow runners need a beat for it
    // The relay says what it can do as soon as the socket opens (tx roll: one send socket per call).
    expect(ctlB.texts[0]).toEqual({ type: "hello", caps: { txRoll: true } });
    await hereStreams(ctlB);
    const tx = await open(`${t.ws}/tx?${t.qA}`);
    send(tx, start("s1", t.A, t.B));
    await tick();
    const inc = ctlB.texts.find((m) => m.type === "incoming");
    expect(inc).toMatchObject({ msgId: "s1", from: t.A, live: true });
    expect(typeof inc.stream).toBe("number");
    expect(ctlB.streams).toEqual([]); // nothing before the sender's mic
    tx.ws.send(frame(0));
    tx.ws.send(frame(1));
    await tick();
    expect(ctlB.streams).toEqual([
      { stream: inc.stream, seq: 0 },
      { stream: inc.stream, seq: 1 },
    ]);
    send(tx, { type: "end" });
    await tick(50);
    expect(ctlB.texts.at(-1)).toMatchObject({ type: "streamEnd", stream: inc.stream, msgId: "s1", truncated: false });
    // Still a kept message in history, like any live one.
    expect((await relay!.messages.get("s1"))?.durationMs).toBe(40);
  });

  test("one send socket rolls through a call's utterances, each its own stream", async () => {
    const t = await boot();
    const ctlA = await here(t.ws, t.qA);
    const ctlB = await openCtl(`${t.ws}/ctl?${t.qB}`);
    await hereStreams(ctlB);
    send(ctlA, { type: "latch", with: t.B, on: true });
    await tick();
    const stretchId = relay!.live.stretchBetween(t.A, t.B)!;
    const tx = await open(`${t.ws}/tx?${t.qA}`);
    send(tx, start("u1", t.A, t.B, "live"));
    tx.ws.send(frame(0));
    tx.ws.send(frame(1));
    send(tx, { type: "end" });
    await tick();
    // The same socket, no reconnect: the next utterance of the same call.
    send(tx, start("u2", t.A, t.B, "live"));
    tx.ws.send(frame(0));
    send(tx, { type: "end" });
    await tick(50);
    const s1 = ctlB.texts.find((m) => m.msgId === "u1")!.stream;
    const s2 = ctlB.texts.find((m) => m.msgId === "u2")!.stream;
    expect(s1).not.toBe(s2);
    expect(ctlB.streams).toEqual([
      { stream: s1, seq: 0 },
      { stream: s1, seq: 1 },
      { stream: s2, seq: 0 },
    ]);
    expect(ctlB.texts.filter((m) => m.type === "streamEnd").map((m) => m.msgId)).toEqual(["u1", "u2"]);
    await relay!.liveIdle();
    expect((await relay!.liveLog.get(stretchId))!.utterances.map((u) => u.id)).toEqual(["u1", "u2"]);
  });

  test("a receiver that never said streams gets incoming without one, and replays over /rx as before", async () => {
    const t = await boot();
    await here(t.ws, t.qA);
    const ctlB = await openCtl(`${t.ws}/ctl?${t.qB}`);
    await hereStreams(ctlB);
    ctlB.ws.send(JSON.stringify({ type: "here", on: true })); // take it back: old behavior
    await tick();
    const tx = await open(`${t.ws}/tx?${t.qA}`);
    send(tx, start("n1", t.A, t.B));
    await tick();
    expect(ctlB.texts.at(-1)).toMatchObject({ type: "incoming", msgId: "n1", live: true });
    expect(ctlB.texts.at(-1).stream).toBeUndefined();
    tx.ws.send(frame(0));
    await tick();
    expect(ctlB.streams).toEqual([]);
    const rx = await open(`${t.ws}/rx/n1?${t.qB}`);
    send(tx, { type: "end" });
    expect(await rx.closed).toBe(1000);
    expect(rx.frames).toEqual([0]);
  });

  test("the receiver's /ctl dying mid-stream falls back to cold, replaying from frame 0", async () => {
    const t = await boot();
    await here(t.ws, t.qA);
    const ctlB = await openCtl(`${t.ws}/ctl?${t.qB}`);
    await hereStreams(ctlB);
    const tx = await open(`${t.ws}/tx?${t.qA}`);
    send(tx, start("f1", t.A, t.B));
    await tick();
    tx.ws.send(frame(0));
    await tick();
    expect(ctlB.streams.length).toBe(1); // already streamed live
    ctlB.ws.close();
    await tick();
    expect(t.wakes).toEqual([`${t.B}:f1`]); // cold: a wake, not the live path
    const rx = await open(`${t.ws}/rx/f1?${t.qB}`);
    tx.ws.send(frame(1));
    send(tx, { type: "end" });
    expect(await rx.closed).toBe(1000);
    expect(rx.frames).toEqual([0, 1]); // from frame 0, including what was heard live
    await tick(50);
    expect((await relay!.messages.get("f1"))?.durationMs).toBe(40);
  });

  test("stream numbers are per receiver: a third friend starts again at 1", async () => {
    const t = await boot();
    const cy = await relay!.users.create({ name: "Cy", color: "#fff", eyes: "dots", shape: "round" });
    await relay!.users.addFriendship(t.A, cy.user.id);
    const qC = `deviceId=${cy.user.id}&token=${cy.token}&secret=${SECRET}`;
    await here(t.ws, t.qA);
    const ctlB = await openCtl(`${t.ws}/ctl?${t.qB}`);
    await hereStreams(ctlB);
    const ctlC = await openCtl(`${t.ws}/ctl?${qC}`);
    await hereStreams(ctlC);
    const tx1 = await open(`${t.ws}/tx?${t.qA}`);
    send(tx1, start("p1", t.A, t.B));
    const tx2 = await open(`${t.ws}/tx?${t.qA}`);
    send(tx2, start("p2", t.A, cy.user.id));
    await tick();
    expect(ctlB.texts.find((m) => m.msgId === "p1")!.stream).toBe(1);
    expect(ctlC.texts.find((m) => m.msgId === "p2")!.stream).toBe(1); // C's own numbering
  });

  test("the steady sample frame is timestamped, so a receiver report logs the mid-sentence delay", async () => {
    const t = await boot();
    await here(t.ws, t.qA);
    const ctlB = await openCtl(`${t.ws}/ctl?${t.qB}`);
    await hereStreams(ctlB);
    const tx = await open(`${t.ws}/tx?${t.qA}`);
    send(tx, start("t1", t.A, t.B));
    await tick();
    for (let i = 0; i < 120; i++) tx.ws.send(frame(i));
    send(tx, { type: "end" });
    await tick(100);
    // What the phone would post: frame 100 (2 s in) played 2500 ms after it was woken.
    await fetch(`${t.http}/metrics?secret=${SECRET}`, {
      method: "POST",
      body: JSON.stringify({ msgId: "t1", role: "receiver", rttMs: 20, marks: { woken: 0, steadyOut: 2500, steadySeq: 100 } }),
    });
    const recent = (await (await fetch(`${t.http}/metrics/recent?secret=${SECRET}&token=${t.tB}`)).json()) as any[];
    const e = recent.find((x) => x.msgId === "t1");
    expect(e).toBeDefined();
    expect(e.breakdown.steadyPlay).toBeGreaterThan(0);
    expect(e.breakdown.steadyTotal).toBeUndefined(); // no sender marks came with it
  });
});

test("enabled Danish voice translation replaces live PCM and survives the end of the sender's phrase", async () => {
  let onText!: (text: string) => void;
  let finishSpeech!: (pcm: Uint8Array) => void;
  const p = await boot({
    streamingTranscriber: { open: (fn) => { onText = fn; return { push: () => {}, finish: async () => "Hello world.", abort: () => {} }; } },
    voiceTranslator: { speak: async (_text, language) => { expect(language).toBe("da"); return new Promise((resolve) => { finishSpeech = resolve; }); } },
  });
  const preference = await fetch(`${p.http}/me/translation`, { method: "PUT", headers: { "x-ping-secret": SECRET, authorization: `Bearer ${p.tB}`, "content-type": "application/json" }, body: JSON.stringify({ enabled: true, language: "da" }) });
  expect(preference.status).toBe(204);
  const a = await here(p.ws, p.qA);
  const b = await openCtl(`${p.ws}/ctl?${p.qB}`);
  b.ws.send(JSON.stringify({ type: "here", on: true, streams: true }));
  await tick();
  const tx = await open(`${p.ws}/tx?${p.qA}`);
  send(tx, start("translated-live", p.A, p.B));
  await tick();
  tx.ws.send(frame(0));
  onText("Hello world.");
  await tick();
  expect(b.streams).toEqual([]);
  expect(b.texts.some((t) => t.type === "incoming")).toBe(false);
  send(tx, { type: "end" });
  await tick();
  finishSpeech(new Uint8Array(1280));
  await tick();
  expect(b.streams.map((f) => f.seq)).toEqual([0, 1]);
  expect(b.texts.filter((t) => t.type === "incoming").length).toBe(1);
  expect(b.texts.filter((t) => t.type === "streamEnd").length).toBe(1);
});

test("enabled translation also replaces automatic /rx voice playback", async () => {
  const p = await boot({
    streamingTranscriber: { open: () => ({ push: () => {}, finish: async () => "Hello world.", abort: () => {} }) },
    voiceTranslator: { speak: async (_text, language) => { expect(language).toBe("da"); return new Uint8Array(1280); } },
  });
  await fetch(`${p.http}/me/translation`, { method: "PUT", headers: { "x-ping-secret": SECRET, authorization: `Bearer ${p.tB}`, "content-type": "application/json" }, body: JSON.stringify({ enabled: true, language: "da" }) });
  const tx = await open(`${p.ws}/tx?${p.qA}`);
  send(tx, start("translated-rx", p.A, p.B));
  await tick();
  const rx = await open(`${p.ws}/rx/translated-rx?${p.qB}`);
  tx.ws.send(frame(0));
  await tick();
  expect(rx.frames).toEqual([]);
  send(tx, { type: "end" });
  await tick();
  expect(rx.frames).toEqual([0, 1]);
  expect(rx.texts.some((t) => t.type === "end")).toBe(true);
});
