// Users, bearer tokens and friendships, backed by SQLite (synchronous).
import type { Database } from "bun:sqlite";
import { bytesToBase64Url } from "./base64";
import { codeKey, generateCode } from "./codes";
import { checkSound, defaultSound, soundJson, type Profile, type Sound } from "./avatar";

export type User = Required<Profile> & { id: string; code: string; createdAt: number };
export type PublicUser = Required<Profile> & { id: string };
export type FriendSummary = PublicUser & { lastMessageAt: number | null; unheard: number };

export class AlreadyFriendsError extends Error {
  constructor() {
    super("already friends");
    this.name = "AlreadyFriendsError";
  }
}

type UserRow = {
  id: string; name: string; color: string; eyes: string; shape: string; sound: string | null; code: string; created_at: number;
};

const COLUMNS = "id, name, color, eyes, shape, sound, code, created_at";
const CODE_ATTEMPTS = 8;

function hashToken(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

function newToken(): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/** A stored sound; NULL or anything unusable reads as the blob's default. */
function readSound(r: { color: string; eyes: string; shape: string; sound: string | null }): Sound {
  const s = r.sound === null ? undefined : checkSound(r.sound);
  return s?.ok ? s.value : defaultSound(r.color, r.eyes, r.shape);
}

function toUser(r: UserRow): User {
  return {
    id: r.id, name: r.name, color: r.color, eyes: r.eyes, shape: r.shape, sound: readSound(r), code: r.code, createdAt: r.created_at,
  };
}

export class UserStore {
  private now: () => number;
  private genCode: () => string;

  constructor(private db: Database, opts: { now?: () => number; genCode?: () => string } = {}) {
    this.now = opts.now ?? Date.now;
    this.genCode = opts.genCode ?? (() => generateCode());
  }

  create(p: Profile): { user: User; token: string } {
    const id = crypto.randomUUID();
    const token = newToken();
    const createdAt = this.now();
    const sound = p.sound ?? defaultSound(p.color, p.eyes, p.shape);
    for (let i = 0; i < CODE_ATTEMPTS; i++) {
      const code = this.genCode();
      try {
        this.db
          .query(
            "INSERT INTO users (id, name, color, eyes, shape, sound, code, code_key, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(id, p.name, p.color, p.eyes, p.shape, soundJson(sound), code, codeKey(code), hashToken(token), createdAt);
      } catch (e) {
        if (String(e).includes("UNIQUE") && String(e).includes("code")) continue;
        throw e;
      }
      return { user: { id, name: p.name, color: p.color, eyes: p.eyes, shape: p.shape, sound, code, createdAt }, token };
    }
    throw new Error("could not generate a unique friend code");
  }

  byToken(token: string): User | undefined {
    const r = this.db.query(`SELECT ${COLUMNS} FROM users WHERE token_hash = ?`).get(hashToken(token)) as UserRow | null;
    return r ? toUser(r) : undefined;
  }

  byId(id: string): User | undefined {
    const r = this.db.query(`SELECT ${COLUMNS} FROM users WHERE id = ?`).get(id) as UserRow | null;
    return r ? toUser(r) : undefined;
  }

  byCode(input: string): User | undefined {
    const key = codeKey(input);
    if (!key) return undefined;
    const r = this.db.query(`SELECT ${COLUMNS} FROM users WHERE code_key = ?`).get(key) as UserRow | null;
    return r ? toUser(r) : undefined;
  }

  update(id: string, patch: Partial<Profile>): User {
    const cur = this.byId(id);
    if (!cur) throw new Error(`unknown user ${id}`);
    const next = {
      name: patch.name ?? cur.name,
      color: patch.color ?? cur.color,
      eyes: patch.eyes ?? cur.eyes,
      shape: patch.shape ?? cur.shape,
      sound: patch.sound ?? cur.sound,
    };
    this.db
      .query("UPDATE users SET name = ?, color = ?, eyes = ?, shape = ?, sound = ? WHERE id = ?")
      .run(next.name, next.color, next.eyes, next.shape, soundJson(next.sound), id);
    return { ...cur, ...next };
  }

  addFriendship(a: string, b: string): void {
    if (a === b) throw new Error("cannot befriend yourself");
    if (this.areFriends(a, b)) throw new AlreadyFriendsError();
    const at = this.now();
    const ins = this.db.query("INSERT INTO friendships (a, b, created_at) VALUES (?, ?, ?)");
    this.db.transaction(() => {
      ins.run(a, b, at);
      ins.run(b, a, at);
    })();
  }

  areFriends(a: string, b: string): boolean {
    return !!this.db.query("SELECT 1 FROM friendships WHERE a = ? AND b = ?").get(a, b);
  }

  friendsOf(id: string): FriendSummary[] {
    const rows = this.db
      .query(
        `SELECT u.id, u.name, u.color, u.eyes, u.shape, u.sound,
           (SELECT MAX(m.started_at) FROM messages m
              WHERE (m.from_id = u.id AND m.to_id = f.a) OR (m.from_id = f.a AND m.to_id = u.id)) AS last_at,
           (SELECT COUNT(*) FROM messages m
              WHERE m.from_id = u.id AND m.to_id = f.a AND m.heard_at IS NULL AND m.ended_at IS NOT NULL) AS unheard
         FROM friendships f JOIN users u ON u.id = f.b
         WHERE f.a = ?
         ORDER BY last_at IS NULL, last_at DESC, f.created_at DESC, f.rowid DESC`,
      )
      .all(id) as {
        id: string; name: string; color: string; eyes: string; shape: string; sound: string | null; last_at: number | null; unheard: number;
      }[];
    return rows.map((r) => ({
      id: r.id, name: r.name, color: r.color, eyes: r.eyes, shape: r.shape, sound: readSound(r), lastMessageAt: r.last_at, unheard: r.unheard,
    }));
  }

  toPublic(u: User): PublicUser {
    return { id: u.id, name: u.name, color: u.color, eyes: u.eyes, shape: u.shape, sound: u.sound };
  }
}
