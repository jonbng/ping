import { afterEach, expect, test } from "bun:test";
import { startRelay, type Relay } from "../src/server";

const SECRET = "s3cret";
let relay: Relay | undefined;
afterEach(() => {
  relay?.stop();
  relay = undefined;
});

async function boot() {
  relay = await startRelay({
    port: 0,
    secret: SECRET,
    log: () => {},
    router: { wake: async () => ({ via: "none", sentAt: Date.now() }), notifyMissed: async () => {}, attachControl: () => () => {} },
  });
  return { http: `http://localhost:${relay.port}`, ws: `ws://localhost:${relay.port}` };
}

const profile = { name: "Ada", color: "#ff6b4a", eyes: "dots", shape: "round" };
/** What the relay sends back for `profile`: the hair defaults plus the sound derived from Ada's blob. */
const shown = { ...profile, hair: "bald", hairColor: "#5c3a26", sound: { v: 1, voice: "marimba", motif: "knock", pitch: "mid" } };
const H = { "x-ping-secret": SECRET, "content-type": "application/json" };
const auth = (token: string) => ({ ...H, authorization: `Bearer ${token}` });

async function mk(http: string, over: Record<string, unknown> = {}) {
  const r = await fetch(`${http}/users`, { method: "POST", headers: H, body: JSON.stringify({ ...profile, ...over }) });
  expect(r.status).toBe(201);
  return (await r.json()) as { id: string; code: string; token: string; user: any };
}

function events(url: string) {
  const got: any[] = [];
  const ws = new WebSocket(url);
  const closed = new Promise<number>((res) => (ws.onclose = (e) => res(e.code)));
  ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
  const opened = new Promise<void>((res) => (ws.onopen = () => res()));
  return { ws, got, closed, opened };
}

test("POST /users → token works for GET /me; missing/invalid token → 401 unauthorized", async () => {
  const { http } = await boot();
  const u = await mk(http);
  expect(u.user).toEqual({ id: u.id, ...shown });
  const me = await fetch(`${http}/me`, { headers: auth(u.token) });
  expect(me.status).toBe(200);
  expect(await me.json()).toEqual({ id: u.id, code: u.code, ...shown });
  for (const headers of [H, auth("nope")]) {
    const r = await fetch(`${http}/me`, { headers });
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: "unauthorized" });
  }
});

test("POST /users rejects a bad profile with 400 bad_profile", async () => {
  const { http } = await boot();
  const r = await fetch(`${http}/users`, { method: "POST", headers: H, body: JSON.stringify({ ...profile, color: "red" }) });
  expect(r.status).toBe(400);
  expect(await r.json()).toEqual({ error: "bad_profile" });
});

test("add friend by loose code; both sides see each other; other side gets a friend event", async () => {
  const { http, ws } = await boot();
  const a = await mk(http, { name: "A" });
  const b = await mk(http, { name: "B" });
  const ev = events(`${ws}/events?token=${b.token}&secret=${SECRET}`);
  await ev.opened;
  const r = await fetch(`${http}/friends`, {
    method: "POST",
    headers: auth(a.token),
    body: JSON.stringify({ code: b.code.toLowerCase().replaceAll("-", " ") }),
  });
  expect(r.status).toBe(201);
  expect((await r.json()).id).toBe(b.id);
  const fb = (await (await fetch(`${http}/friends`, { headers: auth(b.token) })).json()) as any[];
  expect(fb.map((f) => f.id)).toEqual([a.id]);
  const fa = (await (await fetch(`${http}/friends`, { headers: auth(a.token) })).json()) as any[];
  expect(fa.map((f) => f.id)).toEqual([b.id]);
  await Bun.sleep(50);
  const fe = ev.got.find((e) => e.type === "friend");
  expect(fe.friend).toMatchObject({ id: a.id, name: "A", unheard: 0, lastMessageAt: null });
  ev.ws.close();
});

test("own code → 400 own_code; twice → 409 already_friends; unknown → 404 unknown_code", async () => {
  const { http } = await boot();
  const a = await mk(http);
  const b = await mk(http);
  const add = (token: string, code: string) =>
    fetch(`${http}/friends`, { method: "POST", headers: auth(token), body: JSON.stringify({ code }) });
  let r = await add(a.token, a.code);
  expect([r.status, (await r.json()).error]).toEqual([400, "own_code"]);
  r = await add(a.token, "ZZZZ-ZZZZ-ZZZZ");
  expect([r.status, (await r.json()).error]).toEqual([404, "unknown_code"]);
  expect((await add(a.token, b.code)).status).toBe(201);
  r = await add(a.token, b.code);
  expect([r.status, (await r.json()).error]).toEqual([409, "already_friends"]);
  r = await add(b.token, a.code);
  expect([r.status, (await r.json()).error]).toEqual([409, "already_friends"]);
});

test("PATCH /me emits profile to friends", async () => {
  const { http, ws } = await boot();
  const a = await mk(http);
  const b = await mk(http);
  await fetch(`${http}/friends`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ code: b.code }) });
  const ev = events(`${ws}/events?token=${b.token}&secret=${SECRET}`);
  await ev.opened;
  const r = await fetch(`${http}/me`, { method: "PATCH", headers: auth(a.token), body: JSON.stringify({ name: "Grace" }) });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ id: a.id, code: a.code, ...shown, name: "Grace" });
  await Bun.sleep(50);
  expect(ev.got).toEqual([{ type: "profile", user: { id: a.id, ...shown, name: "Grace" } }]);
  const bad = await fetch(`${http}/me`, { method: "PATCH", headers: auth(a.token), body: JSON.stringify({ eyes: "x" }) });
  expect(bad.status).toBe(400);
  ev.ws.close();
});

