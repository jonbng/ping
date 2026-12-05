import { afterEach, expect, test } from "bun:test";
import { exportPKCS8, generateKeyPair, jwtVerify } from "jose";
import { ApnsSender } from "../src/push/apns";
import { PushRouter } from "../src/push/router";
import { BunRegistry } from "../src/registry.bun";
import { startRelay, type Relay } from "../src/server";

const payload = { msgId: "m", from: "alice", senderName: "Alice", relayUrl: "wss://relay", serverSentAt: 123 };
const message = { ...payload, to: "bob", codec: "pcm16/16000" as const, startedAt: 0, frames: [] };

test("APNs signs a provider JWT and sends immediate PTT pushes to the correct environment", async () => {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const calls: { origin: string; headers: Record<string, string>; body: string }[] = [];
  const sender = new ApnsSender({ teamId: "TEAM", keyId: "KEY", bundleId: "dk.johannes.ping.ios",
    privateKey: await exportPKCS8(privateKey), transport: async (origin, _token, headers, body) => {
      calls.push({ origin, headers, body }); return { status: 200, body: "" };
    } });
  expect((await sender.send("ab".repeat(32), payload, "development")).ok).toBe(true);
  await sender.send("cd".repeat(32), payload, "production");
  expect(calls.map(x => x.origin)).toEqual(["https://api.sandbox.push.apple.com", "https://api.push.apple.com"]);
  const { headers, body } = calls[0]!;
  expect(headers["apns-push-type"]).toBe("pushtotalk");
  expect(headers["apns-topic"]).toBe("dk.johannes.ping.ios.voip-ptt");
  expect(headers["apns-priority"]).toBe("10");
  expect(headers["apns-expiration"]).toBe("0");
  expect(JSON.parse(body)).toEqual({ aps: {}, msgId: "m", from: "alice", senderName: "Alice", serverSentAt: 123 });
  const jwt = await jwtVerify(headers.authorization!.slice(7), publicKey, { issuer: "TEAM", algorithms: ["ES256"] });
  expect(jwt.protectedHeader.kid).toBe("KEY");
  expect(calls[1]!.headers.authorization).toBe(headers.authorization);
  await expect(sender.send("../../invalid", payload)).rejects.toThrow("Invalid APNs token");
});

test("iOS wakes through APNs even with a stale attached control socket", async () => {
  const registry = new BunRegistry();
  await registry.upsert({ deviceId: "bob", platform: "ios", token: "aa", environment: "development" });
  let controlSent = false;
  const router = new PushRouter({ registry, relayUrl: "wss://relay", apns: { send: async (token, p, env) => {
    expect(token).toBe("aa"); expect(p.msgId).toBe("m"); expect(env).toBe("development");
    return { ok: true, status: 200, error: undefined };
  } } });
  router.attachControl("bob", { send: () => { controlSent = true; } });
  expect((await router.wake("bob", message)).via).toBe("apns");
  expect(controlSent).toBe(false);
});

test("expired tokens are removed without deleting a concurrently rotated token", async () => {
  const registry = new BunRegistry();
  await registry.upsert({ deviceId: "bob", platform: "ios", token: "aa" });
  const router = new PushRouter({ registry, relayUrl: "wss://relay", apns: { send: async () => {
    await registry.upsert({ deviceId: "bob", platform: "ios", token: "bb" });
    return { ok: false, status: 410, error: "Unregistered" };
  } } });
  await router.wake("bob", message);
  expect((await registry.get("bob"))?.token).toBe("bb");
  await registry.remove("bob", "bb");
  expect(await registry.get("bob")).toBeUndefined();
});

let relay: Relay | undefined;
afterEach(() => { relay?.stop(); relay = undefined; });
test("PTT registration and unregister require the owner's identity and validate environment", async () => {
  const registry = new BunRegistry();
  relay = await startRelay({ port: 0, secret: "test", registry,
    router: new PushRouter({ registry, relayUrl: "wss://relay" }) });
  const a = await relay.users.create({ name: "A", color: "#ff6b4a", eyes: "dots", shape: "round" });
  const b = await relay.users.create({ name: "B", color: "#ff6b4a", eyes: "dots", shape: "round" });
  const post = (path: string, token: string, data: object) => fetch(`http://localhost:${relay!.port}${path}`, {
    method: "POST", headers: { "x-ping-secret": "test", Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const registration = { deviceId: a.user.id, platform: "ios", token: "ab".repeat(32), environment: "production" };
  expect((await post("/register", b.token, registration)).status).toBe(403);
  expect((await post("/register", a.token, { ...registration, environment: "wrong" })).status).toBe(400);
  expect((await post("/register", a.token, registration)).status).toBe(204);
  expect((await registry.get(a.user.id))?.environment).toBe("production");
  expect((await post("/unregister", b.token, registration)).status).toBe(403);
  expect((await post("/unregister", a.token, { ...registration, token: "stale" })).status).toBe(204);
  expect(await registry.get(a.user.id)).toBeDefined();
  expect((await post("/unregister", a.token, registration)).status).toBe(204);
  expect(await registry.get(a.user.id)).toBeUndefined();
});
