import { afterEach, describe, expect, test } from "bun:test";
import { startRelay, type Relay } from "../src/server";
import { decodeFrame, encodeFrame } from "../src/protocol";

const SECRET = "s3cret";
let relay: Relay | undefined;
afterEach(() => {
  relay?.stop();
  relay = undefined;
});

async function boot(extra: Partial<Parameters<typeof startRelay>[0]> = {}, wakeOpts: { via?: "none" | "control"; gate?: Promise<void> } = {}) {
  const wakes: string[] = [];
  const missed: { to: string; from: string; senderName: string; count: number }[] = [];
  relay = await startRelay({
    port: 0,
    secret: SECRET,
    waitForStartMs: 200,
    router: {
      wake: async (r, m) => {
        wakes.push(`${r}:${m.msgId}`);
        if (wakeOpts.gate) await wakeOpts.gate;
        return { via: wakeOpts.via ?? "none", sentAt: Date.now() };
      },
      notifyMissed: async (to, n) => {
        missed.push({ to, ...n });
      },
      attachControl: () => () => {},
    },
    ...extra,
  });
  const a = await relay.users.create({ name: "A", color: "#ff6b4a", eyes: "dots", shape: "round" });
  const b = await relay.users.create({ name: "B", color: "#4aa8ff", eyes: "wide", shape: "bean" });
  await relay.users.addFriendship(a.user.id, b.user.id);
  const base = `ws://localhost:${relay.port}`;
  return { wakes, missed, base, http: `http://localhost:${relay.port}`, A: a.user.id, B: b.user.id, tA: a.token, tB: b.token };
}

function open(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error("ws error"));
  });
}

function collect(ws: WebSocket) {
  const frames: number[] = [];
  const texts: any[] = [];
  const closed = new Promise<number>((res) => (ws.onclose = (e) => res(e.code)));
  ws.onmessage = (e) => {
    if (typeof e.data === "string") texts.push(JSON.parse(e.data));
    else frames.push(decodeFrame(new Uint8Array(e.data as ArrayBuffer)).seq);
  };
  return { frames, texts, closed };
}

const start = (msgId: string, from: string, to: string) =>
  JSON.stringify({ type: "start", msgId, from, to, codec: "pcm16/16000", clientPressAt: 0 });
const frame = (seq: number) => encodeFrame({ seq, captureOffsetMs: seq * 20, payload: new Uint8Array(640) });

