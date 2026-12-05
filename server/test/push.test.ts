import { beforeAll, describe, expect, test } from "bun:test";
import { exportPKCS8, generateKeyPair } from "jose";
import { FcmSender, parseServiceAccount } from "../src/push/fcm";
import { PushRouter } from "../src/push/router";
import type { Registry } from "../src/registry";
import { BunRegistry } from "../src/registry.bun";
import type { StoredMessage } from "../src/messageStore";
import type { ServerControl } from "../src/protocol";

let privateKey: string;
beforeAll(async () => {
  const { privateKey: k } = await generateKeyPair("RS256", { extractable: true });
  privateKey = await exportPKCS8(k);
});

const payload = { msgId: "m1", from: "A", senderName: "Alice", relayUrl: "wss://relay", serverSentAt: 123 };

function fakeFetch() {
  const calls: { url: string; body: string; method: string }[] = [];
  const fn = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body ?? ""), method: init?.method ?? "GET" });
    if (String(url).includes("oauth2")) return Response.json({ access_token: "tok", expires_in: 3600 });
    return Response.json({ name: "projects/p/messages/1" });
  }) as unknown as typeof fetch;
  return { calls, fn };
}

describe("FcmSender", () => {
  test("fetches an access token once, then sends a high-priority data message", async () => {
    const f = fakeFetch();
    const s = new FcmSender({
      serviceAccount: { client_email: "svc@p.iam.gserviceaccount.com", private_key: privateKey, project_id: "p" },
      fetch: f.fn,
    });
    const r1 = await s.send("devtoken", payload);
    const r2 = await s.send("devtoken", payload);
    expect(r1.ok && r2.ok).toBe(true);
    const urls = f.calls.map((c) => c.url);
    expect(urls.filter((u) => u.includes("oauth2")).length).toBe(1);
    expect(urls.filter((u) => u === "https://fcm.googleapis.com/v1/projects/p/messages:send").length).toBe(2);
    const body = JSON.parse(f.calls[1]!.body);
    expect(body.message.token).toBe("devtoken");
    expect(body.message.android.priority).toBe("HIGH");
    // Must not outlive the queue's 30 s connect timeout, or a late push replays a stale message.
    expect(body.message.android.ttl).toBe("30s");
    expect(body.message.notification).toBeUndefined();
    for (const v of Object.values(body.message.data)) expect(typeof v).toBe("string");
    expect(body.message.data.serverSentAt).toBe("123");
    // "from" (and keys starting with "google"/"gcm") are reserved by FCM: it rejects the message with 400.
    expect(Object.keys(body.message.data).filter((k) => k === "from" || /^(google|gcm)/.test(k))).toEqual([]);
    expect(body.message.data.senderId).toBe("A");
  });

  test("warm refreshes a token that expires within 10 minutes", async () => {
    const f = fakeFetch();
    let now = 0;
    const s = new FcmSender({
      serviceAccount: { client_email: "x@y", private_key: privateKey, project_id: "p" },
      fetch: f.fn,
      now: () => now,
    });
    await s.send("t", payload); // first token, expires at 3600 s
    now = 55 * 60_000; // 5 min left: the send path (60 s margin) would still use it
    await s.warm();
    const oauth = () => f.calls.filter((c) => c.url.includes("oauth2")).length;
    expect(oauth()).toBe(2);
    await s.send("t", payload);
    expect(oauth()).toBe(2);
  });

  test("warm pings the FCM origin", async () => {
    const f = fakeFetch();
    const s = new FcmSender({ serviceAccount: { client_email: "x@y", private_key: privateKey, project_id: "p" }, fetch: f.fn });
    await s.warm();
    expect(f.calls.some((c) => c.url === "https://fcm.googleapis.com/" && c.method === "HEAD")).toBe(true);
  });

  test("warm survives a failing fetch", async () => {
    const fn = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const s = new FcmSender({
      serviceAccount: { client_email: "x@y", private_key: privateKey, project_id: "p" },
      fetch: fn,
      log: () => {},
    });
    await expect(s.warm()).resolves.toBeUndefined();
  });

  test("reports a non-2xx FCM response as not ok", async () => {
    const fn = (async (url: string | URL) =>
      String(url).includes("oauth2")
        ? Response.json({ access_token: "tok", expires_in: 3600 })
        : new Response("UNREGISTERED", { status: 404 })) as unknown as typeof fetch;
    const s = new FcmSender({
      serviceAccount: { client_email: "x@y", private_key: privateKey, project_id: "p" },
      fetch: fn,
    });
    const r = await s.send("t", payload);
    expect(r).toMatchObject({ ok: false, status: 404 });
  });
});

