// SQLite users, tokens and friendships.
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db";
import { AlreadyFriendsError } from "../src/users";
import { BunUserStore } from "../src/users.bun";

const mia = { name: "Mia", color: "#ff6b4a", eyes: "tilted", shape: "bean" };
const theo = { name: "Theo", color: "#3ccf9e", eyes: "odd", shape: "lump" };

test("create returns a token that resolves to the user; DB keeps only a hash", async () => {
  const db = openDb(":memory:");
  const users = new BunUserStore(db);
  const { user, token } = await users.create(mia);
  expect((await users.byToken(token))?.id).toBe(user.id);
  expect(await users.byToken(token + "x")).toBeUndefined();
  const row = db.query("select token_hash from users").get() as { token_hash: string };
  expect(row.token_hash).not.toContain(token);
  expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
});

test("byCode matches loosely", async () => {
  const users = new BunUserStore(openDb(":memory:"));
  const { user } = await users.create(theo);
  expect((await users.byCode(user.code.toLowerCase().replaceAll("-", " ")))?.id).toBe(user.id);
  expect(await users.byCode("nope-nope-11")).toBeUndefined();
});

test("create retries on a code collision, then gives up", async () => {
  const codes = ["FOG-MOSS-27", "FOG-MOSS-27", "OAK-ELM-11"];
  const users = new BunUserStore(openDb(":memory:"), { genCode: () => codes.shift() ?? "FOG-MOSS-27" });
  await users.create(mia);
  expect((await users.create(theo)).user.code).toBe("OAK-ELM-11");
  await expect(users.create(mia)).rejects.toThrow();
});

test("friendship is two-way; friendsOf orders by last message, then newest friend", async () => {
  let t = 1000;
  const db = openDb(":memory:");
  const users = new BunUserStore(db, { now: () => t++ });
  const a = (await users.create(mia)).user;
  const b = (await users.create(theo)).user;
  const c = (await users.create({ ...mia, name: "Cy" })).user;
  const d = (await users.create({ ...mia, name: "Di" })).user;
  await users.addFriendship(a.id, b.id);
  await users.addFriendship(a.id, c.id);
  await users.addFriendship(a.id, d.id);
  db.query(
    "insert into messages (id, from_id, to_id, codec, started_at, ended_at, heard_at) values ('m1', ?, ?, 'pcm16', 100, 200, null)",
  ).run(b.id, a.id);
  expect(await users.areFriends(b.id, a.id)).toBe(true);
  expect(await users.areFriends(b.id, c.id)).toBe(false);
  const list = await users.friendsOf(a.id);
  expect(list.map((f) => f.id)).toEqual([b.id, d.id, c.id]);
  expect(list[0].unheard).toBe(1);
  expect(list[0].lastMessageAt).toBe(100);
  expect(list[1].lastMessageAt).toBeNull();
  expect((await users.friendsOf(b.id)).map((f) => f.id)).toEqual([a.id]);
  expect((await users.friendsOf(b.id))[0].unheard).toBe(0);
});

test("addFriendship rejects duplicates and self", async () => {
  const users = new BunUserStore(openDb(":memory:"));
  const a = (await users.create(mia)).user;
  const b = (await users.create(theo)).user;
  await users.addFriendship(a.id, b.id);
  await expect(users.addFriendship(b.id, a.id)).rejects.toThrow(AlreadyFriendsError);
  await expect(users.addFriendship(a.id, a.id)).rejects.toThrow();
});

test("update changes only the given fields", async () => {
  const users = new BunUserStore(openDb(":memory:"));
  const { user, token } = await users.create(mia);
  const next = await users.update(user.id, { color: "#4aa8ff" });
  expect(next).toMatchObject({ name: "Mia", color: "#4aa8ff", eyes: "tilted", shape: "bean", code: user.code });
  expect((await users.byToken(token))?.color).toBe("#4aa8ff");
  await expect(users.update("missing", { name: "x" })).rejects.toThrow();
  // The sound was fixed at creation from the blob; a later blob edit doesn't change it.
  expect(users.toPublic(next)).toEqual({
    id: user.id, name: "Mia", color: "#4aa8ff", eyes: "tilted", shape: "bean",
    hair: "bald", hairColor: "#5c3a26",
    sound: { v: 1, voice: "pluck", motif: "up", pitch: "mid" },
  });
});

test("friendsOf unheard ignores unfinished, heard and outgoing messages", async () => {
  const db = openDb(":memory:");
  const users = new BunUserStore(db);
  const a = (await users.create(mia)).user;
  const b = (await users.create(theo)).user;
  await users.addFriendship(a.id, b.id);
  const ins = db.query("insert into messages (id, from_id, to_id, codec, started_at, ended_at, heard_at) values (?, ?, ?, 'pcm16', 100, ?, ?)");
  ins.run("counts", b.id, a.id, 200, null);
  ins.run("live", b.id, a.id, null, null);
  ins.run("heard", b.id, a.id, 200, 300);
  ins.run("outgoing", a.id, b.id, 200, null);
  expect((await users.friendsOf(a.id))[0].unheard).toBe(1);
  expect((await users.friendsOf(b.id))[0].unheard).toBe(1); // only "outgoing" (a → b)
});

// Sound IDs (spec 2026-12-05-sound-ids-design.md §6).
const bell = { v: 1 as const, voice: "bell", motif: "triple", pitch: "high" };

test("createWithoutSoundGetsDefault", async () => {
  const users = new BunUserStore(openDb(":memory:"));
  const { user, token } = await users.create(theo);
  const expected = { v: 1 as const, voice: "whistle", motif: "downup", pitch: "mid" };
  expect(user.sound).toEqual(expected);
  expect((await users.byToken(token))?.sound).toEqual(expected);
});

