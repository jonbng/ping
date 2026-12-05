// Task 4 gate: the D1/R2 stores against real miniflare bindings — the same behaviors the Bun store
// unit tests pin (users.test / history.test / live.test), on the substrate the Workers shell runs.
// Storage is isolated per test FILE; within the file, reset() gives each test the fresh database the
// Bun tests get from :memory: (it drops D1 tables and R2 objects, so the migrations re-apply after).
import { applyD1Migrations, env, reset } from "cloudflare:test";
import { beforeEach, expect, test } from "vitest";
import { AlreadyFriendsError } from "../../src/users";
import type { StoredMessage } from "../../src/messageStore";
import { encodeFrame } from "../../src/protocol";
import { D1LiveLog } from "../src/stores/d1Live";
import { D1MessageLog } from "../src/stores/d1Messages";
import { D1Registry } from "../src/stores/d1Registry";
import { D1UserStore } from "../src/stores/d1Users";

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.MIGRATIONS);
});

const profile = (name: string) => ({ name, color: "#ff6b4a", eyes: "dots", shape: "round" });
const frames = (n: number) =>
  Array.from({ length: n }, (_, seq) => encodeFrame({ seq, captureOffsetMs: seq * 20, payload: new Uint8Array(640).fill(1) }));
const msg = (over: Partial<StoredMessage> & { msgId: string }): StoredMessage => ({
  from: "a", to: "b", senderName: "A", codec: "pcm16/16000", startedAt: 1000, endedAt: 2000, frames: frames(50), ...over,
});
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);

test("registry: upsert, get, remove", async () => {
  const reg = new D1Registry(env.DB);
  await reg.upsert({ deviceId: "B", platform: "android", token: "t1" });
  expect((await reg.get("B"))?.token).toBe("t1");
  await reg.upsert({ deviceId: "B", platform: "ios", token: "t2" });
  expect((await reg.get("B"))).toMatchObject({ platform: "ios", token: "t2" });
  await reg.remove("B");
  expect(await reg.get("B")).toBeUndefined();
});

test("users: create → token; the DB keeps only a hash; loose code match", async () => {
  const users = new D1UserStore(env.DB);
  const { user, token } = await users.create(profile("Mia"));
  expect((await users.byToken(token))?.id).toBe(user.id);
  expect(await users.byToken(token + "x")).toBeUndefined();
  const row = await env.DB.prepare("select token_hash from users").first<{ token_hash: string }>();
  expect(row!.token_hash).not.toContain(token);
  expect(row!.token_hash).toMatch(/^[0-9a-f]{64}$/);
  expect((await users.byCode(user.code.toLowerCase().replaceAll("-", " ")))?.id).toBe(user.id);
  expect(await users.byCode("nope-nope-11")).toBeUndefined();
});

test("users: hair defaults to the pre-haircut look, and update changes only what is given", async () => {
  const users = new D1UserStore(env.DB);
  const bare = (await users.create(profile("Mia"))).user;
  expect(bare.hair).toBe("bald");
  expect(bare.hairColor).toBe("#5c3a26");
  const styled = (await users.create({ ...profile("Theo"), hair: "mohawk", hairColor: "#8f6bff" })).user;
  expect(styled.hair).toBe("mohawk");
  const next = await users.update(bare.id, { hair: "spiky" });
  expect(next.hair).toBe("spiky");
  expect(next.hairColor).toBe("#5c3a26"); // untouched
  expect(users.toPublic(next)).toMatchObject({ hair: "spiky", hairColor: "#5c3a26" });
});

test("users: friendship is two-way; duplicate and self rejected; friendsOf orders and counts unheard", async () => {
  const users = new D1UserStore(env.DB);
  const a = (await users.create(profile("A"))).user;
  const b = (await users.create(profile("B"))).user;
  const c = (await users.create(profile("C"))).user;
  await users.addFriendship(a.id, b.id);
  await users.addFriendship(a.id, c.id);
  await expect(users.addFriendship(b.id, a.id)).rejects.toThrow(AlreadyFriendsError);
  await expect(users.addFriendship(a.id, a.id)).rejects.toThrow();
  expect(await users.areFriends(b.id, a.id)).toBe(true);
  expect(await users.areFriends(b.id, c.id)).toBe(false);
  await env.DB
    .prepare("insert into messages (id, from_id, to_id, codec, started_at, ended_at, heard_at) values ('m-b', ?, ?, 'pcm16', 100, 200, null)")
    .bind(b.id, a.id)
    .run();
  const list = await users.friendsOf(a.id);
  expect(list.map((f) => f.id)).toEqual([b.id, c.id]); // last message first, then newest friend
  expect(list[0].unheard).toBe(1);
  expect(list[0].lastMessageAt).toBe(100);
  expect(list[1].lastMessageAt).toBeNull();
});

