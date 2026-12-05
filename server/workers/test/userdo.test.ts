// Task 6 gate: RelayUser in real workerd — the queue/missed/held flows from server.test.ts, on
// the DO topology, plus the platform cases: hello caps on every reconnect (handoff #4), presence
// across eviction, the warm-ctl wake, an actual mid-queue eviction (plan Review Focus 3), and the
// tx socket's rolled starts, frame stash and idle alarm.
import { applyD1Migrations, env, evictDurableObject, reset, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { beforeEach, expect, test } from "vitest";
import { decodeFrame, encodeFrame } from "../../src/protocol";
import { D1MessageLog } from "../src/stores/d1Messages";
import { D1Registry } from "../src/stores/d1Registry";

const H = { "x-ping-secret": "test-secret", "content-type": "application/json" };
const auth = (token: string) => ({ ...H, authorization: `Bearer ${token}` });
const profile = { name: "Ada", color: "#ff6b4a", eyes: "dots", shape: "round" };
const frame = (seq: number) => encodeFrame({ seq, captureOffsetMs: seq * 20, payload: new Uint8Array(640).fill(1) });

const userStub = (id: string) => env.USER_DO.get(env.USER_DO.idFromName(id));
const pairKey = (x: string, y: string) => (x < y ? `${x}|${y}` : `${y}|${x}`);
const pairStub = (x: string, y: string) => env.PAIR_DO.get(env.PAIR_DO.idFromName(pairKey(x, y)));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls until fn() is truthy (timers run in workerd; the DO's are shrunk to test speed). */
async function until(fn: () => boolean | Promise<boolean>, ms = 1500): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await fn()) return;
    await sleep(10);
  }
}

/** An open client WebSocket to the relay, with its texts collected. */
async function ws(url: string): Promise<{ w: WebSocket; texts: unknown[] }> {
  const res = await SELF.fetch(`https://relay.test${url}&secret=test-secret`, { headers: { Upgrade: "websocket" } });
  expect(res.status).toBe(101);
  const w = res.webSocket!;
  w.accept();
  w.binaryType = "arraybuffer"; // binary arrives as Blob without this — the Bun tests set it too
  const texts: unknown[] = [];
  w.addEventListener("message", (e) => {
    if (typeof e.data === "string") texts.push(JSON.parse(e.data));
  });
  return { w, texts };
}

/** An open /rx socket with its frames decoded and close code collected. */
async function rxWs(id: string, token: string, msgId: string, from?: string) {
  const fromQ = from ? `&from=${from}` : ""; // new builds carry the sender id from the wake payload
  const res = await SELF.fetch(`https://relay.test/rx/${msgId}?deviceId=${id}&token=${token}${fromQ}&secret=test-secret`, {
    headers: { Upgrade: "websocket" },
  });
  expect(res.status).toBe(101);
  const w = res.webSocket!;
  w.accept();
  w.binaryType = "arraybuffer"; // binary arrives as Blob without this
  const frames: number[] = [];
  const texts: unknown[] = [];
  const closed = new Promise<number>((r) => w.addEventListener("close", (e) => r((e as CloseEvent).code)));
  w.addEventListener("message", (e) => {
    if (typeof e.data === "string") texts.push(JSON.parse(e.data));
    else frames.push(decodeFrame(new Uint8Array(e.data as ArrayBuffer)).seq);
  });
  return { w, frames, texts, closed };
}

const ctl = (id: string, token: string) => ws(`/ctl?deviceId=${id}&token=${token}`);
const events = (id: string, token: string) => ws(`/events?deviceId=${id}&token=${token}`);
const tx = (id: string, token: string) => ws(`/tx?deviceId=${id}&token=${token}`);

interface Person {
  id: string;
  code: string;
  token: string;
}

