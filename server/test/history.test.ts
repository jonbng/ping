// MessageLog: SQLite rows + WAV files for stored messages.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db";
import type { MessageLog } from "../src/history";
import { BunMessageLog } from "../src/history.bun";
import type { StoredMessage } from "../src/messageStore";
import { encodeFrame } from "../src/protocol";
import { BunUserStore } from "../src/users.bun";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ping-history-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const frames = (n: number) =>
  Array.from({ length: n }, (_, seq) => encodeFrame({ seq, captureOffsetMs: seq * 20, payload: new Uint8Array(640).fill(1) }));

const msg = (over: Partial<StoredMessage> & { msgId: string }): StoredMessage => ({
  from: "a", to: "b", senderName: "A", codec: "pcm16/16000", startedAt: 1000, endedAt: 2000, frames: frames(50), ...over,
});

const begin = (log: MessageLog, m: StoredMessage) =>
  log.started({ msgId: m.msgId, from: m.from, to: m.to, codec: m.codec, startedAt: m.startedAt });

test("ended with zero frames deletes the row", async () => {
  const log = new BunMessageLog(openDb(":memory:"), dir);
  const m = msg({ msgId: "m1", frames: [] });
  await begin(log, m);
  expect(await log.get("m1")).toBeDefined();
  expect(await log.ended(m)).toEqual({ kept: false, durationMs: 0 });
  expect(await log.get("m1")).toBeUndefined();
});

test("ended writes wav + pending transcript; page returns newest first; markHeard only by receiver", async () => {
  const log = new BunMessageLog(openDb(":memory:"), dir);
  const m1 = msg({ msgId: "m1", startedAt: 1000, endedAt: 2000 });
  const m2 = msg({ msgId: "m2", from: "b", to: "a", startedAt: 3000, endedAt: 4000, truncated: true });
  await begin(log, m1);
  const res = await log.ended(m1);
  expect(res).toEqual({ kept: true, durationMs: 1000 });
  await begin(log, m2);
  await log.ended(m2);

  const path = (await log.audioPath("m1"))!;
  expect(path.startsWith(dir)).toBe(true);
  expect(path.endsWith("m1.wav")).toBe(true);
  expect(existsSync(path)).toBe(true);
  expect(await Bun.file(path).size).toBe(44 + 32000);

  const row = (await log.get("m1"))!;
  expect(row).toMatchObject({
    id: "m1", from: "a", to: "b", startedAt: 1000, endedAt: 2000, durationMs: 1000,
    truncated: false, transcript: null, transcriptStatus: "pending", heard: false,
  });
  expect(Buffer.from(row.levels, "base64").length).toBe(20);
  expect((await log.get("m2"))!.truncated).toBe(true);
  expect((await log.pendingTranscripts()).sort()).toEqual(["m1", "m2"]);
  expect((await log.pendingTranscripts({ a: "a", b: "b" })).sort()).toEqual(["m1", "m2"]);
  expect(await log.pendingTranscripts({ a: "a", b: "z" })).toEqual([]);

  expect((await log.page("a", "b")).map((r) => r.id)).toEqual(["m2", "m1"]);
  expect((await log.page("b", "a", 3000)).map((r) => r.id)).toEqual(["m1"]);
  expect((await log.page("a", "b", undefined, 1)).map((r) => r.id)).toEqual(["m2"]);
  expect(await log.page("a", "zzz")).toEqual([]);

  expect(await log.markHeard("m1", "a")).toBe(false); // sender can't
  expect(await log.markHeard("m1", "b")).toBe(true);
  expect(await log.markHeard("m1", "b")).toBe(false); // already heard
  expect((await log.get("m1"))!.heard).toBe(true);
});

test("opus messages keep no file and no transcript", async () => {
  const log = new BunMessageLog(openDb(":memory:"), dir);
  const m = msg({ msgId: "o1", codec: "opus/48000" });
  await begin(log, m);
  expect((await log.ended(m)).kept).toBe(true);
  expect(await log.audioPath("o1")).toBeUndefined();
  expect(await log.get("o1")).toMatchObject({ transcriptStatus: "none", levels: "" });
});

test("ended inserts the row if started never ran; creates audioDir", async () => {
  const log = new BunMessageLog(openDb(":memory:"), join(dir, "nested", "audio"));
  await log.ended(msg({ msgId: "x1" }));
  expect(existsSync((await log.audioPath("x1"))!)).toBe(true);
  expect((await log.get("x1"))!.durationMs).toBe(1000);
});