test("messages: started → ended writes the R2 wav + a pending transcript; heard only by the receiver", async () => {
  const log = new D1MessageLog(env.DB, env.AUDIO);
  await log.started({ msgId: "m1", from: "a", to: "b", codec: "pcm16/16000", startedAt: 1000 });
  expect(await log.ended(msg({ msgId: "m1" }))).toEqual({ kept: true, durationMs: 1000 });

  expect(await log.audioPath("m1")).toBe("audio/m1.wav");
  const obj = await env.AUDIO.get("audio/m1.wav");
  expect(obj).not.toBeNull();
  const wav = new Uint8Array(await obj!.arrayBuffer());
  expect(wav.length).toBe(44 + 32000);
  expect(new TextDecoder().decode(wav.slice(0, 4))).toBe("RIFF");

  const row = (await log.get("m1"))!;
  expect(row).toMatchObject({ id: "m1", from: "a", to: "b", durationMs: 1000, transcriptStatus: "pending", heard: false });
  expect(atob(row.levels).length).toBe(20); // one byte per 50 ms window
  expect(await log.pendingTranscripts()).toEqual(["m1"]);
  expect(await log.pendingTranscripts({ a: "a", b: "b" })).toEqual(["m1"]);
  expect(await log.pendingTranscripts({ a: "c", b: "d" })).toEqual([]);

  expect(await log.markHeard("m1", "a")).toBe(false); // sender can't
  expect(await log.markHeard("m1", "b")).toBe(true);
  expect(await log.markHeard("m1", "b")).toBe(false); // already heard
  expect((await log.get("m1"))!.heard).toBe(true);
});

test("messages: zero frames discard the row; a photo rescues it; ended is idempotent", async () => {
  const log = new D1MessageLog(env.DB, env.AUDIO);
  await log.started({ msgId: "d1", from: "a", to: "b", codec: "pcm16/16000", startedAt: 1000 });
  expect(await log.ended(msg({ msgId: "d1", frames: [] }))).toEqual({ kept: false, durationMs: 0 });
  expect(await log.get("d1")).toBeUndefined();

  await log.started({ msgId: "d2", from: "a", to: "b", codec: "pcm16/16000", startedAt: 1000 });
  await log.attachPhoto("d2", "a", "b", JPEG);
  expect(await log.ended(msg({ msgId: "d2", frames: [] }))).toEqual({ kept: true, durationMs: 0 });
  expect(await log.get("d2")).toMatchObject({ photo: true, durationMs: 0, transcriptStatus: "none" });

  await log.started({ msgId: "d3", from: "a", to: "b", codec: "pcm16/16000", startedAt: 1000 });
  await log.ended(msg({ msgId: "d3" }));
  await log.setTranscript("d3", "done", "hi");
  const second = await log.ended(msg({ msgId: "d3" }));
  expect(second).toEqual({ kept: true, durationMs: 1000 });
  expect((await log.get("d3"))!.transcriptStatus).toBe("done");
});

test("messages: page newest first; unheardFrom one direction; markMissed; opus keeps no audio", async () => {
  const log = new D1MessageLog(env.DB, env.AUDIO, { now: () => 7777 });
  for (const [id, from, to] of [
    ["p1", "a", "b"],
    ["p2", "a", "b"],
    ["p3", "b", "a"],
  ] as const) {
    await log.started({ msgId: id, from, to, codec: "pcm16/16000", startedAt: 1000 + Number(id.slice(1)) * 10 });
    await log.ended(msg({ msgId: id, from, to }));
  }
  await log.markHeard("p2", "b");
  expect((await log.page("a", "b")).map((r) => r.id)).toEqual(["p3", "p2", "p1"]);
  expect((await log.page("b", "a", 1020)).map((r) => r.id)).toEqual(["p1"]);
  expect((await log.page("a", "b", undefined, 1)).map((r) => r.id)).toEqual(["p3"]);
  expect(await log.unheardFrom("b", "a")).toBe(1); // p1 only; p2 heard, p3 is a→b reversed
  await log.markMissed("p1");
  expect(await env.DB.prepare("select missed_at from messages where id = 'p1'").first<{ missed_at: number }>()).toMatchObject({ missed_at: 7777 });

  await log.started({ msgId: "o1", from: "a", to: "b", codec: "opus/48000", startedAt: 1000 });
  expect(await log.ended(msg({ msgId: "o1", codec: "opus/48000" }))).toEqual({ kept: true, durationMs: 0 });
  expect(await log.audioPath("o1")).toBeUndefined();
  expect((await log.get("o1"))!.transcriptStatus).toBe("none");
});

test("messages: attachPhoto — with my message, forbidden for another's id, and on its own", async () => {
  const log = new D1MessageLog(env.DB, env.AUDIO);
  await log.started({ msgId: "f1", from: "a", to: "b", codec: "pcm16/16000", startedAt: 1000 });
  expect(await log.attachPhoto("f1", "a", "b", JPEG)).toMatchObject({ created: false });
  expect(await log.attachPhoto("f1", "b", "a", JPEG)).toBe("forbidden");
  expect(await log.attachPhoto("f1", "a", "c", JPEG)).toBe("forbidden");
  const own = await log.attachPhoto("f2", "a", "b", JPEG);
  expect(own).toMatchObject({ created: true });
  expect(await log.get("f2")).toMatchObject({ from: "a", to: "b", photo: true, durationMs: 0, heard: false });
  expect((await log.get("f2"))!.endedAt).not.toBeNull();
  const got = await env.AUDIO.get("audio/f2.jpg");
  expect(new Uint8Array(await got!.arrayBuffer())).toEqual(JPEG);
  expect(await log.unheardFrom("b", "a")).toBe(1);
});

