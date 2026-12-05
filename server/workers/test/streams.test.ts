// Task 8 gate: the live-ctl handoff's six-test checklist (live audio over /ctl), on the DO
// topology, plus the steady mid-sentence measurement end-to-end through TelemetryDO.
import { applyD1Migrations, env, reset, runDurableObjectAlarm, SELF } from "cloudflare:test";
import { beforeEach, expect, test } from "vitest";
import { decodeFrame, decodeStreamFrame, encodeFrame } from "../../src/protocol";
import { D1MessageLog } from "../src/stores/d1Messages";

const H = { "x-ping-secret": "test-secret", "content-type": "application/json" };
const auth = (token: string) => ({ ...H, authorization: `Bearer ${token}` });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean | Promise<boolean>, ms = 2000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await fn()) return;
    await sleep(10);
  }
}

interface Person {
  id: string;
  code: string;
  token: string;
}

/** An open socket with texts collected and binary ctl streams decoded to {stream, seq}. */
async function open(url: string, plain = false) {
  const res = await SELF.fetch(`https://relay.test${url}&secret=test-secret`, { headers: { Upgrade: "websocket" } });
  expect(res.status).toBe(101);
  const w = res.webSocket!;
  w.accept();
  w.binaryType = "arraybuffer";
  const texts: Record<string, unknown>[] = [];
  const streams: { stream: number; seq: number }[] = [];
  w.addEventListener("message", (e) => {
    if (typeof e.data === "string") texts.push(JSON.parse(e.data));
    else {
      const b = new Uint8Array(e.data as ArrayBuffer);
      if (plain) streams.push({ stream: -1, seq: decodeFrame(b).seq });
      else {
        const { stream, frame } = decodeStreamFrame(b);
        streams.push({ stream, seq: decodeFrame(frame).seq });
      }
    }
  });
  return { w, texts, streams };
}

const userStub = (id: string) => env.USER_DO.get(env.USER_DO.idFromName(id));
const ctl = (p: Person) => open(`/ctl?deviceId=${p.id}&token=${p.token}`);
const tx = (p: Person) => open(`/tx?deviceId=${p.id}&token=${p.token}`);
const rx = (p: Person, from: Person, msgId: string) => open(`/rx/${msgId}?deviceId=${p.id}&token=${p.token}&from=${from.id}`, true);
const start = (msgId: string, from: string, to: string, mode?: "live" | "message") =>
  JSON.stringify({ type: "start", msgId, from, to, codec: "pcm16/16000", clientPressAt: 0, ...(mode ? { mode } : {}) });
const frame = (seq: number) => encodeFrame({ seq, captureOffsetMs: seq * 20, payload: new Uint8Array(640).fill(1) });

/** here {streams:true} — this app takes live audio over this same socket. */
async function hereStreams(c: Awaited<ReturnType<typeof ctl>>) {
  c.w.send(JSON.stringify({ type: "here", on: true, streams: true }));
  await sleep(30);
}

/** The phone pings every few seconds; long flows need it against the presence timeout. */
const ping = (c: Awaited<ReturnType<typeof ctl>>) => c.w.send(JSON.stringify({ type: "ping", t: Date.now() }));

async function pair(): Promise<{ a: Person; b: Person }> {
  const mk = async (name: string) => {
    const r = await SELF.fetch("https://relay.test/users", {
      method: "POST",
      headers: H,
      body: JSON.stringify({ name, color: "#ff6b4a", eyes: "dots", shape: "round" }),
    });
    expect(r.status).toBe(201);
    return (await r.json()) as Person;
  };
  const a = await mk("A");
  const b = await mk("B");
  const add = await SELF.fetch("https://relay.test/friends", { method: "POST", headers: auth(a.token), body: JSON.stringify({ code: b.code }) });
  expect(add.status).toBe(201);
  return { a, b };
}

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.MIGRATIONS);
});

