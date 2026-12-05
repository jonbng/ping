// Task 5 gate: the edge router in real workerd. Auth 401s match the VPS relay's JSON exactly; REST
// rides the D1/R2 stores through the same api.ts the VPS relay runs; upgrades forward to the right
// Durable Object (the stubs answer 501 — proof of routing, not of behavior, which lands with Tasks
// 6–7); old-build /rx resolution reads the pair from D1, new-build ?from= skips the read.
import { applyD1Migrations, env, reset, SELF } from "cloudflare:test";
import { beforeEach, expect, test } from "vitest";
import { D1MessageLog } from "../src/stores/d1Messages";

const H = { "x-ping-secret": "test-secret", "content-type": "application/json" };
const auth = (token: string) => ({ ...H, authorization: `Bearer ${token}` });
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);
const profile = { name: "Ada", color: "#ff6b4a", eyes: "dots", shape: "round" };

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.MIGRATIONS);
});

/** Two friends, as the phone would make them. */
async function pair() {
  const mk = async (name: string) => {
    const r = await SELF.fetch("https://relay.test/users", { method: "POST", headers: H, body: JSON.stringify({ ...profile, name }) });
    expect(r.status).toBe(201);
    return (await r.json()) as { id: string; code: string; token: string };
  };
  const a = await mk("A");
  const b = await mk("B");
  const add = await SELF.fetch("https://relay.test/friends", { method: "POST", headers: auth(a.token), body: JSON.stringify({ code: b.code }) });
  expect(add.status).toBe(201);
  return { a, b };
}

test("health is open; everything else needs the secret", async () => {
  expect((await SELF.fetch("https://relay.test/health")).status).toBe(200);
  for (const r of [
    await SELF.fetch("https://relay.test/me"),
    await SELF.fetch("https://relay.test/me", { headers: { "x-ping-secret": "bad" } }),
  ])
    expect([r.status, await r.json()]).toEqual([401, { error: "unauthorized" }]);
});

test("identity REST over the D1 stores: /users → token, /me, /friends, /messages", async () => {
  const { a, b } = await pair();
  const me = await (await SELF.fetch("https://relay.test/me", { headers: auth(a.token) })).json();
  expect(me).toMatchObject({ id: a.id, code: a.code, name: "A" });

  const bad = await SELF.fetch("https://relay.test/me", { headers: auth("nope") });
  expect(bad.status).toBe(401);

  const friends = (await (await SELF.fetch("https://relay.test/friends", { headers: auth(b.token) })).json()) as { id: string }[];
  expect(friends.map((f) => f.id)).toEqual([a.id]);

  const nope = await SELF.fetch("https://relay.test/messages?with=x", { headers: auth(a.token) });
  expect([nope.status, await nope.json()]).toEqual([403, { error: "not_friends" }]);
  const ok = await SELF.fetch(`https://relay.test/messages?with=${b.id}`, { headers: auth(a.token) });
  expect(await ok.json()).toEqual([]);
});

