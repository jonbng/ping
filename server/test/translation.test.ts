import { expect, test } from "bun:test";
import { openDb } from "../src/db";
import { Translations } from "../src/translation";
import { createApi } from "../src/api";
import { EventHub } from "../src/events";
import { BunUserStore } from "../src/users.bun";
import type { MessageLog } from "../src/history";

test("concurrent requests and a restarted worker reuse the saved project", async () => {
  const db = openDb(":memory:");
  let creates = 0;
  const provider = {
    create: async () => { creates++; await Promise.resolve(); return { projectId: "p", languageIds: ["l"] }; },
    status: async () => ({ status: "completed", audioUrl: "https://storage.googleapis.com/audio.flac" }),
  };
  const jobs = new Translations(db, provider);
  await Promise.all([jobs.start("m", "da", new Blob(["audio"])), jobs.start("m", "da", new Blob(["audio"]))]);
  const restarted = new Translations(db, provider);
  await restarted.start("m", "da", new Blob(["audio"]));
  expect(creates).toBe(1);
  expect(await restarted.status("m", "da")).toEqual({ status: "ready", audioUrl: "https://storage.googleapis.com/audio.flac" });
  db.close();
});

test("a creation failure is not automatically billed again", async () => {
  const db = openDb(":memory:");
  let creates = 0;
  const jobs = new Translations(db, {
    create: async () => { creates++; throw new Error("timeout"); },
    status: async () => ({ status: "failed", audioUrl: undefined }),
  });
  await jobs.start("m", "da", new Blob(["audio"]));
  await jobs.start("m", "da", new Blob(["audio"]));
  expect(creates).toBe(1);
  expect(await jobs.status("m", "da")).toEqual({ status: "failed", audioUrl: undefined });
  db.close();
});

test("translation routes require recipient authentication and explicit opt-in", async () => {
  const db = openDb(":memory:");
  const users = new BunUserStore(db);
  const profile = { name: "Ada", color: "#ff6b4a", eyes: "dots", shape: "round" };
  const recipient = (await users.create(profile)).user;
  const sender = (await users.create(profile)).user;
  let creates = 0;
  const jobs = new Translations(db, { create: async () => { creates++; return { projectId: "p", languageIds: ["l"] }; }, status: async () => ({ status: "queued", audioUrl: undefined }) });
  const messages = { get: () => ({ to: recipient.id, from: sender.id, endedAt: 1 }) } as unknown as MessageLog;
  const api = createApi({ users, hub: new EventHub(), messages, translations: jobs, serveAsset: async () => null });
  const url = new URL("http://relay/messages/m/translation?language=da");
  const request = () => new Request(url, { method: "POST", body: JSON.stringify({ enabled: false }) });
  expect((await api(request(), url, undefined))?.status).toBe(401);
  expect((await api(request(), url, sender))?.status).toBe(404);
  expect((await api(request(), url, recipient))?.status).toBe(400);
  expect(creates).toBe(0);
  db.close();
});

test("updated portable API starts dubbing and returns ready audio to the recipient", async () => {
  const db = openDb(":memory:");
  const users = new BunUserStore(db);
  const me = (await users.create({ name: "Ada", color: "#ff6b4a", eyes: "dots", shape: "round" })).user;
  const messages = { get: async () => ({ to: me.id, from: "friend", endedAt: 2, durationMs: 1000 }) } as unknown as MessageLog;
  let starts = 0;
  const api = createApi({
    users, messages, hub: new EventHub(), serveAsset: async () => null,
    loadAudio: async () => new Blob(["audio"]),
    translations: {
      start: async (id, language, audio) => { expect([id, language, audio.size]).toEqual(["m", "da", 5]); starts++; return { status: "pending" }; },
      status: async () => ({ status: "ready", audioUrl: "https://storage.googleapis.com/audio.flac" }),
    },
  });
  const url = new URL("https://relay/messages/m/translation?language=da");
  const post = await api(new Request(url, { method: "POST", body: JSON.stringify({ enabled: true }) }), url, me);
  expect(await post!.json()).toEqual({ status: "pending" });
  const get = await api(new Request(url), url, me);
  expect(await get!.json()).toEqual({ status: "ready", audioUrl: "https://storage.googleapis.com/audio.flac" });
  expect(get!.headers.get("cache-control")).toBe("private, no-store");
  const invalid = new URL("https://relay/messages/m/translation?language=invalid");
  expect((await api(new Request(invalid, { method: "POST", body: JSON.stringify({ enabled: true }) }), invalid, me))!.status).toBe(400);
  expect(starts).toBe(1);
  db.close();
});