/** Two friends, as the phone would make them, plus their sockets' URL helper. */
async function pair(): Promise<{ a: Person; b: Person }> {
  const mk = async (name: string) => {
    const r = await SELF.fetch("https://relay.test/users", { method: "POST", headers: H, body: JSON.stringify({ ...profile, name }) });
    expect(r.status).toBe(201);
    return (await r.json()) as Person;
  };
  const a = await mk("A");
  const b = await mk("B");
  const add = await SELF.fetch("https://relay.test/friends", { method: "POST", headers: auth(a.token), body: JSON.stringify({ code: b.code }) });
  expect(add.status).toBe(201);
  return { a, b };
}

/** A finished message row (ended, not heard) — what a wake and a missed push look at. */
async function seedMessage(msgId: string, from: string, to: string) {
  const log = new D1MessageLog(env.DB, env.AUDIO);
  await log.started({ msgId, from, to, codec: "pcm16/16000", startedAt: 1000 });
  await log.ended({
    msgId, from, to, senderName: from, codec: "pcm16/16000", startedAt: 1000, endedAt: 2000,
    frames: [frame(0), frame(1)],
  });
}

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.MIGRATIONS);
});

test("hello caps arrive on EVERY ctl (re)connect, and presence rides here/gone", async () => {
  const { a, b } = await pair();
  const evB = await events(b.id, b.token); // open first: the presence events start from here
  const first = await ctl(a.id, a.token);
  await until(() => first.texts.some((m) => (m as { type?: string }).type === "hello"));
  expect(first.texts.find((m) => (m as { type?: string }).type === "hello")).toEqual({ type: "hello", caps: { txRoll: true } });
  first.w.close();
  // Handoff #4: the phone keeps caps process-wide; absence on a reconnect means "old relay".
  const again = await ctl(a.id, a.token);
  await until(() => again.texts.some((m) => (m as { type?: string }).type === "hello"));
  again.w.send(JSON.stringify({ type: "here", on: true }));
  await until(async () => await userStub(a.id).isHere());
  // The friend sees the presence change on /events.
  await until(() => evB.texts.some((m) => (m as { type?: string }).type === "presence"));
  again.w.send(JSON.stringify({ type: "here", on: false }));
  await until(() => evB.texts.filter((m) => (m as { type?: string }).type === "presence").length === 2, 2000);
  await until(async () => !(await userStub(a.id).isHere()));
  expect(evB.texts.filter((m) => (m as { type?: string }).type === "presence").map((m) => (m as { here: boolean }).here)).toEqual([true, false]);
});

test("the newest ctl socket wins: an older socket cannot take pings or clear presence", async () => {
  const { a } = await pair();
  const first = await ctl(a.id, a.token);
  await until(() => first.texts.some((m) => (m as { type?: string }).type === "hello"));
  const second = await ctl(a.id, a.token);
  await until(() => second.texts.some((m) => (m as { type?: string }).type === "hello"));
  second.w.send(JSON.stringify({ type: "here", on: true }));
  await until(async () => await userStub(a.id).isHere());
  second.w.send(JSON.stringify({ type: "ping", t: 7 }));
  await until(() => second.texts.some((m) => (m as { type?: string }).type === "pong" && (m as { t?: number }).t === 7));
  expect(first.texts.some((m) => (m as { type?: string }).type === "pong")).toBe(false);
  // A zombie here:false, and the old socket closing, must leave the new session here.
  first.w.send(JSON.stringify({ type: "here", on: false }));
  await sleep(40);
  expect(await userStub(a.id).isHere()).toBe(true);
  first.w.close();
  await sleep(40);
  expect(await userStub(a.id).isHere()).toBe(true);
  second.w.send(JSON.stringify({ type: "here", on: false }));
  await until(async () => !(await userStub(a.id).isHere()));
});

test("presence survives a socket, not an eviction: a stale lastSeen demotes on rebuild", async () => {
  const { a } = await pair();
  const c = await ctl(a.id, a.token);
  c.w.send(JSON.stringify({ type: "here", on: true }));
  await until(async () => await userStub(a.id).isHere());
  await sleep(100); // past PRESENCE_TIMEOUT_MS (80)
  await evictDurableObject(userStub(a.id)); // the isolate dies; the socket hibernates
  expect(await userStub(a.id).isHere()).toBe(false); // rebuilt from the stale attachment
  // And the hibernated socket still works: pings are answered.
  c.w.send(JSON.stringify({ type: "ping", t: 5 }));
  await until(() => c.texts.some((m) => (m as { type?: string }).type === "pong"));
});

