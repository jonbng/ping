// SQLite users, tokens and friendships.
import { expect, test } from "bun:test";
import { openDb } from "../src/db";
import { AlreadyFriendsError, UserStore } from "../src/users";

const mia = { name: "Mia", color: "#ff6b4a", eyes: "tilted", shape: "bean" };
const theo = { name: "Theo", color: "#3ccf9e", eyes: "odd", shape: "lump" };

test("create returns a token that resolves to the user; DB keeps only a hash", () => {
  const db = openDb(":memory:");
  const users = new UserStore(db);
  const { user, token } = users.create(mia);
  expect(users.byToken(token)?.id).toBe(user.id);
  expect(users.byToken(token + "x")).toBeUndefined();
  const row = db.query("select token_hash from users").get() as { token_hash: string };
  expect(row.token_hash).not.toContain(token);
  expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
});

test("byCode matches loosely", () => {
  const users = new UserStore(openDb(":memory:"));
  const { user } = users.create(theo);
  expect(users.byCode(user.code.toLowerCase().replaceAll("-", " "))?.id).toBe(user.id);
  expect(users.byCode("nope-nope-11")).toBeUndefined();
});

test("create retries on a code collision, then gives up", () => {
  const codes = ["FOG-MOSS-27", "FOG-MOSS-27", "OAK-ELM-11"];
  const users = new UserStore(openDb(":memory:"), { genCode: () => codes.shift() ?? "FOG-MOSS-27" });
  users.create(mia);
  expect(users.create(theo).user.code).toBe("OAK-ELM-11");
  expect(() => users.create(mia)).toThrow();
});

test("friendship is two-way; friendsOf orders by last message, then newest friend", () => {
  let t = 1000;
  const db = openDb(":memory:");
  const users = new UserStore(db, { now: () => t++ });
  const a = users.create(mia).user;
  const b = users.create(theo).user;
  const c = users.create({ ...mia, name: "Cy" }).user;
  const d = users.create({ ...mia, name: "Di" }).user;
  users.addFriendship(a.id, b.id);
  users.addFriendship(a.id, c.id);
  users.addFriendship(a.id, d.id);
  db.query(
    "insert into messages (id, from_id, to_id, codec, started_at, ended_at, heard_at) values ('m1', ?, ?, 'pcm16', 100, 200, null)",
  ).run(b.id, a.id);
  expect(users.areFriends(b.id, a.id)).toBe(true);
  expect(users.areFriends(b.id, c.id)).toBe(false);
  const list = users.friendsOf(a.id);
  expect(list.map((f) => f.id)).toEqual([b.id, d.id, c.id]);
  expect(list[0].unheard).toBe(1);
  expect(list[0].lastMessageAt).toBe(100);
  expect(list[1].lastMessageAt).toBeNull();
  expect(users.friendsOf(b.id).map((f) => f.id)).toEqual([a.id]);
  expect(users.friendsOf(b.id)[0].unheard).toBe(0);
});

test("addFriendship rejects duplicates and self", () => {
  const users = new UserStore(openDb(":memory:"));
  const a = users.create(mia).user;
  const b = users.create(theo).user;
  users.addFriendship(a.id, b.id);
  expect(() => users.addFriendship(b.id, a.id)).toThrow(AlreadyFriendsError);
  expect(() => users.addFriendship(a.id, a.id)).toThrow();
});

test("update changes only the given fields", () => {
  const users = new UserStore(openDb(":memory:"));
  const { user, token } = users.create(mia);
  const next = users.update(user.id, { color: "#4aa8ff" });
  expect(next).toMatchObject({ name: "Mia", color: "#4aa8ff", eyes: "tilted", shape: "bean", code: user.code });
  expect(users.byToken(token)?.color).toBe("#4aa8ff");
  expect(() => users.update("missing", { name: "x" })).toThrow();
  // The sound was fixed at creation from the blob; a later blob edit doesn't change it.
  expect(users.toPublic(next)).toEqual({
    id: user.id, name: "Mia", color: "#4aa8ff", eyes: "tilted", shape: "bean",
    sound: { v: 1, voice: "pluck", motif: "up", pitch: "mid" },
  });
});