test("live: open returns its id before the insert lands; reads ride the same chain", async () => {
  const log = new D1LiveLog(env.DB, env.AUDIO);
  const id = log.open("A", "B", 100);
  expect(typeof id).toBe("string");
  // get() queues behind the insert: the row is there, without any sleeps.
  expect(await log.get(id)).toMatchObject({ id, a: "A", b: "B", status: "open", endedAt: null });
  await log.close(id, 500);
  expect((await log.get(id))!.status).toBe("pending");
  // No utterances pending: vacuously ready, same as the Bun store.
  expect(await log.readyToFinish(id)).toBe(true);
  await log.finish(id, "the gist");
  expect((await log.get(id))!.summary).toBe("the gist");
});

test("live: utterances keep temp R2 audio until transcribed, then it's deleted", async () => {
  const log = new D1LiveLog(env.DB, env.AUDIO);
  const id = log.open("A", "B", 100);
  await log.addUtterance({ id: "u1", stretchId: id, speaker: "A", startedAt: 200, endedAt: 300, pcm: new Uint8Array(3200) });
  await log.addUtterance({ id: "u2", stretchId: id, speaker: "B", startedAt: 150, endedAt: 400, pcm: new Uint8Array(3200) });
  expect(await log.utteranceParties("u2")).toEqual({ speaker: "B", other: "A" });
  expect(await log.utterancePath("u1")).toBe("audio/live/u1.wav");
  expect(await env.AUDIO.head("audio/live/u1.wav")).not.toBeNull();
  await log.close(id, 500);
  expect(await log.readyToFinish(id)).toBe(false);
  expect(await log.setUtterance("u1", "done", "hi")).toBe(id);
  expect(await env.AUDIO.head("audio/live/u1.wav")).toBeNull(); // only transcripts are kept
  await log.setUtterance("u2", "failed");
  const s = (await log.get(id))!;
  expect(s.utterances.map((u) => [u.id, u.status])).toEqual([
    ["u2", "failed"],
    ["u1", "done"],
  ]); // by start time
  expect(await log.readyToFinish(id)).toBe(true);
  expect((await log.page("B", "A")).map((x) => x.id)).toEqual([id]);
});

test("live: startup recovery — abandoned stretches close at their last utterance; audio-less pendings fail", async () => {
  const log = new D1LiveLog(env.DB, env.AUDIO);
  const id = log.open("A", "B", 100);
  await log.addUtterance({ id: "v1", stretchId: id, speaker: "A", startedAt: 200, endedAt: 900, pcm: new Uint8Array(3200) });
  await env.AUDIO.delete("audio/live/v1.wav"); // the temp object vanished
  expect((await log.get(id))!.status).toBe("open"); // never closed: abandoned
  const other = log.open("C", "D", 50);
  expect(await log.closeAbandoned({ a: "C", b: "D" })).toEqual([other]);
  expect((await log.get(id))!.status).toBe("open");
  expect(await log.closeAbandoned({ keep: new Set([id]), a: "A", b: "B" })).toEqual([]);
  expect(await log.closeAbandoned({ a: "A", b: "B" })).toEqual([id]);
  expect((await log.get(id))!.endedAt).toBe(900); // closed at its last utterance
  expect(await log.pendingUtterances()).toEqual([]); // v1's audio is gone → failed
  expect((await log.get(id))!.utterances[0]!.status).toBe("failed");
  expect(await log.readyToFinish(id)).toBe(true);

  // Scoped recovery must not fail another pair's pending audio, or requeue its stretch.
  const cd = log.open("C", "D", 50);
  await log.addUtterance({ id: "v9", stretchId: cd, speaker: "C", startedAt: 200, endedAt: 300, pcm: new Uint8Array(3200) });
  await env.AUDIO.delete("audio/live/v9.wav");
  expect(await log.pendingUtterances({ a: "A", b: "B" })).toEqual([]);
  expect((await log.get(cd))!.utterances[0]!.status).toBe("pending");
  expect(await log.pendingUtterances({ a: "C", b: "D" })).toEqual([]);
  expect((await log.get(cd))!.utterances[0]!.status).toBe("failed");
  await log.finish(other, null); // the earlier C|D stretch is closed; only cd should remain pending
  await log.close(cd, 400);
  expect(await log.pendingStretches({ a: "A", b: "B" })).toEqual([id]);
  expect(await log.pendingStretches({ a: "C", b: "D" })).toEqual([cd]);
});