test("an attached ctl socket carries the wake (warm mode), here or not; FCM-less wakes undeliverable", async () => {
  const { a, b } = await pair();
  await seedMessage("w1", a.id, b.id);
  await seedMessage("w2", a.id, b.id);
  // No ctl socket, no registration, no FCM key: via none → undeliverable → the queue moves on.
  await userStub(b.id).enqueue(b.id, "w1");
  await sleep(50);
  const c = await ctl(b.id, b.token); // the queue must not have stalled on w1
  await userStub(b.id).enqueue(b.id, "w2");
  await until(() => c.texts.some((m) => (m as { msgId?: string }).msgId === "w2"));
  // Warm mode: the ctl socket carries the wake even though b never said here.
  expect(c.texts.find((m) => (m as { msgId?: string }).msgId === "w2")).toMatchObject({ type: "incoming", from: a.id });
  // A registration without an FCM key is still undeliverable, never a stall.
  await new D1Registry(env.DB).upsert({ deviceId: b.id, platform: "android", token: "fcm" });
  await seedMessage("w3", a.id, b.id);
  await seedMessage("w4", a.id, b.id);
  await userStub(b.id).enqueue(b.id, "w3");
  await userStub(b.id).enqueue(b.id, "w4");
  const c2 = await ctl(b.id, b.token);
  await until(() => c2.texts.some((m) => (m as { msgId?: string }).msgId === "w4"));
});

test("a listed ctl socket with a stale ping is not here, so a closed android phone is pushed", async () => {
  const { a, b } = await pair();
  const c = await ctl(b.id, b.token);
  c.w.send(JSON.stringify({ type: "here", on: true, streams: true }));
  await until(async () => await userStub(b.id).isHere());
  // The edge still lists this socket after the process is gone. Backdate the ping it stored.
  // Presence.set only accepts the sink from attach(); a fresh sink object would leave them here.
  await runInDurableObject(userStub(b.id), async (_instance, state) => {
    for (const ws of state.getWebSockets("ctl")) {
      const att = ws.deserializeAttachment() as Record<string, unknown>;
      ws.serializeAttachment({ ...att, lastSeen: Date.now() - 60_000 });
    }
  });
  expect(await userStub(b.id).isHere()).toBe(false);

  await runInDurableObject(userStub(b.id), async (instance, state) => {
    (instance as unknown as { fcm: unknown }).fcm = {
      send: async (_token: string, p: { msgId: string }) => {
        await state.storage.put("testPush", p.msgId);
        return { ok: true, status: 200 };
      },
    };
  });
  await new D1Registry(env.DB).upsert({ deviceId: b.id, platform: "android", token: "closed-phone" });
  await userStub(b.id).forgetRegistry();
  await seedMessage("z1", a.id, b.id);
  await userStub(b.id).enqueue(b.id, "z1");
  await until(async () => (await runInDurableObject(userStub(b.id), (_i, state) => state.storage.get("testPush"))) === "z1");
  // A warm process also gets the socket message and drops the duplicate. A dead one needs the push.
  expect(c.texts.some((m) => (m as { msgId?: string }).msgId === "z1")).toBe(true);
});

test("a phone that is here is woken on the ctl socket and not pushed", async () => {
  const { a, b } = await pair();
  const c = await ctl(b.id, b.token);
  c.w.send(JSON.stringify({ type: "here", on: true, streams: true }));
  await until(async () => await userStub(b.id).isHere());
  await runInDurableObject(userStub(b.id), async (instance, state) => {
    (instance as unknown as { fcm: unknown }).fcm = {
      send: async (_token: string, p: { msgId: string }) => {
        await state.storage.put("testPush", p.msgId);
        return { ok: true, status: 200 };
      },
    };
  });
  await new D1Registry(env.DB).upsert({ deviceId: b.id, platform: "android", token: "open-phone" });
  await userStub(b.id).forgetRegistry();
  await seedMessage("z2", a.id, b.id);
  await userStub(b.id).enqueue(b.id, "z2");
  await until(() => c.texts.some((m) => (m as { msgId?: string }).msgId === "z2"));
  await sleep(80);
  expect(await runInDurableObject(userStub(b.id), (_i, state) => state.storage.get("testPush"))).toBeUndefined();
});