test("create keeps a given sound, stored as canonical JSON", async () => {
  const db = openDb(":memory:");
  const users = new BunUserStore(db);
  const { user } = await users.create({ ...mia, sound: bell });
  expect((await users.byId(user.id))?.sound).toEqual(bell);
  expect((db.query("select sound from users").get() as { sound: string }).sound).toBe(
    '{"v":1,"voice":"bell","motif":"triple","pitch":"high"}',
  );
});

test("updateSoundOnly", async () => {
  const users = new BunUserStore(openDb(":memory:"));
  const { user } = await users.create(mia);
  const next = await users.update(user.id, { sound: bell });
  expect(next).toMatchObject({ ...mia, sound: bell });
  expect(await users.byId(user.id)).toMatchObject({ ...mia, sound: bell });
});

test("friendsOf and toPublic carry the sound", async () => {
  const users = new BunUserStore(openDb(":memory:"));
  const a = (await users.create(mia)).user;
  const b = (await users.create({ ...theo, sound: bell })).user;
  await users.addFriendship(a.id, b.id);
  expect((await users.friendsOf(a.id))[0].sound).toEqual(bell);
  expect(users.toPublic(b).sound).toEqual(bell);
});

test("a NULL or unusable stored sound reads as the blob's default", async () => {
  const db = openDb(":memory:");
  const users = new BunUserStore(db);
  const a = (await users.create(mia)).user;
  const b = (await users.create(theo)).user;
  await users.addFriendship(a.id, b.id);
  db.query("update users set sound = ? where id = ?").run('{"v":9}', b.id);
  db.query("update users set sound = NULL where id = ?").run(a.id);
  expect((await users.byId(a.id))?.sound).toEqual({ v: 1, voice: "pluck", motif: "up", pitch: "mid" });
  expect((await users.friendsOf(a.id))[0].sound).toEqual({ v: 1, voice: "whistle", motif: "downup", pitch: "mid" });
});

test("openDb fills missing sounds from the blob and leaves set ones alone", async () => {
  const path = join(tmpdir(), `ping-sound-migrate-${crypto.randomUUID()}.sqlite`);
  const users = new BunUserStore(openDb(path));
  const a = (await users.create(mia)).user;
  const b = (await users.create({ ...theo, sound: bell })).user;
  openDb(path).query("update users set sound = NULL where id = ?").run(a.id);
  const db = openDb(path); // a restart runs the migration
  const raw = (id: string) => (db.query("select sound from users where id = ?").get(id) as { sound: string | null }).sound;
  expect(raw(a.id)).toBe('{"v":1,"voice":"pluck","motif":"up","pitch":"mid"}');
  expect(raw(b.id)).toBe('{"v":1,"voice":"bell","motif":"triple","pitch":"high"}');
  for (const f of ["", "-wal", "-shm"]) try { require("fs").unlinkSync(path + f); } catch {}
});

// Haircuts: the cut and its color are stored like the other avatar fields.

test("create defaults hair to the pre-haircut look; a given hair is kept", async () => {
  const users = new BunUserStore(openDb(":memory:"));
  const bare = (await users.create(mia)).user;
  expect(bare.hair).toBe("bald");
  expect(bare.hairColor).toBe("#5c3a26");
  const styled = (await users.create({ ...theo, hair: "mohawk", hairColor: "#8f6bff" })).user;
  expect(styled.hair).toBe("mohawk");
  expect(styled.hairColor).toBe("#8f6bff");
});

test("update changes only the given hair field; friendsOf and toPublic carry them", async () => {
  const users = new BunUserStore(openDb(":memory:"));
  const a = (await users.create(mia)).user;
  const b = (await users.create(theo)).user;
  await users.addFriendship(a.id, b.id);
  const next = await users.update(a.id, { hair: "spiky" });
  expect(next.hair).toBe("spiky");
  expect(next.hairColor).toBe("#5c3a26"); // untouched
  expect((await users.byId(a.id))?.hairColor).toBe("#5c3a26");
  expect((await users.friendsOf(b.id))[0].hair).toBe("spiky");
  expect((await users.friendsOf(b.id))[0].hairColor).toBe("#5c3a26");
  expect(users.toPublic(next).hair).toBe("spiky");
});

test("openDb adds the hair columns to a database made before hair", () => {
  const path = join(tmpdir(), `ping-hair-migrate-${crypto.randomUUID()}.sqlite`);
  const old = new Database(path);
  old.exec(`CREATE TABLE users (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL, eyes TEXT NOT NULL, shape TEXT NOT NULL,
    sound TEXT, code TEXT UNIQUE NOT NULL, code_key TEXT UNIQUE NOT NULL, token_hash TEXT NOT NULL, created_at INTEGER NOT NULL
  )`);
  old
    .query(
      "INSERT INTO users (id, name, color, eyes, shape, sound, code, code_key, token_hash, created_at) VALUES ('u1', 'Mia', '#ff6b4a', 'dots', 'round', NULL, 'FOG-MOSS-11', 'fogmoss11', 'x', 1)",
    )
    .run();
  old.close();
  const db = openDb(path); // a restart runs the migration
  const row = db.query("select hair, hair_color from users where id = 'u1'").get() as { hair: string; hair_color: string };
  expect(row.hair).toBe("bald");
  expect(row.hair_color).toBe("#5c3a26");
  for (const f of ["", "-wal", "-shm"]) try { require("fs").unlinkSync(path + f); } catch {}
});