test("friendsOf unheard ignores unfinished, heard and outgoing messages", () => {
  const db = openDb(":memory:");
  const users = new UserStore(db);
  const a = users.create(mia).user;
  const b = users.create(theo).user;
  users.addFriendship(a.id, b.id);
  const ins = db.query("insert into messages (id, from_id, to_id, codec, started_at, ended_at, heard_at) values (?, ?, ?, 'pcm16', 100, ?, ?)");
  ins.run("counts", b.id, a.id, 200, null);
  ins.run("live", b.id, a.id, null, null);
  ins.run("heard", b.id, a.id, 200, 300);
  ins.run("outgoing", a.id, b.id, 200, null);
  expect(users.friendsOf(a.id)[0].unheard).toBe(1);
  expect(users.friendsOf(b.id)[0].unheard).toBe(1); // only "outgoing" (a → b)
});

// Sound IDs (spec 2026-12-05-sound-ids-design.md §6).
const bell = { v: 1 as const, voice: "bell", motif: "triple", pitch: "high" };

test("createWithoutSoundGetsDefault", () => {
  const users = new UserStore(openDb(":memory:"));
  const { user, token } = users.create(theo);
  const expected = { v: 1 as const, voice: "whistle", motif: "downup", pitch: "mid" };
  expect(user.sound).toEqual(expected);
  expect(users.byToken(token)?.sound).toEqual(expected);
});

test("create keeps a given sound, stored as canonical JSON", () => {
  const db = openDb(":memory:");
  const users = new UserStore(db);
  const { user } = users.create({ ...mia, sound: bell });
  expect(users.byId(user.id)?.sound).toEqual(bell);
  expect((db.query("select sound from users").get() as { sound: string }).sound).toBe(
    '{"v":1,"voice":"bell","motif":"triple","pitch":"high"}',
  );
});

test("updateSoundOnly", () => {
  const users = new UserStore(openDb(":memory:"));
  const { user } = users.create(mia);
  const next = users.update(user.id, { sound: bell });
  expect(next).toMatchObject({ ...mia, sound: bell });
  expect(users.byId(user.id)).toMatchObject({ ...mia, sound: bell });
});

test("friendsOf and toPublic carry the sound", () => {
  const users = new UserStore(openDb(":memory:"));
  const a = users.create(mia).user;
  const b = users.create({ ...theo, sound: bell }).user;
  users.addFriendship(a.id, b.id);
  expect(users.friendsOf(a.id)[0].sound).toEqual(bell);
  expect(users.toPublic(b).sound).toEqual(bell);
});

test("a NULL or unusable stored sound reads as the blob's default", () => {
  const db = openDb(":memory:");
  const users = new UserStore(db);
  const a = users.create(mia).user;
  const b = users.create(theo).user;
  users.addFriendship(a.id, b.id);
  db.query("update users set sound = ? where id = ?").run('{"v":9}', b.id);
  db.query("update users set sound = NULL where id = ?").run(a.id);
  expect(users.byId(a.id)?.sound).toEqual({ v: 1, voice: "pluck", motif: "up", pitch: "mid" });
  expect(users.friendsOf(a.id)[0].sound).toEqual({ v: 1, voice: "whistle", motif: "downup", pitch: "mid" });
});

test("openDb fills missing sounds from the blob and leaves set ones alone", () => {
  const path = `${process.env.TMPDIR ?? "/tmp"}/talkie-sound-migrate-${crypto.randomUUID()}.sqlite`;
  const users = new UserStore(openDb(path));
  const a = users.create(mia).user;
  const b = users.create({ ...theo, sound: bell }).user;
  openDb(path).query("update users set sound = NULL where id = ?").run(a.id);
  const db = openDb(path); // a restart runs the migration
  const raw = (id: string) => (db.query("select sound from users where id = ?").get(id) as { sound: string | null }).sound;
  expect(raw(a.id)).toBe('{"v":1,"voice":"pluck","motif":"up","pitch":"mid"}');
  expect(raw(b.id)).toBe('{"v":1,"voice":"bell","motif":"triple","pitch":"high"}');
  for (const f of ["", "-wal", "-shm"]) try { require("fs").unlinkSync(path + f); } catch {}
});