test("1: frames + streamEnd arrive on the receiver's ctl, no /rx; hello caps on open", async () => {
  const { a, b } = await pair();
  const ctlA = await ctl(a);
  await until(() => ctlA.texts.some((m) => m.type === "hello"));
  expect(ctlA.texts.find((m) => m.type === "hello")).toEqual({ type: "hello", caps: { txRoll: true } });
  const ctlB = await ctl(b);
  await until(() => ctlB.texts.some((m) => m.type === "hello"));
  await hereStreams(ctlA);
  await hereStreams(ctlB);
  const t = await tx(a);
  t.w.send(start("s1", a.id, b.id));
  await until(() => ctlB.texts.some((m) => m.type === "incoming"));
  const inc = ctlB.texts.find((m) => m.type === "incoming")!;
  expect(inc).toMatchObject({ msgId: "s1", from: a.id, live: true });
  expect(typeof inc.stream).toBe("number");
  expect(ctlB.streams).toEqual([]); // nothing before the sender's mic
  t.w.send(frame(0));
  t.w.send(frame(1));
  await until(() => ctlB.streams.length === 2);
  expect(ctlB.streams).toEqual([
    { stream: inc.stream, seq: 0 },
    { stream: inc.stream, seq: 1 },
  ]);
  t.w.send(JSON.stringify({ type: "end" }));
  await until(() => (ctlB.texts.at(-1) as { type?: string })?.type === "streamEnd");
  expect(ctlB.texts.at(-1)).toMatchObject({ type: "streamEnd", stream: inc.stream, msgId: "s1", truncated: false });
});

test("2: one send socket rolls through a call's utterances, each its own stream number", async () => {
  const { a, b } = await pair();
  const ctlA = await ctl(a);
  const ctlB = await ctl(b);
  await hereStreams(ctlA);
  await hereStreams(ctlB);
  ctlA.w.send(JSON.stringify({ type: "latch", with: b.id, on: true }));
  await until(() => ctlB.texts.some((m) => m.type === "latch" && m.on === true));
  const t = await tx(a);
  t.w.send(start("u1", a.id, b.id, "live"));
  t.w.send(frame(0));
  t.w.send(frame(1));
  t.w.send(JSON.stringify({ type: "end" }));
  await until(() => ctlB.texts.some((m) => m.type === "streamEnd" && m.msgId === "u1"), 3000); // the end completes
  // The same socket, no reconnect: the next utterance of the same call.
  t.w.send(start("u2", a.id, b.id, "live"));
  t.w.send(frame(0));
  t.w.send(JSON.stringify({ type: "end" }));
  await until(() => ctlB.texts.filter((m) => m.type === "streamEnd").length === 2 && ctlB.streams.length === 3, 3000);
  const s1 = (ctlB.texts.find((m) => m.type === "incoming" && m.msgId === "u1") as { stream: number }).stream;
  const s2 = (ctlB.texts.find((m) => m.type === "incoming" && m.msgId === "u2") as { stream: number }).stream;
  expect(s1).not.toBe(s2);
  expect(ctlB.streams).toEqual([
    { stream: s1, seq: 0 },
    { stream: s1, seq: 1 },
    { stream: s2, seq: 0 },
  ]);
  // Latched talk is transcript-only: no message rows, no /rx needed.
  expect(await new D1MessageLog(env.DB, env.AUDIO).get("u1")).toBeUndefined();
});

test("3: a receiver that never said streams gets incoming without one, and replays over /rx", async () => {
  const { a, b } = await pair();
  const ctlA = await ctl(a);
  const ctlB = await ctl(b);
  await hereStreams(ctlA);
  ctlB.w.send(JSON.stringify({ type: "here", on: true })); // here, but not streams-capable
  await sleep(30);
  const t = await tx(a);
  t.w.send(start("n1", a.id, b.id));
  await until(() => ctlB.texts.some((m) => m.type === "incoming"));
  const inc = ctlB.texts.find((m) => m.type === "incoming")!;
  expect(inc.stream).toBeUndefined(); // old behavior: the receiver replays over /rx
  t.w.send(frame(0));
  await sleep(80);
  expect(ctlB.streams).toEqual([]); // no binary ever rides a non-streams ctl
  const r = await rx(b, a, "n1");
  t.w.send(JSON.stringify({ type: "end" }));
  await until(() => (r.texts.at(-1) as { type?: string })?.type === "end");
  expect(r.streams.map((s) => s.seq)).toEqual([0]); // the /rx replay, plain frames
});