test("/played over REST: markHeard in D1, a heard event on /events, the queue frees", async () => {
  const { a, b } = await pair();
  await seedMessage("p1", a.id, b.id);
  const c = await ctl(b.id, b.token);
  const ev = await events(b.id, b.token);
  await userStub(b.id).enqueue(b.id, "p1");
  await until(() => c.texts.some((m) => (m as { msgId?: string }).msgId === "p1"));
  const r = await SELF.fetch("https://relay.test/played", {
    method: "POST",
    headers: auth(b.token),
    body: JSON.stringify({ deviceId: b.id, msgId: "p1" }),
  });
  expect(r.status).toBe(204);
  await until(() => ev.texts.some((m) => (m as { type?: string }).type === "heard"));
  expect(ev.texts.find((m) => (m as { type?: string }).type === "heard")).toEqual({ type: "heard", msgId: "p1", from: a.id });
  expect((await new D1MessageLog(env.DB, env.AUDIO).get("p1"))!.heard).toBe(true);
  await userStub(b.id).enqueue(b.id, "p2");
  await until(() => c.texts.some((m) => (m as { msgId?: string }).msgId === "p2"));
});

test("no_ack → missed after the grace: markMissed lands in D1; a late /held cancels it and emits held once", async () => {
  const { a, b } = await pair();
  await seedMessage("n1", a.id, b.id);
  const c = await ctl(b.id, b.token);
  const evA = await events(a.id, a.token);
  await userStub(b.id).enqueue(b.id, "n1");
  await until(() => c.texts.some((m) => (m as { msgId?: string }).msgId === "n1"));
  await userStub(b.id).onRxConnected(b.id, "n1"); // connected: the end-ack fallback path
  await userStub(b.id).onMessageEnded("n1"); // 60 ms fallback → grace 150 ms → missed
  await sleep(400);
  const log = new D1MessageLog(env.DB, env.AUDIO);
  expect((await log.get("n1"))!.heard).toBe(false);
  expect(await env.DB.prepare("select missed_at from messages where id = 'n1'").first<{ missed_at: number }>())
    .toMatchObject({ missed_at: expect.any(Number) });

  // Now the /held variant: the pending missed push is cancelled, the held event emits exactly once.
  await seedMessage("h1", a.id, b.id);
  await userStub(b.id).enqueue(b.id, "h1");
  await until(() => c.texts.some((m) => (m as { msgId?: string }).msgId === "h1"));
  await userStub(b.id).onRxConnected(b.id, "h1");
  await userStub(b.id).onMessageEnded("h1");
  const held = await SELF.fetch("https://relay.test/held", {
    method: "POST",
    headers: auth(b.token),
    body: JSON.stringify({ deviceId: b.id, msgId: "h1" }),
  });
  expect(held.status).toBe(204);
  await until(() => evA.texts.filter((m) => (m as { type?: string }).type === "held").length === 1);
  await sleep(400); // past fallback + grace
  expect(evA.texts.filter((m) => (m as { type?: string }).type === "held")).toHaveLength(1);
  const h1row = await env.DB.prepare("select missed_at from messages where id = 'h1'").first<{ missed_at: number | null }>();
  expect(h1row!.missed_at).toBeNull();
  // And a repeated /held never re-emits.
  await SELF.fetch("https://relay.test/held", { method: "POST", headers: auth(b.token), body: JSON.stringify({ deviceId: b.id, msgId: "h1" }) });
  await sleep(50);
  expect(evA.texts.filter((m) => (m as { type?: string }).type === "held")).toHaveLength(1);
});