test("every route except /health still needs the shared secret", async () => {
  const { http, ws } = await boot();
  const u = await mk(http);
  expect((await fetch(`${http}/health`)).status).toBe(200);
  expect((await fetch(`${http}/users`, { method: "POST", body: JSON.stringify(profile) })).status).toBe(401);
  for (const [m, p] of [["GET", "/me"], ["GET", "/friends"], ["POST", "/friends"]] as const) {
    const r = await fetch(`${http}${p}`, { method: m, headers: { authorization: `Bearer ${u.token}` }, body: m === "POST" ? "{}" : undefined });
    expect(r.status).toBe(401);
  }
  await expect(
    new Promise((res, rej) => {
      const s = new WebSocket(`${ws}/events?token=${u.token}`);
      s.onopen = () => res(1);
      s.onerror = () => rej(new Error("x"));
    }),
  ).rejects.toThrow();
});

test("/events with a bad token is closed with 4401; /tx and /rx reject with 401; deviceId must match token", async () => {
  const { http, ws } = await boot();
  const u = await mk(http);
  const ev = events(`${ws}/events?token=bad&secret=${SECRET}`);
  expect(await ev.closed).toBe(4401);
  for (const url of [
    `${ws}/tx?secret=${SECRET}`,
    `${ws}/tx?token=bad&secret=${SECRET}`,
    `${ws}/tx?token=${u.token}&deviceId=someone-else&secret=${SECRET}`,
  ])
    await expect(new Promise((res, rej) => { const s = new WebSocket(url); s.onopen = () => res(1); s.onerror = () => rej(new Error("x")); })).rejects.toThrow();
  const ok = new WebSocket(`${ws}/tx?token=${u.token}&deviceId=${u.id}&secret=${SECRET}`);
  await new Promise((res) => (ok.onopen = res));
  ok.close();
});

test("/register and /played need the token and the matching device id", async () => {
  const { http } = await boot();
  const a = await mk(http);
  const b = await mk(http);
  const post = (path: string, token: string | undefined, body: unknown) =>
    fetch(`${http}${path}`, { method: "POST", headers: token ? auth(token) : H, body: JSON.stringify(body) });
  const reg = { deviceId: a.id, platform: "android", token: "fcm" };
  expect((await post("/register", undefined, reg)).status).toBe(401);
  expect((await post("/register", b.token, reg)).status).toBe(403);
  expect((await post("/register", a.token, reg)).status).toBe(204);
  expect((await post("/played", undefined, { deviceId: a.id, msgId: "x" })).status).toBe(401);
  expect((await post("/played", b.token, { deviceId: a.id, msgId: "x" })).status).toBe(403);
  expect((await post("/played", a.token, { deviceId: a.id, msgId: "x" })).status).toBe(204);
});

// Sound IDs (spec 2026-12-05-sound-ids-design.md §6.3).
const bell = { v: 1, voice: "bell", motif: "triple", pitch: "high" };

test("a sound given at POST /users reaches friends through /friends and the friend event", async () => {
  const { http, ws } = await boot();
  const a = await mk(http, { sound: bell });
  expect(a.user.sound).toEqual(bell);
  const b = await mk(http);
  const ev = events(`${ws}/events?token=${a.token}&secret=${SECRET}`);
  await ev.opened;
  await fetch(`${http}/friends`, { method: "POST", headers: auth(b.token), body: JSON.stringify({ code: a.code }) });
  const list = (await (await fetch(`${http}/friends`, { headers: auth(b.token) })).json()) as any[];
  expect(list[0].sound).toEqual(bell);
  await Bun.sleep(50);
  const friendEv = ev.got.find((e) => e.type === "friend");
  expect(friendEv.friend.sound).toEqual(shown.sound); // b has Ada's derived default
  ev.ws.close();
});

test("PATCH /me {sound} changes only the sound and emits profile with it", async () => {
  const { http, ws } = await boot();
  const a = await mk(http);
  const b = await mk(http);
  await fetch(`${http}/friends`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ code: b.code }) });
  const ev = events(`${ws}/events?token=${b.token}&secret=${SECRET}`);
  await ev.opened;
  const r = await fetch(`${http}/me`, { method: "PATCH", headers: auth(a.token), body: JSON.stringify({ sound: bell }) });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ id: a.id, code: a.code, ...shown, sound: bell });
  await Bun.sleep(50);
  expect(ev.got).toEqual([{ type: "profile", user: { id: a.id, ...shown, sound: bell } }]);
  ev.ws.close();
});

test("a bad sound is 400 bad_profile and changes nothing", async () => {
  const { http } = await boot();
  const a = await mk(http);
  for (const sound of [{ ...bell, voice: "kazoo" }, { ...bell, v: 2 }, "nope", null]) {
    const r = await fetch(`${http}/me`, { method: "PATCH", headers: auth(a.token), body: JSON.stringify({ name: "Zed", sound }) });
    expect([r.status, (await r.json()).error]).toEqual([400, "bad_profile"]);
  }
  const bad = await fetch(`${http}/users`, { method: "POST", headers: H, body: JSON.stringify({ ...profile, sound: { v: 1 } }) });
  expect(bad.status).toBe(400);
  expect(await (await fetch(`${http}/me`, { headers: auth(a.token) })).json()).toEqual({ id: a.id, code: a.code, ...shown });
});
