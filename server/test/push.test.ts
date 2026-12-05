import { beforeAll, describe, expect, test } from "bun:test";
import { exportPKCS8, generateKeyPair } from "jose";
import { FcmSender } from "../src/push/fcm";
import { PushRouter } from "../src/push/router";
import { Registry } from "../src/registry";
import type { StoredMessage } from "../src/messageStore";
import type { ServerControl } from "../src/protocol";

let privateKey: string;
beforeAll(async () => {
  const { privateKey: k } = await generateKeyPair("RS256", { extractable: true });
  privateKey = await exportPKCS8(k);
});

const payload = { msgId: "m1", from: "A", senderName: "Alice", relayUrl: "wss://relay", serverSentAt: 123 };

function fakeFetch() {
  const calls: { url: string; body: string }[] = [];
  const fn = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body ?? "") });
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
    const reg = new Registry();
    reg.upsert({ deviceId: "B", platform: "android", token: "t" });
    const sent: ServerControl[] = [];
    const r = new PushRouter({ registry: reg, relayUrl: "wss://relay" });
    r.attachControl("B", { send: (m) => sent.push(m) });
    const res = await r.wake("B", msg);
    expect(res.via).toBe("control");
    expect(sent[0]).toMatchObject({ type: "incoming", msgId: "m1", from: "A", senderName: "Alice" });
  });

  test("falls back to FCM when no control channel; detach works", async () => {
    const reg = new Registry();
    reg.upsert({ deviceId: "B", platform: "android", token: "t" });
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
    const reg = new Registry();
    reg.upsert({ deviceId: "B", platform: "android", token: "stale" });
    const fn = (async (url: string | URL) =>
      String(url).includes("oauth2")
        ? Response.json({ access_token: "tok", expires_in: 3600 })
        : Response.json({ error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }, { status: 404 })) as unknown as typeof fetch;
    const fcm = new FcmSender({ serviceAccount: { client_email: "x@y", private_key: privateKey, project_id: "p" }, fetch: fn });
    const r = new PushRouter({ registry: reg, fcm, relayUrl: "wss://relay" });
    expect((await r.wake("B", msg)).via).toBe("fcm");
    expect(reg.get("B")).toBeUndefined();
  });

  test("unregistered device gets via none", async () => {
    const r = new PushRouter({ registry: new Registry(), relayUrl: "wss://relay" });
    expect((await r.wake("Z", msg)).via).toBe("none");
  });
});

describe("Registry", () => {
  test("persists to file and reloads", async () => {
    const file = `${import.meta.dir}/../.data/test-registry-${Date.now()}.json`;
    const a = new Registry(file);
    a.upsert({ deviceId: "B", platform: "android", token: "t1" });
    const b = new Registry(file);
    expect(b.get("B")?.token).toBe("t1");
    await Bun.file(file).delete();
  });
});