test("page includes in-progress rows; limit is clamped", async () => {
  const log = new BunMessageLog(openDb(":memory:"), dir);
  await log.started({ msgId: "live", from: "a", to: "b", codec: "pcm16/16000", startedAt: 5000 });
  expect(await log.get("live")).toMatchObject({ endedAt: null, durationMs: null });
  expect((await log.page("a", "b")).map((r) => r.id)).toEqual(["live"]);
  for (let i = 0; i < 120; i++) await log.started({ msgId: `n${i}`, from: "a", to: "b", codec: "pcm16/16000", startedAt: i });
  expect((await log.page("a", "b", undefined, 1000)).length).toBe(100);
  expect((await log.page("a", "b")).length).toBe(50);
  expect((await log.page("a", "b", undefined, 0)).length).toBe(1);
});

test("markMissed and setTranscript", async () => {
  const db = openDb(":memory:");
  const log = new BunMessageLog(db, dir, { now: () => 7777 });
  const m = msg({ msgId: "m1" });
  await begin(log, m);
  await log.ended(m);
  await log.setTranscript("m1", "done", "hello");
  expect(await log.get("m1")).toMatchObject({ transcript: "hello", transcriptStatus: "done" });
  expect(await log.pendingTranscripts()).toEqual([]);
  await log.markMissed("m1");
  expect((db.query("select missed_at from messages where id = 'm1'").get() as { missed_at: number }).missed_at).toBe(7777);
});

test("unheardFrom counts only finished, unheard messages in one direction", async () => {
  const log = new BunMessageLog(openDb(":memory:"), dir, { now: () => 9999 });
  for (const m of [
    msg({ msgId: "ok1" }),
    msg({ msgId: "ok2" }),
    msg({ msgId: "heard" }),
    msg({ msgId: "reverse", from: "b", to: "a" }),
  ]) {
    await begin(log, m);
    await log.ended(m);
  }
  await log.started({ msgId: "live", from: "a", to: "b", codec: "pcm16/16000", startedAt: 5000 });
  await log.markHeard("heard", "b");
  expect(await log.unheardFrom("b", "a")).toBe(2);
  expect(await log.unheardFrom("a", "b")).toBe(1);
});

test("UserStore.friendsOf unheard agrees with the same rule", async () => {
  const db = openDb(":memory:");
  const users = new BunUserStore(db);
  const p = { name: "X", color: "#fff", eyes: "odd", shape: "bean" };
  const a = (await users.create(p)).user;
  const b = (await users.create(p)).user;
  await users.addFriendship(a.id, b.id);
  const log = new BunMessageLog(db, dir);
  for (const m of [
    msg({ msgId: "ok", from: b.id, to: a.id }),
    msg({ msgId: "heard", from: b.id, to: a.id }),
    msg({ msgId: "out", from: a.id, to: b.id }),
  ]) {
    await begin(log, m);
    await log.ended(m);
  }
  await log.started({ msgId: "live", from: b.id, to: a.id, codec: "pcm16/16000", startedAt: 5000 });
  await log.markHeard("heard", a.id);
  expect((await users.friendsOf(a.id))[0].unheard).toBe(1);
  expect(await log.unheardFrom(a.id, b.id)).toBe(1);
  expect((await users.friendsOf(b.id))[0].unheard).toBe(1);
});

test("ended is idempotent: second call keeps the row and does not reset transcript status", async () => {
  const dir = mkdtempSync(`${tmpdir()}/ping-idem-`);
  const db = openDb(":memory:");
  const log = new BunMessageLog(db, dir);
  const m = {
    msgId: "i1", from: "a", to: "b", senderName: "a", codec: "pcm16/16000", startedAt: 1, endedAt: 2, truncated: false,
    frames: [encodeFrame({ seq: 0, captureOffsetMs: 0, payload: new Uint8Array(640) })],
  } as any;
  await log.started(m);
  const first = await log.ended(m);
  await log.setTranscript("i1", "done", "hi");
  const second = await log.ended(m);
  expect(second).toEqual({ kept: true, durationMs: first.durationMs });
  expect((await log.get("i1"))!.transcriptStatus).toBe("done");
});