test("an eviction mid-queue loses nothing: the alarm wakes the DO, the restored timer fires on time", async () => {
  const { a, b } = await pair();
  await seedMessage("e1", a.id, b.id);
  await seedMessage("e2", a.id, b.id);
  const stub = userStub(b.id);
  await stub.enqueue(b.id, "e1"); // current, connect timeout 200 ms, no rx connection
  await stub.enqueue(b.id, "e2");
  await evictDurableObject(stub); // the isolate dies with its in-memory timers
  const c = await ctl(b.id, b.token); // a wake-up RPC: the queue restores from its snapshot
  // e1's restored connect timeout fires with its remaining time → e2 is delivered.
  await until(() => c.texts.some((m) => (m as { msgId?: string }).msgId === "e2"), 1000);
  expect(c.texts.some((m) => (m as { msgId?: string }).msgId === "e1")).toBe(false); // e1 was never woken again
});

test("the alarm alone recovers a queue after eviction (no socket pokes it first)", async () => {
  const { a, b } = await pair();
  await seedMessage("r1", a.id, b.id);
  await seedMessage("r2", a.id, b.id);
  const stub = userStub(b.id);
  await stub.enqueue(b.id, "r1");
  await stub.enqueue(b.id, "r2");
  await evictDurableObject(stub);
  await runDurableObjectAlarm(stub); // the persisted alarm fires: the DO rebuilds and re-arms
  const c = await ctl(b.id, b.token);
  await until(() => c.texts.some((m) => (m as { msgId?: string }).msgId === "r2"), 1000);
});

test("GET /friends reports who is here and latched, and a quiet call survives pair eviction", async () => {
  const { a, b } = await pair();
  const ctlA = await ctl(a.id, a.token);
  const ctlB = await ctl(b.id, b.token);
  ctlA.w.send(JSON.stringify({ type: "here", on: true }));
  ctlB.w.send(JSON.stringify({ type: "here", on: true }));
  await until(async () => (await userStub(a.id).isHere()) && (await userStub(b.id).isHere()));

  const awake = (await (await SELF.fetch("https://relay.test/friends", { headers: auth(a.token) })).json()) as {
    id: string;
    here?: boolean;
    myLatch?: boolean;
    theirLatch?: boolean;
  }[];
  expect(awake).toEqual([expect.objectContaining({ id: b.id, here: true, myLatch: false, theirLatch: false })]);

  ctlA.w.send(JSON.stringify({ type: "latch", with: b.id, on: true }));
  await until(async () => (await pairStub(a.id, b.id).presenceFor(a.id, b.id)).myLatch);
  const open = async () =>
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM live_stretches WHERE status = 'open'").first<{ n: number }>())?.n ?? 0;
  expect(await open()).toBe(1);

  await evictDurableObject(pairStub(a.id, b.id));
  const again = (await (await SELF.fetch("https://relay.test/friends", { headers: auth(a.token) })).json()) as typeof awake;
  expect(again[0]).toMatchObject({ id: b.id, here: true, myLatch: true, theirLatch: false });
  expect(await open()).toBe(1);

  // Leaving drops A's latch. B is still here, so A's friend row stays awake; B's row for A goes quiet.
  ctlA.w.send(JSON.stringify({ type: "here", on: false }));
  await until(async () => !(await pairStub(a.id, b.id).presenceFor(a.id, b.id)).myLatch, 2000);
  const left = (await (await SELF.fetch("https://relay.test/friends", { headers: auth(a.token) })).json()) as typeof awake;
  expect(left[0]).toMatchObject({ id: b.id, here: true, myLatch: false, theirLatch: false });
  const seenByB = (await (await SELF.fetch("https://relay.test/friends", { headers: auth(b.token) })).json()) as typeof awake;
  expect(seenByB[0]).toMatchObject({ id: a.id, here: false, myLatch: false, theirLatch: false });
});