describe("relay server", () => {
  test("health", async () => {
    const { http } = await boot();
    expect(await (await fetch(`${http}/health`)).text()).toBe("ok");
  });

  test("tx then rx: replay in order, end, wake sent on start", async () => {
    const { base, wakes, A, B, tA, tB } = await boot();
    const tx = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
    tx.send(start("m1", A, B));
    for (const s of [0, 1, 2]) tx.send(frame(s));
    tx.send(JSON.stringify({ type: "end" }));
    await Bun.sleep(30);
    expect(wakes).toEqual([`${B}:m1`]);
    const rx = await open(`${base}/rx/m1?deviceId=${B}&token=${tB}&secret=${SECRET}`);
    const c = collect(rx);
    expect(await c.closed).toBe(1000);
    expect(c.frames).toEqual([0, 1, 2]);
    expect(c.texts.at(-1)).toEqual({ type: "end", truncated: false });
  });

  test("tx socket closed without end ends the message as truncated", async () => {
    const { base, A, B, tA, tB } = await boot();
    const tx = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
    tx.send(start("m2", A, B));
    tx.send(frame(0));
    await Bun.sleep(20);
    const rx = await open(`${base}/rx/m2?deviceId=${B}&token=${tB}&secret=${SECRET}`);
    const c = collect(rx);
    tx.close();
    await c.closed;
    expect(c.frames).toEqual([0]);
    expect(c.texts.at(-1)).toEqual({ type: "end", truncated: true });
  });

  test("a sender that stops sending frames (half-open socket) is ended as truncated", async () => {
    const { base, A, B, tA, tB } = await boot({ txIdleMs: 150 });
    const tx = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
    tx.send(start("m3", A, B));
    tx.send(frame(0));
    await Bun.sleep(20);
    const rx = await open(`${base}/rx/m3?deviceId=${B}&token=${tB}&secret=${SECRET}`);
    const c = collect(rx);
    const code = await Promise.race([c.closed, Bun.sleep(1000).then(() => -1)]);
    expect(code).toBe(1000);
    expect(c.texts.at(-1)).toEqual({ type: "end", truncated: true });
    tx.close();
  });

  test("an undeliverable receiver does not hold later messages for 30 s", async () => {
    const { base, wakes, A, B, tA, tB } = await boot(); // fake router always returns via "none"
    for (const id of ["u1", "u2"]) {
      const tx = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
      tx.send(start(id, A, B));
      tx.send(JSON.stringify({ type: "end" }));
      await Bun.sleep(30);
      tx.close();
    }
    await Bun.sleep(30);
    expect(wakes).toEqual([`${B}:u1`, `${B}:u2`]);
  });

  test("an rx socket that closes while waiting for start leaves no subscriber behind", async () => {
    const { base, A, B, tA, tB } = await boot({ waitForStartMs: 500 });
    const rx = await open(`${base}/rx/late?deviceId=${B}&token=${tB}&secret=${SECRET}`);
    rx.close();
    await Bun.sleep(30);
    const tx = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
    tx.send(start("late", A, B));
    await Bun.sleep(30);
    expect(relay!.store.subscriberCount("late")).toBe(0);
    tx.close();
  });

  test("rx for an unknown message gets unknown_msg after the wait", async () => {
    const { base, A, B, tA, tB } = await boot();
    const rx = await open(`${base}/rx/nope?deviceId=${B}&token=${tB}&secret=${SECRET}`);
    const c = collect(rx);
    await c.closed;
    expect(c.texts[0]).toMatchObject({ type: "error", code: "unknown_msg" });
  });

  test("wrong secret is rejected (HTTP 401 and failed WS handshake)", async () => {
    const { base, http, A, tA } = await boot();
    const r = await fetch(`${http}/register`, {
      method: "POST",
      headers: { "x-ping-secret": "bad" },
      body: "{}",
    });
    expect(r.status).toBe(401);
    await expect(open(`${base}/tx?deviceId=${A}&token=${tA}&secret=bad`)).rejects.toThrow();
  });

  test("register, played and metrics endpoints accept valid bodies", async () => {
    const { http, B, tB } = await boot();
    const h = { "x-ping-secret": SECRET, "content-type": "application/json", authorization: `Bearer ${tB}` };
    const reg = await fetch(`${http}/register`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ deviceId: B, platform: "android", token: "t" }),
    });
    expect(reg.status).toBe(204);
    const bad = await fetch(`${http}/register`, { method: "POST", headers: h, body: "{}" });
    expect(bad.status).toBe(400);
    const played = await fetch(`${http}/played`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ deviceId: B, msgId: "x" }),
    });
    expect(played.status).toBe(204);
    const m = await fetch(`${http}/metrics`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ msgId: "x", role: "receiver", rttMs: 10, marks: { woken: 0 } }),
    });
    expect(m.status).toBe(204);
  });

  test("GET /metrics/recent returns completed breakdowns", async () => {
    const { base, http, A, B, tA, tB } = await boot();
    const tx = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
    tx.send(start("m9", A, B));
    await Bun.sleep(30);
    const h = { "x-ping-secret": SECRET, "content-type": "application/json" };
    for (const [role, marks] of [
      ["sender", { press: 0, startSent: 1 }],
      ["receiver", { woken: 0, rxConnected: 10, firstAudioOut: 20 }],
    ] as const)
      await fetch(`${http}/metrics`, { method: "POST", headers: h, body: JSON.stringify({ msgId: "m9", role, rttMs: 5, marks }) });
    const r = await fetch(`${http}/metrics/recent?n=5`, { headers: { "x-ping-secret": SECRET } });
    expect(r.status).toBe(200);
    const entries = (await r.json()) as { msgId: string }[];
    expect(entries.map((e) => e.msgId)).toEqual(["m9"]);
    expect((await fetch(`${http}/metrics/recent`)).status).toBe(401);
    tx.close();
  });

  test("every non-2xx HTTP error body is JSON {error}", async () => {
    const { http, tA } = await boot();
    const bad = await fetch(`${http}/register`, { method: "POST", headers: { "x-ping-secret": "bad" }, body: "{}" });
    expect([bad.status, await bad.json()]).toEqual([401, { error: "unauthorized" }]);
    const h = { "x-ping-secret": SECRET, authorization: `Bearer ${tA}` };
    const reg = await fetch(`${http}/register`, { method: "POST", headers: h, body: "{}" });
    expect([reg.status, await reg.json()]).toEqual([400, { error: "bad_request" }]);
    const nf = await fetch(`${http}/nope`, { method: "POST", headers: h, body: "{}" });
    expect([nf.status, await nf.json()]).toEqual([404, { error: "not_found" }]);
    const nf2 = await fetch(`${http}/nope`, { headers: h });
    expect([nf2.status, await nf2.json()]).toEqual([404, { error: "not_found" }]);
  });

  test("a user who is neither sender nor recipient cannot stream /rx (4403, no frames); recipient still can", async () => {
    const { base, A, B, tA, tB } = await boot();
    const c = await relay!.users.create({ name: "C", color: "#ff6b4a", eyes: "dots", shape: "round" });
    const tx = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
    tx.send(start("priv", A, B));
    tx.send(frame(0));
    await Bun.sleep(30);
    const rxC = collect(await open(`${base}/rx/priv?deviceId=${c.user.id}&token=${c.token}&secret=${SECRET}`));
    expect(await rxC.closed).toBe(4403);
    expect(rxC.frames).toEqual([]);
    expect(rxC.texts).toEqual([{ type: "error", code: "forbidden", message: "not_yours" }]);
    const rxB = collect(await open(`${base}/rx/priv?deviceId=${B}&token=${tB}&secret=${SECRET}`));
    tx.send(frame(1));
    tx.send(JSON.stringify({ type: "end" }));
    expect(await rxB.closed).toBe(1000);
    expect(rxB.frames).toEqual([0, 1]);
  });
  test("start to a non-friend is refused: error frame not_friends, close 4403, no wake", async () => {
    const { base, wakes, A, tA } = await boot();
    const c = await relay!.users.create({ name: "C", color: "#ff6b4a", eyes: "dots", shape: "round" });
    const events: any[] = [];
    relay!.hub.subscribe(c.user.id, (e) => events.push(e));
    for (const [id, to] of [["nf1", c.user.id], ["nf2", A]] as const) {
      const tx = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
      const col = collect(tx);
      tx.send(start(id, A, to));
      expect(await col.closed).toBe(4403);
      expect(col.texts).toEqual([{ type: "error", code: "bad_request", message: "not_friends" }]);
    }
    await Bun.sleep(30);
    expect(wakes).toEqual([]);
    expect(events).toEqual([]);
  });

  test("start with from ≠ token user is refused", async () => {
    const { base, wakes, A, B, tA } = await boot();
    const tx = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
    const col = collect(tx);
    tx.send(start("spoof", B, A));
    expect(await col.closed).toBe(4403);
    expect(col.texts).toEqual([{ type: "error", code: "bad_request", message: "from must equal deviceId" }]);
    await Bun.sleep(30);
    expect(wakes).toEqual([]);
  });

  test("accepted start emits a started event to sender and receiver", async () => {
    const { base, A, B, tA } = await boot();
    const evA: any[] = [];
    const evB: any[] = [];
    relay!.hub.subscribe(A, (e) => evA.push(e));
    relay!.hub.subscribe(B, (e) => evB.push(e));
    const before = Date.now();
    const tx = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
    tx.send(start("ev1", A, B));
    await Bun.sleep(30);
    for (const evs of [evA, evB]) {
      expect(evs.length).toBe(1);
      expect(evs[0]).toMatchObject({ type: "message", phase: "started", msgId: "ev1", from: A, to: B });
      expect(evs[0].at).toBeGreaterThanOrEqual(before);
    }
    tx.close();
  });
});