test("a photo through the R2 asset loader: PUT then GET, bytes and headers intact", async () => {
  const { a, b } = await pair();
  const put = await SELF.fetch(`https://relay.test/messages/p1/photo?to=${b.id}`, {
    method: "PUT",
    headers: { ...auth(a.token), "content-type": "image/jpeg" },
    body: JPEG,
  });
  expect(put.status).toBe(204);
  const get = await SELF.fetch("https://relay.test/messages/p1/photo", { headers: auth(b.token) });
  expect(get.status).toBe(200);
  expect(get.headers.get("content-type")).toBe("image/jpeg");
  expect(get.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  expect(new Uint8Array(await get.arrayBuffer())).toEqual(JPEG);
  // The R2 key is where the store said it would be.
  expect(await env.AUDIO.head("audio/p1.jpg")).not.toBeNull();
});

test("/register validates and stores the push token in D1", async () => {
  const { a, b } = await pair();
  const reg = { deviceId: a.id, platform: "android", token: "fcm-token" };
  expect((await SELF.fetch("https://relay.test/register", { method: "POST", headers: H, body: JSON.stringify(reg) })).status).toBe(401); // no bearer
  expect((await SELF.fetch("https://relay.test/register", { method: "POST", headers: auth(b.token), body: JSON.stringify(reg) })).status).toBe(403); // not mine
  expect((await SELF.fetch("https://relay.test/register", { method: "POST", headers: auth(a.token), body: JSON.stringify({ ...reg, platform: "windows" }) })).status).toBe(400);
  expect((await SELF.fetch("https://relay.test/register", { method: "POST", headers: auth(a.token), body: JSON.stringify(reg) })).status).toBe(204);
  const row = await env.DB.prepare("select token from registry where device_id = ?").bind(a.id).first<{ token: string }>();
  expect(row!.token).toBe("fcm-token");
});

test("WS upgrades forward to the user's own DO; auth and deviceId are checked first", async () => {
  const { a, b } = await pair();
  // /tx, /ctl and /events upgrade for real now (Task 6): a live socket comes back.
  for (const path of ["/tx", "/ctl", "/events"]) {
    const r = await SELF.fetch(`https://relay.test${path}?token=${a.token}&deviceId=${a.id}&secret=test-secret`, {
      headers: { Upgrade: "websocket" },
    });
    expect(r.status).toBe(101);
    const w = r.webSocket!;
    w.accept();
    w.close();
  }
  // No token, or a deviceId that isn't the token's user: stopped at the gate, JSON 401.
  for (const url of [
    `https://relay.test/tx?deviceId=${a.id}&secret=test-secret`,
    `https://relay.test/tx?token=${a.token}&deviceId=${b.id}&secret=test-secret`,
  ]) {
    const r = await SELF.fetch(url, { headers: { Upgrade: "websocket" } });
    expect([r.status, await r.json()]).toEqual([401, { error: "unauthorized" }]);
  }
});

test("/rx pair resolution: ?from= skips the D1 read; without it the row decides; unknown ids 404", async () => {
  const { a, b } = await pair();
  // New builds: the sender id is already in the wake payload.
  const fast = await SELF.fetch(`https://relay.test/rx/r1?token=${b.token}&deviceId=${b.id}&from=${a.id}&secret=test-secret`, {
    headers: { Upgrade: "websocket" },
  });
  expect(fast.status).toBe(101); // reached the PairDO, which owns the rx socket
  fast.webSocket!.accept();
  fast.webSocket!.close();
  // Old builds: one D1 read finds the pair — but only once the row exists.
  expect([404, { error: "not_found" }]).toEqual([
    (await SELF.fetch(`https://relay.test/rx/r1?token=${b.token}&deviceId=${b.id}&secret=test-secret`, { headers: { Upgrade: "websocket" } })).status,
    await (await SELF.fetch(`https://relay.test/rx/r1?token=${b.token}&deviceId=${b.id}&secret=test-secret`, { headers: { Upgrade: "websocket" } })).json(),
  ]);
  await new D1MessageLog(env.DB, env.AUDIO).started({ msgId: "r1", from: a.id, to: b.id, codec: "pcm16/16000", startedAt: 1000 });
  const resolved = await SELF.fetch(`https://relay.test/rx/r1?token=${b.token}&deviceId=${b.id}&secret=test-secret`, {
    headers: { Upgrade: "websocket" },
  });
  expect(resolved.status).toBe(101); // pair resolved from the row, forwarded to the PairDO
  resolved.webSocket!.accept();
  resolved.webSocket!.close();
});

test("GET /live is store-backed; metrics answer honestly until TelemetryDO lands", async () => {
  const { a, b } = await pair();
  expect((await SELF.fetch(`https://relay.test/live?with=${a.id}`, { headers: auth(b.token) })).status).toBe(200);
  expect((await SELF.fetch(`https://relay.test/live?with=x`, { headers: auth(b.token) })).status).toBe(403);
  const played = await SELF.fetch("https://relay.test/played", {
    method: "POST",
    headers: auth(b.token),
    body: JSON.stringify({ deviceId: b.id, msgId: "x" }),
  });
  expect(played.status).toBe(204); // markHeard no-ops on an unknown id; the queue ack is Task 6
  expect(await (await SELF.fetch("https://relay.test/metrics/recent", { headers: H })).json()).toEqual([]);
});