test("stream numbers are monotonic per device and survive eviction (handoff #2)", async () => {
  const { a } = await pair();
  const stub = userStub(a.id);
  expect(await stub.nextStream()).toBe(1);
  expect(await stub.nextStream()).toBe(2);
  await evictDurableObject(stub);
  expect(await stub.nextStream()).toBe(3); // never reuse: the phone may still hold 1 and 2
});

test("the tx socket: refusals, a rolled start with the frame stash, the transmitting hold, idle truncation", async () => {
  const { a, b } = await pair();
  // from must equal deviceId.
  const bad = await tx(a.id, a.token);
  bad.w.send(JSON.stringify({ type: "start", msgId: "x1", from: b.id, to: a.id, codec: "pcm16/16000", clientPressAt: 0 }));
  await until(() => bad.texts.some((m) => (m as { message?: string }).message === "from must equal deviceId"));

  // Non-friends are refused — and the refusal closes the socket, as the VPS relay does.
  const { id: stranger } = await (await SELF.fetch("https://relay.test/users", { method: "POST", headers: H, body: JSON.stringify(profile) })).json() as Person;
  const refused = await tx(a.id, a.token);
  refused.w.send(JSON.stringify({ type: "start", msgId: "x2", from: a.id, to: stranger, codec: "pcm16/16000", clientPressAt: 0 }));
  await until(() => refused.texts.some((m) => (m as { message?: string }).message === "not_friends"));

  // A friend's start is accepted; frames sent while the start RPC is in flight are stashed and
  // forwarded in order once it lands. The proof is b's /rx replaying them, seq 0 then 1.
  const c = await ctl(a.id, a.token); // a's own ctl: warm-wake target while transmitting
  const t = await tx(a.id, a.token); // a fresh socket, as the phone would after a refusal
  const rx = await rxWs(b.id, b.token, "m1", a.id); // b may connect before any of this — replay covers it
  t.w.send(JSON.stringify({ type: "start", msgId: "m1", from: a.id, to: b.id, codec: "pcm16/16000", clientPressAt: 0 }));
  t.w.send(frame(0)); // arrives before the start RPC resolves
  t.w.send(frame(1));
  await until(() => rx.frames.length === 2, 2000);
  expect(rx.frames).toEqual([0, 1]);

  // While a transmits, nothing is delivered to a (the transmitting hold, receiver-local). A frame
  // keeps the message alive — the idle alarm (120 ms in tests) must not truncate a live sender.
  await seedMessage("hold1", b.id, a.id);
  await userStub(a.id).enqueue(a.id, "hold1");
  t.w.send(frame(2));
  await sleep(120);
  t.w.send(frame(3)); // still talking: each frame re-arms the idle timer
  await sleep(120);
  expect(c.texts.some((m) => (m as { msgId?: string }).msgId === "hold1")).toBe(false);

  // The end closes the live tail; the hold released hold1 the moment the utterance ended.
  t.w.send(JSON.stringify({ type: "end" }));
  await until(() => c.texts.some((m) => (m as { msgId?: string }).msgId === "hold1"));
  const closeCode = await Promise.race([rx.closed, sleep(300).then(() => -1)]);
  expect(closeCode).toBe(1000);
  expect(rx.frames).toEqual([0, 1, 2, 3]);
  expect((rx.texts.at(-1) as { type?: string; truncated?: boolean })).toEqual({ type: "end", truncated: false });

  // Rolled start on the same socket: the call's next utterance, no reconnect (txRoll).
  const rx2 = await rxWs(b.id, b.token, "m2", a.id);
  t.w.send(JSON.stringify({ type: "start", msgId: "m2", from: a.id, to: b.id, codec: "pcm16/16000", clientPressAt: 0 }));
  t.w.send(frame(0));
  await until(() => rx2.frames.length === 1, 2000);
  expect(rx2.frames).toEqual([0]);

  // Idle truncation: no frames, no end — the idle alarm ends it as truncated.
  const close2 = await Promise.race([rx2.closed, sleep(1500).then(() => -1)]);
  expect(close2).toBe(1000);
  expect((rx2.texts.at(-1) as { type?: string; truncated?: boolean })).toEqual({ type: "end", truncated: true });
});