describe("message history", () => {
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const H = (s: string, t: string) => ({ "x-ping-secret": s, authorization: `Bearer ${t}` });
  const bootH = () => boot({ audioDir: mkdtempSync(`${tmpdir()}/ping-hist-`), log: () => {} });
  const evs = async (base: string, token: string) => {
    const got: any[] = [];
    const ws = new WebSocket(`${base}/events?token=${token}&secret=${SECRET}`);
    ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
    await new Promise((r) => (ws.onopen = r));
    return { got, ws };
  };
  const send = async (base: string, A: string, B: string, tA: string, msgId: string, frames: number) => {
    const tx = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
    tx.send(start(msgId, A, B));
    for (let i = 0; i < frames; i++) tx.send(frame(i));
    tx.send(JSON.stringify({ type: "end" }));
    await Bun.sleep(150);
    return tx;
  };

  test("a real message lands in history for both sides with audio", async () => {
    const { base, http, A, B, tA, tB } = await bootH();
    const ea = await evs(base, tA);
    const eb = await evs(base, tB);
    const tx = await send(base, A, B, tA, "h1", 5);
    for (const [me, other, t] of [[A, B, tA], [B, A, tB]] as const) {
      const r = await fetch(`${http}/messages?with=${other}`, { headers: H(SECRET, t) });
      expect(r.status).toBe(200);
      const rows = (await r.json()) as any[];
      expect(rows.length).toBe(1);
      expect(rows[0]).toMatchObject({ id: "h1", from: A, to: B, heard: false, truncated: false });
      expect(rows[0].durationMs).toBe(100);
      const au = await fetch(`${http}/messages/h1/audio`, { headers: H(SECRET, t) });
      expect(au.status).toBe(200);
      expect(au.headers.get("content-type")).toContain("audio/wav");
      expect(new TextDecoder().decode((await au.arrayBuffer()).slice(0, 4))).toBe("RIFF");
    }
    for (const e of [ea, eb]) {
      expect(e.got.map((x) => x.phase)).toEqual(["started", "ended"]);
      expect(e.got[1].durationMs).toBe(100);
      e.ws.close();
    }
    tx.close();
  });

  test("a hold released before any frames is discarded: no row, discarded event, nothing in /messages", async () => {
    const { base, http, A, B, tA, tB } = await bootH();
    const ea = await evs(base, tA);
    const eb = await evs(base, tB);
    const tx = await send(base, A, B, tA, "h2", 0);
    expect(ea.got.map((x) => x.phase)).toEqual(["started", "discarded"]);
    expect(eb.got.map((x) => x.phase)).toEqual(["started", "discarded"]);
    expect(await relay!.messages.get("h2")).toBeUndefined();
    const r = await fetch(`${http}/messages?with=${A}`, { headers: H(SECRET, tB) });
    expect(await r.json()).toEqual([]);
    ea.ws.close();
    eb.ws.close();
    tx.close();
  });

  test("audio is 404 for a third user", async () => {
    const { base, http, A, B, tA } = await bootH();
    const c = await relay!.users.create({ name: "C", color: "#4aa8ff", eyes: "wide", shape: "bean" });
    const tx = await send(base, A, B, tA, "h3", 3);
    for (const id of ["h3", "nope"]) {
      const r = await fetch(`${http}/messages/${id}/audio`, { headers: H(SECRET, c.token) });
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ error: "not_found" });
    }
    tx.close();
  });

  test("/played marks heard; GET /friends unheard drops to 0; receiver gets a heard event", async () => {
    const { base, http, A, B, tA, tB } = await bootH();
    const eb = await evs(base, tB);
    const tx = await send(base, A, B, tA, "h4", 3);
    const unheard = async () => ((await (await fetch(`${http}/friends`, { headers: H(SECRET, tB) })).json()) as any[])[0].unheard;
    expect(await unheard()).toBe(1);
    const r = await fetch(`${http}/played`, {
      method: "POST",
      headers: { ...H(SECRET, tB), "content-type": "application/json" },
      body: JSON.stringify({ deviceId: B, msgId: "h4" }),
    });
    expect(r.status).toBe(204);
    expect(await unheard()).toBe(0);
    expect(eb.got.filter((e) => e.type === "heard")).toEqual([{ type: "heard", msgId: "h4", from: A }]);
    eb.ws.close();
    tx.close();
  });

  test("POST /messages/:id/heard: receiver only; idempotent; GET /messages validates params", async () => {
    const { base, http, A, B, tA, tB } = await bootH();
    const tx = await send(base, A, B, tA, "h5", 3);
    const heard = (t: string, id = "h5") => fetch(`${http}/messages/${id}/heard`, { method: "POST", headers: H(SECRET, t) });
    expect((await heard(tA)).status).toBe(404); // sender cannot mark
    expect((await heard(tB, "nope")).status).toBe(404);
    expect((await heard(tB)).status).toBe(204);
    expect((await heard(tB)).status).toBe(204);
    expect((await relay!.messages.get("h5"))!.heard).toBe(true);
    const g = (q: string) => fetch(`${http}/messages${q}`, { headers: H(SECRET, tA) });
    const r1 = await g("");
    expect(r1.status).toBe(400);
    expect(await r1.json()).toEqual({ error: "bad_request" });
    const x = await relay!.users.create({ name: "X", color: "#4aa8ff", eyes: "wide", shape: "bean" });
    const r2 = await g(`?with=${x.user.id}`);
    expect(r2.status).toBe(403);
    expect(await r2.json()).toEqual({ error: "not_friends" });
    expect(((await (await g(`?with=${B}&limit=abc&before=NaN`)).json()) as any[]).length).toBe(1);
    tx.close();
  });

  test("a traversal msgId is refused with an error frame; no file appears outside audioDir", async () => {
    const { mkdirSync, existsSync } = require("node:fs") as typeof import("node:fs");
    const root = mkdtempSync(`${tmpdir()}/ping-trav-`);
    mkdirSync(`${root}/audio`);
    const { base, A, B, tA } = await boot({ audioDir: `${root}/audio`, log: () => {} });
    const tx = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
    const c = collect(tx);
    tx.send(start("../evil", A, B));
    tx.send(frame(0));
    tx.send(JSON.stringify({ type: "end" }));
    await Bun.sleep(150);
    expect(c.texts[0]).toMatchObject({ type: "error", code: "bad_request" });
    expect(existsSync(`${root}/evil.wav`)).toBe(false);
    tx.close();
  });

  test("malformed percent-encoding gives JSON 404 on /messages/:id/audio and /rx/:id", async () => {
    const { http, tA } = await boot({ log: () => {} });
    const a = await fetch(`${http}/messages/%E0%A4%A/audio`, { headers: H(SECRET, tA) });
    expect(a.status).toBe(404);
    expect(await a.json()).toEqual({ error: "not_found" });
    const r = await fetch(`${http}/rx/%E0%A4%A?token=${tA}&secret=${SECRET}`);
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: "not_found" });
  });

  test("a kept message is transcribed and both sides get the transcript event", async () => {
    const { base, A, B, tA, tB } = await boot({
      audioDir: mkdtempSync(`${tmpdir()}/ping-tr-`),
      log: () => {},
      transcriber: { transcribe: async () => "hej" },
    });
    const ea = await evs(base, tA);
    const eb = await evs(base, tB);
    const tx = await send(base, A, B, tA, "t1", 5);
    await relay!.transcriptions.idle();
    await Bun.sleep(50);
    for (const e of [ea, eb]) {
      expect(e.got.filter((x) => x.type === "transcript")).toEqual([
        { type: "transcript", msgId: "t1", status: "done", text: "hej" },
      ]);
      e.ws.close();
    }
    tx.close();
  });

  test("with no transcriber both sides get status none", async () => {
    const { base, A, B, tA, tB } = await boot({ audioDir: mkdtempSync(`${tmpdir()}/ping-tr-`), log: () => {} });
    const ea = await evs(base, tA);
    const eb = await evs(base, tB);
    const tx = await send(base, A, B, tA, "t2", 5);
    await relay!.transcriptions.idle();
    await Bun.sleep(50);
    for (const e of [ea, eb]) {
      expect(e.got.filter((x) => x.type === "transcript")).toEqual([{ type: "transcript", msgId: "t2", status: "none" }]);
      e.ws.close();
    }
    expect((await relay!.messages.get("t2"))!.transcriptStatus).toBe("none");
    tx.close();
  });

  describe("missed pushes", () => {
    const sendMsg = async (base: string, A: string, B: string, tA: string, id: string, frames: number) => {
      const tx = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
      tx.send(start(id, A, B));
      for (let i = 0; i < frames; i++) tx.send(frame(i));
      tx.send(JSON.stringify({ type: "end" }));
      await Bun.sleep(80);
      tx.close();
    };

    test("undeliverable wake → missed push with count of unheard from that sender", async () => {
      const { base, missed, A, B, tA } = await boot();
      await sendMsg(base, A, B, tA, "k1", 3);
      await sendMsg(base, A, B, tA, "k2", 3);
      // wake failed at start (before frames existed); the push goes out once the message is kept
      expect(missed).toEqual([
        { to: B, from: A, senderName: "A", count: 1 },
        { to: B, from: A, senderName: "A", count: 2 },
      ]);
    });

    test("wake failing after the message already ended pushes immediately, exactly once", async () => {
      let open_!: () => void;
      const gate = new Promise<void>((r) => (open_ = r));
      const { base, missed, A, B, tA } = await boot({}, { gate });
      await sendMsg(base, A, B, tA, "k3", 3);
      expect(missed).toEqual([]);
      open_();
      await Bun.sleep(50);
      expect(missed).toEqual([{ to: B, from: A, senderName: "A", count: 1 }]);
      expect((await relay!.messages.get("k3"))?.heard).toBe(false);
    });

    test("a played message never triggers a missed push", async () => {
      const { base, http, missed, A, B, tA, tB } = await boot({}, { via: "control" });
      const tx = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
      tx.send(start("pl1", A, B));
      tx.send(frame(0));
      const rx = await open(`${base}/rx/pl1?deviceId=${B}&token=${tB}&secret=${SECRET}`);
      collect(rx);
      tx.send(JSON.stringify({ type: "end" }));
      await Bun.sleep(80);
      const r = await fetch(`${http}/played`, {
        method: "POST",
        headers: { "x-ping-secret": SECRET, authorization: `Bearer ${tB}`, "content-type": "application/json" },
        body: JSON.stringify({ deviceId: B, msgId: "pl1" }),
      });
      expect(r.status).toBe(204);
      await Bun.sleep(50);
      tx.close();
      expect(missed).toEqual([]);
    });

    const noAck = async (id: string, latePlayed: boolean) => {
      const { base, http, missed, A, B, tA, tB } = await boot(
        { endAckFallbackMs: 40, missedGraceMs: 250 },
        { via: "control" },
      );
      const marked: string[] = [];
      const orig = relay!.messages.markMissed.bind(relay!.messages);
      relay!.messages.markMissed = (m: string) => (marked.push(m), orig(m));
      const tx = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
      tx.send(start(id, A, B));
      tx.send(frame(0));
      const rx = await open(`${base}/rx/${id}?deviceId=${B}&token=${tB}&secret=${SECRET}`);
      collect(rx);
      tx.send(JSON.stringify({ type: "end" }));
      await Bun.sleep(120); // past the 40 ms end-ack fallback, inside the grace
      expect(missed).toEqual([]);
      if (latePlayed)
        await fetch(`${http}/played`, {
          method: "POST",
          headers: { "x-ping-secret": SECRET, authorization: `Bearer ${tB}`, "content-type": "application/json" },
          body: JSON.stringify({ deviceId: B, msgId: id }),
        });
      await Bun.sleep(300);
      tx.close();
      return { missed, marked, A, B };
    };

    test("no_ack then a late /played within the grace → no missed push", async () => {
      const r = await noAck("na1", true);
      expect(r.missed).toEqual([]);
      expect(r.marked).toEqual([]);
    });

    test("no_ack with no /played → exactly one missed push after the grace, marked missed", async () => {
      const r = await noAck("na2", false);
      expect(r.missed).toEqual([{ to: r.B, from: r.A, senderName: "A", count: 1 }]);
      expect(r.marked).toEqual(["na2"]);
    });

    // Receiver connects, the message ends, the phone holds it and posts /held (or not).
    const heldFlow = async (id: string, opts: { held?: "before_fallback" | "after_fallback"; playedAfter?: boolean }) => {
      // "before_fallback" must not race the end-ack fallback: make it far longer than the test.
      const endAckFallbackMs = opts.held === "before_fallback" ? 60_000 : 40;
      const b = await boot({ endAckFallbackMs, missedGraceMs: 250, log: () => {} }, { via: "control" });
      const { base, http, A, B, tA, tB } = b;
      const evA = await evsM(base, tA);
      const evB = await evsM(base, tB);
      const tx = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
      tx.send(start(id, A, B));
      tx.send(frame(0));
      const rx = await open(`${base}/rx/${id}?deviceId=${B}&token=${tB}&secret=${SECRET}`);
      collect(rx);
      tx.send(JSON.stringify({ type: "end" }));
      await Bun.sleep(opts.held === "after_fallback" ? 120 : 20);
      const post = (path: string, token: string, body: unknown) =>
        fetch(`${http}${path}`, {
          method: "POST",
          headers: { "x-ping-secret": SECRET, authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      if (opts.held) expect((await post("/held", tB, { deviceId: B, msgId: id })).status).toBe(204);
      if (opts.playedAfter) expect((await post("/played", tB, { deviceId: B, msgId: id })).status).toBe(204);
      await Bun.sleep(350); // past fallback + grace
      const unheard = ((await (await fetch(`${http}/friends`, { headers: { "x-ping-secret": SECRET, authorization: `Bearer ${tB}` } })).json()) as any[])[0].unheard;
      tx.close();
      evA.ws.close();
      evB.ws.close();
      return { ...b, post, unheard, evA: evA.got, evB: evB.got };
    };
    const evsM = async (base: string, token: string) => {
      const got: any[] = [];
      const ws = new WebSocket(`${base}/events?token=${token}&secret=${SECRET}`);
      ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
      await new Promise((r) => (ws.onopen = r));
      return { got, ws };
    };

    test("/held sends no missed push and leaves the message unheard", async () => {
      const r = await heldFlow("hd1", { held: "before_fallback" });
      expect(r.missed).toEqual([]);
      expect(r.unheard).toBe(1);
      expect((await relay!.messages.get("hd1"))?.heard).toBe(false);
      expect(relay!.queue.current(r.B)).toBeUndefined();
    });

    test("/held after the end-ack fallback still cancels the pending missed push", async () => {
      const r = await heldFlow("hd2", { held: "after_fallback" });
      expect(r.missed).toEqual([]);
      expect(r.unheard).toBe(1);
    });

    test("/held emits a held event to sender and receiver", async () => {
      const r = await heldFlow("hd3", { held: "before_fallback" });
      const ev = { type: "held", msgId: "hd3", from: r.A, to: r.B };
      expect(r.evA.filter((e) => e.type === "held")).toEqual([ev]);
      expect(r.evB.filter((e) => e.type === "held")).toEqual([ev]);
    });

    test("/played after /held still marks the message heard", async () => {
      const r = await heldFlow("hd4", { held: "before_fallback", playedAfter: true });
      expect(r.unheard).toBe(0);
      expect(r.missed).toEqual([]);
      expect(r.evB.filter((e) => e.type === "heard")).toEqual([{ type: "heard", msgId: "hd4", from: r.A }]);
    });

    const postAs = (http: string, token: string | undefined, path: string, body: unknown) =>
      fetch(`${http}${path}`, {
        method: "POST",
        headers: {
          "x-ping-secret": SECRET,
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      });

    test("/held auth and validation: 401, 403, 400; unknown and the sender's own message are no-ops", async () => {
      const { base, http, A, B, tA, tB } = await boot({ endAckFallbackMs: 60_000, log: () => {} }, { via: "control" });
      const evA = await evsM(base, tA);
      const evB = await evsM(base, tB);
      const tx = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
      tx.send(start("hd5", A, B));
      tx.send(frame(0));
      const rx = await open(`${base}/rx/hd5?deviceId=${B}&token=${tB}&secret=${SECRET}`);
      collect(rx);
      tx.send(JSON.stringify({ type: "end" }));
      await Bun.sleep(50);
      expect((await postAs(http, undefined, "/held", { deviceId: B, msgId: "hd5" })).status).toBe(401);
      expect((await postAs(http, tA, "/held", { deviceId: B, msgId: "hd5" })).status).toBe(403);
      expect((await postAs(http, tB, "/held", { deviceId: B })).status).toBe(400);
      expect((await postAs(http, tB, "/held", { deviceId: B, msgId: "nope" })).status).toBe(204);
      expect((await postAs(http, tA, "/held", { deviceId: A, msgId: "hd5" })).status).toBe(204);
      await Bun.sleep(50);
      expect(relay!.queue.current(B)).toBe("hd5");
      expect((await relay!.messages.get("hd5"))?.heard).toBe(false);
      expect([...evA.got, ...evB.got].filter((e) => e.type === "held")).toEqual([]);
      tx.close();
      evA.ws.close();
      evB.ws.close();
    });

    test("/held wakes the next queued message; a repeated /held emits once", async () => {
      const { base, http, wakes, A, B, tA, tB } = await boot({ endAckFallbackMs: 60_000, log: () => {} }, { via: "control" });
      const evB = await evsM(base, tB);
      const tx1 = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
      tx1.send(start("hq1", A, B));
      tx1.send(frame(0));
      const rx = await open(`${base}/rx/hq1?deviceId=${B}&token=${tB}&secret=${SECRET}`);
      collect(rx);
      tx1.send(JSON.stringify({ type: "end" }));
      const tx2 = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
      tx2.send(start("hq2", A, B));
      tx2.send(frame(0));
      tx2.send(JSON.stringify({ type: "end" }));
      await Bun.sleep(80);
      expect(wakes).toEqual([`${B}:hq1`]);
      expect((await postAs(http, tB, "/held", { deviceId: B, msgId: "hq1" })).status).toBe(204);
      await Bun.sleep(30);
      expect(wakes).toEqual([`${B}:hq1`, `${B}:hq2`]);
      expect(relay!.queue.current(B)).toBe("hq2");
      expect((await postAs(http, tB, "/held", { deviceId: B, msgId: "hq1" })).status).toBe(204);
      await Bun.sleep(30);
      expect(evB.got.filter((e) => e.type === "held").map((e) => e.msgId)).toEqual(["hq1"]);
      tx1.close();
      tx2.close();
      evB.ws.close();
    });

    test("/held for a message still queued behind another: no event, its missed push still goes out", async () => {
      const { base, http, missed, A, B, tA, tB } = await boot({ endAckFallbackMs: 40, missedGraceMs: 150, log: () => {} }, { via: "control" });
      const evB = await evsM(base, tB);
      const tx1 = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
      tx1.send(start("qq1", A, B));
      tx1.send(frame(0));
      const rx1 = await open(`${base}/rx/qq1?deviceId=${B}&token=${tB}&secret=${SECRET}`);
      collect(rx1);
      const tx2 = await open(`${base}/tx?deviceId=${A}&token=${tA}&secret=${SECRET}`);
      tx2.send(start("qq2", A, B));
      tx2.send(frame(0));
      tx2.send(JSON.stringify({ type: "end" }));
      await Bun.sleep(30);
      expect(relay!.queue.pending(B)).toEqual(["qq2"]);
      expect((await postAs(http, tB, "/held", { deviceId: B, msgId: "qq2" })).status).toBe(204);
      expect(relay!.queue.pending(B)).toEqual(["qq2"]);
      tx1.send(JSON.stringify({ type: "end" })); // qq1 → no_ack after 40 ms, then qq2 is delivered
      await Bun.sleep(100);
      expect(relay!.queue.current(B)).toBe("qq2");
      const rx2 = await open(`${base}/rx/qq2?deviceId=${B}&token=${tB}&secret=${SECRET}`);
      collect(rx2);
      await Bun.sleep(400); // qq2: fallback 40 + grace 150
      expect(missed.map((m) => m.count)).toEqual([2, 2]);
      expect(evB.got.filter((e) => e.type === "held")).toEqual([]);
      tx1.close();
      tx2.close();
      evB.ws.close();
    });

    test("a discarded (zero-frame) message never triggers a missed push", async () => {
      const { base, missed, A, B, tA } = await boot();
      await sendMsg(base, A, B, tA, "z1", 0);
      expect(await relay!.messages.get("z1")).toBeUndefined();
      expect(missed).toEqual([]);
    });
  });
});

describe("decision log", () => {
  const { mkdtempSync, readFileSync, existsSync } = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const post = (http: string, token: string, body: string) =>
    fetch(`${http}/metrics/decision`, {
      method: "POST",
      headers: { "x-ping-secret": SECRET, authorization: `Bearer ${token}`, "content-type": "application/json" },
      body,
    });

  test("/metrics/decision appends a line", async () => {
    const file = `${mkdtempSync(`${tmpdir()}/ping-dec-`)}/decisions.jsonl`;
    const { http, B, tB } = await boot({ decisionsFile: file, log: () => {} });
    const decision = { level: "BUZZ", rule: "ringer", inputs: { ringer: "vibrate" } };
    expect((await post(http, tB, JSON.stringify({ deviceId: B, msgId: "d1", decision }))).status).toBe(204);
    expect((await post(http, tB, JSON.stringify({ deviceId: B, msgId: "d2", decision: { level: "LOUD" } }))).status).toBe(204);
    const lines = readFileSync(file, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
    expect(lines.length).toBe(2);
    expect(lines[0]).toMatchObject({ deviceId: B, msgId: "d1", level: "BUZZ", rule: "ringer", inputs: { ringer: "vibrate" } });
    expect(typeof lines[0].at).toBe("string");
    expect(lines[1]).toMatchObject({ deviceId: B, msgId: "d2", level: "LOUD" });
  });

  test("/metrics/decision validates auth, owner, body shape and size", async () => {
    const file = `${mkdtempSync(`${tmpdir()}/ping-dec-`)}/decisions.jsonl`;
    const { http, B, tA, tB } = await boot({ decisionsFile: file, log: () => {} });
    const ok = (deviceId: string) => JSON.stringify({ deviceId, msgId: "d", decision: { level: "LOUD" } });
    const noBearer = await fetch(`${http}/metrics/decision`, { method: "POST", headers: { "x-ping-secret": SECRET }, body: ok(B) });
    expect(noBearer.status).toBe(401);
    expect((await post(http, tA, ok(B))).status).toBe(403);
    expect((await post(http, tB, JSON.stringify({ deviceId: B, msgId: 3, decision: {} }))).status).toBe(400);
    expect((await post(http, tB, JSON.stringify({ deviceId: B, msgId: "d", decision: "x" }))).status).toBe(400);
    expect((await post(http, tB, JSON.stringify({ deviceId: B, msgId: "d", decision: [1] }))).status).toBe(400);
    expect((await post(http, tB, JSON.stringify({ deviceId: B, msgId: "d", decision: null }))).status).toBe(400);
    expect((await post(http, tB, "not json")).status).toBe(400);
    const big = JSON.stringify({ deviceId: B, msgId: "d", decision: { pad: "x".repeat(17_000) } });
    expect((await post(http, tB, big)).status).toBe(413);
    expect(existsSync(file)).toBe(false);
  });

  test("/metrics/decision refuses a chunked body over 16 KiB (no Content-Length)", async () => {
    const file = `${mkdtempSync(`${tmpdir()}/ping-dec-`)}/decisions.jsonl`;
    const { http, B, tB } = await boot({ decisionsFile: file, log: () => {} });
    const enc = new TextEncoder();
    const chunk = enc.encode("x".repeat(1024));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent === 0) c.enqueue(enc.encode(`{"deviceId":"${B}","msgId":"d","decision":{"pad":"`));
        if (sent >= 20) {
          c.enqueue(enc.encode(`"}}`));
          c.close();
          return;
        }
        sent++;
        c.enqueue(chunk);
      },
    });
    const r = await fetch(`${http}/metrics/decision`, {
      method: "POST",
      headers: { "x-ping-secret": SECRET, authorization: `Bearer ${tB}`, "content-type": "application/json" },
      body: stream,
      // @ts-expect-error Bun/undici streaming request option
      duplex: "half",
    });
    expect(r.status).toBe(413);
    expect(existsSync(file)).toBe(false);
  });
});