const msg: StoredMessage = {
  msgId: "m1",
  from: "A",
  to: "B",
  senderName: "Alice",
  codec: "pcm16/16000",
  startedAt: 0,
  frames: [],
};

describe("PushRouter", () => {
  test("uses an attached control channel (warm mode) instead of FCM", async () => {
    const reg = new BunRegistry();
    await reg.upsert({ deviceId: "B", platform: "android", token: "t" });
    const sent: ServerControl[] = [];
    const r = new PushRouter({ registry: reg, relayUrl: "wss://relay" });
    r.attachControl("B", { send: (m) => sent.push(m) });
    const res = await r.wake("B", msg);
    expect(res.via).toBe("control");
    expect(sent[0]).toMatchObject({ type: "incoming", msgId: "m1", from: "A", senderName: "Alice" });
  });

  test("falls back to FCM when no control channel; detach works", async () => {
    const reg = new BunRegistry();
    await reg.upsert({ deviceId: "B", platform: "android", token: "t" });
    const f = fakeFetch();
    const fcm = new FcmSender({
      serviceAccount: { client_email: "x@y", private_key: privateKey, project_id: "p" },
      fetch: f.fn,
    });
    const r = new PushRouter({ registry: reg, fcm, relayUrl: "wss://relay" });
    const detach = r.attachControl("B", { send: () => {} });
    detach();
    const res = await r.wake("B", msg);
    expect(res.via).toBe("fcm");
    expect(res.status).toBe(200);
  });

  test("a token FCM reports as unregistered is removed from the registry", async () => {
    const reg = new BunRegistry();
    await reg.upsert({ deviceId: "B", platform: "android", token: "stale" });
    const fn = (async (url: string | URL) =>
      String(url).includes("oauth2")
        ? Response.json({ access_token: "tok", expires_in: 3600 })
        : Response.json({ error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }, { status: 404 })) as unknown as typeof fetch;
    const fcm = new FcmSender({ serviceAccount: { client_email: "x@y", private_key: privateKey, project_id: "p" }, fetch: fn });
    const r = new PushRouter({ registry: reg, fcm, relayUrl: "wss://relay" });
    expect((await r.wake("B", msg)).via).toBe("fcm");
    expect(await reg.get("B")).toBeUndefined();
  });

  test("notifyMissed sends type=missed, NORMAL priority, 24h ttl, count as string", async () => {
    const reg = new BunRegistry();
    await reg.upsert({ deviceId: "B", platform: "android", token: "tokB" });
    const f = fakeFetch();
    const fcm = new FcmSender({ serviceAccount: { client_email: "x@y", private_key: privateKey, project_id: "p" }, fetch: f.fn });
    const r = new PushRouter({ registry: reg, fcm, relayUrl: "wss://relay" });
    r.attachControl("B", { send: () => {} }); // warm socket must not be used for missed pushes
    await r.notifyMissed("B", { from: "A", senderName: "Alice", count: 3 });
    const send = f.calls.find((c) => c.url.endsWith("messages:send"))!;
    const m = JSON.parse(send.body).message;
    expect(m.token).toBe("tokB");
    expect(m.data).toEqual({ type: "missed", senderId: "A", senderName: "Alice", count: "3" });
    expect(m.android).toEqual({ priority: "NORMAL", ttl: "86400s" });
  });

  test("notifyMissed without an android registration is a no-op; dead token is dropped", async () => {
    const f = fakeFetch();
    const fcm = new FcmSender({ serviceAccount: { client_email: "x@y", private_key: privateKey, project_id: "p" }, fetch: f.fn });
    const r = new PushRouter({ registry: new BunRegistry(), fcm, relayUrl: "wss://relay" });
    await r.notifyMissed("Z", { from: "A", senderName: "Alice", count: 1 });
    expect(f.calls.length).toBe(0);
    const reg = new BunRegistry();
    await reg.upsert({ deviceId: "B", platform: "android", token: "stale" });
    const fn = (async (url: string | URL) =>
      String(url).includes("oauth2")
        ? Response.json({ access_token: "tok", expires_in: 3600 })
        : new Response("UNREGISTERED", { status: 404 })) as unknown as typeof fetch;
    const fcm2 = new FcmSender({ serviceAccount: { client_email: "x@y", private_key: privateKey, project_id: "p" }, fetch: fn });
    await new PushRouter({ registry: reg, fcm: fcm2, relayUrl: "wss://relay" }).notifyMissed("B", { from: "A", senderName: "Alice", count: 1 });
    expect(await reg.get("B")).toBeUndefined();
  });

  test("notifyMissed rejects on an FCM 500 (status in message) but not on 404", async () => {
    const mk = (status: number) =>
      (async (url: string | URL) =>
        String(url).includes("oauth2")
          ? Response.json({ access_token: "tok", expires_in: 3600 })
          : new Response("boom", { status })) as unknown as typeof fetch;
    const router = (status: number, reg: Registry) =>
      new PushRouter({
        registry: reg,
        fcm: new FcmSender({ serviceAccount: { client_email: "x@y", private_key: privateKey, project_id: "p" }, fetch: mk(status) }),
        relayUrl: "wss://relay",
      });
    const reg = new BunRegistry();
    await reg.upsert({ deviceId: "B", platform: "android", token: "t" });
    await expect(router(500, reg).notifyMissed("B", { from: "A", senderName: "Alice", count: 1 })).rejects.toThrow(/500/);
    expect(await reg.get("B")).toBeDefined();
    await router(404, reg).notifyMissed("B", { from: "A", senderName: "Alice", count: 1 });
    expect(await reg.get("B")).toBeUndefined();
  });

  test("unregistered device gets via none", async () => {
    const r = new PushRouter({ registry: new BunRegistry(), relayUrl: "wss://relay" });
    expect((await r.wake("Z", msg)).via).toBe("none");
  });
});

describe("Registry", () => {
  test("persists to file and reloads", async () => {
    const file = `${import.meta.dir}/../.data/test-registry-${Date.now()}.json`;
    const a = new BunRegistry(file);
    await a.upsert({ deviceId: "B", platform: "android", token: "t1" });
    const b = new BunRegistry(file);
    expect((await b.get("B"))?.token).toBe("t1");
    await Bun.file(file).delete();
  });
});

describe("parseServiceAccount", () => {
  test("accepts a service-account key", () => {
    const sa = parseServiceAccount(
      JSON.stringify({ type: "service_account", project_id: "p", client_email: "x@p.iam.gserviceaccount.com", private_key: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n" }),
    );
    expect(sa.project_id).toBe("p");
  });

  test("rejects google-services.json with a message that says which file is needed", () => {
    const gs = JSON.stringify({ project_info: { project_id: "p" }, client: [], configuration_version: "1" });
    expect(() => parseServiceAccount(gs)).toThrow(/google-services\.json.*service-account key/);
  });

  test("rejects a JSON without a PEM private key", () => {
    expect(() => parseServiceAccount(JSON.stringify({ type: "service_account", project_id: "p", client_email: "x", private_key: "nope" }))).toThrow(/private_key/);
  });
});