test("4: the receiver's ctl dying mid-stream falls back to cold, replaying from frame 0", async () => {
  const { a, b } = await pair();
  const ctlA = await ctl(a);
  const ctlB = await ctl(b);
  await hereStreams(ctlA);
  await hereStreams(ctlB);
  const t = await tx(a);
  t.w.send(start("f1", a.id, b.id));
  await until(() => ctlB.streams.length === 0 && ctlB.texts.some((m) => m.type === "incoming"));
  t.w.send(frame(0));
  await until(() => ctlB.streams.length === 1); // already streamed live
  ctlB.w.close();
  await sleep(60); // presence drops; the pair falls back to the cold path
  const r = await rx(b, a, "f1");
  t.w.send(frame(1));
  t.w.send(JSON.stringify({ type: "end" }));
  await until(() => (r.texts.at(-1) as { type?: string })?.type === "end");
  expect(r.streams.map((s) => s.seq)).toEqual([0, 1]); // from frame 0, including what was heard live
  const row = await new D1MessageLog(env.DB, env.AUDIO).get("f1");
  expect(row).toMatchObject({ durationMs: 40 }); // audio kept, from frame 0
});

test("a here receiver without a stream number falls back to the queue when they leave", async () => {
  const { a, b } = await pair();
  const ctlA = await ctl(a);
  const ctlB = await ctl(b);
  await hereStreams(ctlA);
  ctlB.w.send(JSON.stringify({ type: "here", on: true })); // here, but plays over /rx (iOS)
  await sleep(30);
  const t = await tx(a);
  t.w.send(start("leave1", a.id, b.id));
  t.w.send(frame(0));
  await until(() => ctlB.texts.some((m) => m.type === "incoming" && m.msgId === "leave1"));
  const inc = ctlB.texts.find((m) => m.msgId === "leave1")!;
  expect(inc.live).toBe(true);
  expect(inc.stream).toBeUndefined();
  ctlB.w.close();
  await until(async () => !(await userStub(b.id).isHere()), 2000);
  t.w.send(JSON.stringify({ type: "end" }));
  // Enqueue → no socket and no FCM → undeliverable → missed. /rx alone would not prove the queue.
  await until(async () => {
    await userStub(b.id).onKept("leave1");
    const row = await env.DB.prepare("select missed_at from messages where id = 'leave1'").first<{ missed_at: number | null }>();
    return row?.missed_at != null;
  }, 3000);
  const row = await env.DB.prepare("select missed_at from messages where id = 'leave1'").first<{ missed_at: number | null }>();
  expect(row?.missed_at).toBeTruthy();
});

test("5: stream numbers are per receiver: a third friend starts again at 1", async () => {
  const { a, b } = await pair();
  const mk = async (name: string) =>
    ((await (
      await SELF.fetch("https://relay.test/users", { method: "POST", headers: H, body: JSON.stringify({ ...{ name, color: "#4aa8ff", eyes: "wide", shape: "bean" } }) })
    ).json()) as Person);
  const cy = await mk("Cy");
  await SELF.fetch("https://relay.test/friends", { method: "POST", headers: auth(a.token), body: JSON.stringify({ code: cy.code }) });
  const ctlA = await ctl(a);
  const ctlB = await ctl(b);
  const ctlC = await ctl(cy);
  await hereStreams(ctlA);
  await hereStreams(ctlB);
  await hereStreams(ctlC);
  const t1 = await tx(a);
  t1.w.send(start("p1", a.id, b.id));
  const t2 = await tx(a);
  t2.w.send(start("p2", a.id, cy.id));
  await until(() => ctlB.texts.some((m) => m.type === "incoming" && m.msgId === "p1") && ctlC.texts.some((m) => m.type === "incoming" && m.msgId === "p2"));
  expect((ctlB.texts.find((m) => m.msgId === "p1") as { stream: number }).stream).toBe(1);
  expect((ctlC.texts.find((m) => m.msgId === "p2") as { stream: number }).stream).toBe(1); // C's own numbering
});

test("6: the steady sample frame is timestamped end-to-end — /metrics/recent shows steadyPlay", async () => {
  const { a, b } = await pair();
  const ctlA = await ctl(a);
  const ctlB = await ctl(b);
  await hereStreams(ctlA);
  await hereStreams(ctlB);
  const t = await tx(a);
  t.w.send(start("t1", a.id, b.id));
  await until(() => ctlB.texts.some((m) => m.type === "incoming"));
  for (let i = 0; i < 120; i++) t.w.send(frame(i));
  t.w.send(JSON.stringify({ type: "end" }));
  await until(() => ctlB.streams.length === 120, 3000);
  await sleep(150); // let the frame-100 mark land in TelemetryDO before the phone reports
  // What the phone would post: frame 100 (2 s in) played 2500 ms after it was woken.
  await SELF.fetch("https://relay.test/metrics", {
    method: "POST",
    headers: H,
    body: JSON.stringify({ msgId: "t1", role: "receiver", rttMs: 20, marks: { woken: 0, steadyOut: 2500, steadySeq: 100 } }),
  });
  const recent = (await (await SELF.fetch("https://relay.test/metrics/recent?n=5", { headers: H })).json()) as {
    msgId: string;
    server?: Record<string, unknown>;
    breakdown: { steadyPlay?: number; steadyTotal?: number };
  }[];
  const e = recent.find((x) => x.msgId === "t1");
  expect(e).toBeDefined();
  expect(e!.breakdown.steadyPlay).toBeGreaterThan(0);
  expect(e!.breakdown.steadyTotal).toBeUndefined(); // no sender marks came with it
});

test("telemetry batches to R2 on the alarm and survives eviction in the ring", async () => {
  const { a, b } = await pair();
  const stub = env.TELEMETRY_DO.get(env.TELEMETRY_DO.idFromName("global"));
  await stub.server("m1", { relayStart: 100, pushSent: 200, pushVia: "fcm" });
  await stub.report("m1", "sender", { rttMs: 5, marks: { press: 0 } });
  await stub.report("m1", "receiver", { rttMs: 10, marks: { woken: 0, firstAudioOut: 20 } });
  const recent = await stub.recent(5);
  expect(recent.map((x: { msgId: string }) => x.msgId)).toEqual(["m1"]);
  // The alarm flushes the pending batch to R2.
  await runDurableObjectAlarm(stub);
  const objs = await env.TELEMETRY.list();
  expect(objs.objects.length).toBe(1);
  expect(objs.objects[0]!.key).toMatch(/^telemetry\/metrics\/\d{4}-\d{2}-\d{2}\/batch-1\.jsonl$/);
  const body = JSON.parse("[" + ((await (await env.TELEMETRY.get(objs.objects[0]!.key))!.text())).trim().replaceAll("\n", ",") + "]");
  expect(body).toHaveLength(1);
  expect(body[0]).toMatchObject({ msgId: "m1" });
  void a;
  void b;
});

test("a message without any transcriber still lands status none for both people", async () => {
  const { a, b } = await pair();
  const evA = await open(`/events?deviceId=${a.id}&token=${a.token}`);
  const ctlB = await ctl(b);
  const t = await tx(a);
  t.w.send(start("none1", a.id, b.id));
  t.w.send(frame(0));
  t.w.send(JSON.stringify({ type: "end" }));
  await until(() => evA.texts.some((m) => m.type === "transcript"), 3000);
  expect(evA.texts.find((m) => m.type === "transcript")).toEqual({ type: "transcript", msgId: "none1", status: "none", text: undefined });
  expect((await new D1MessageLog(env.DB, env.AUDIO).get("none1"))!.transcriptStatus).toBe("none");
  void ctlB;
});
