// The Bun/VPS user store: the same synchronous SQLite the relay always used, behind the shared
// Promise-returning UserStore interface. The Workers shell's twin is D1UserStore.
import { bytesToBase64Url } from "./base64";
import { codeKey, generateCode } from "./codes";
import { DEFAULT_HAIR, DEFAULT_HAIR_COLOR, checkSound, defaultSound, soundJson, type Profile, type Sound } from "./avatar";
import { sha256Hex } from "./hash";
import type { Database } from "bun:sqlite";
import { AlreadyFriendsError, type FriendSummary, type PublicUser, type User, type UserStore } from "./users";

type UserRow = {
  id: string; name: string; color: string; eyes: string; shape: string;
  hair: string; hair_color: string; sound: string | null; code: string; created_at: number;
};

const COLUMNS = "id, name, color, eyes, shape, hair, hair_color, sound, code, created_at";
const CODE_ATTEMPTS = 8;

/** Tokens are stored as hashes only. WebCrypto (not Bun.CryptoHasher) so D1's store shares this. */
async function hashToken(token: string): Promise<string> {
  return sha256Hex(token);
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
    id: r.id, name: r.name, color: r.color, eyes: r.eyes, shape: r.shape,
    hair: r.hair, hairColor: r.hair_color, sound: readSound(r), code: r.code, createdAt: r.created_at,
  };
}

export class BunUserStore implements UserStore {
  private now: () => number;
  private genCode: () => string;

  constructor(private db: Database, opts: { now?: () => number; genCode?: () => string } = {}) {
    this.now = opts.now ?? Date.now;
    this.genCode = opts.genCode ?? (() => generateCode());
  }

  async create(p: Profile): Promise<{ user: User; token: string }> {
    const id = crypto.randomUUID();
    const token = newToken();
    const createdAt = this.now();
    const sound = p.sound ?? defaultSound(p.color, p.eyes, p.shape);
    const hair = p.hair ?? DEFAULT_HAIR;
    const hairColor = p.hairColor ?? DEFAULT_HAIR_COLOR;
    for (let i = 0; i < CODE_ATTEMPTS; i++) {
      const code = this.genCode();
      try {
        this.db
          .query(
            "INSERT INTO users (id, name, color, eyes, shape, hair, hair_color, sound, code, code_key, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(id, p.name, p.color, p.eyes, p.shape, hair, hairColor, soundJson(sound), code, codeKey(code), await hashToken(token), createdAt);
      } catch (e) {
        if (String(e).includes("UNIQUE") && String(e).includes("code")) continue;
        throw e;
      }
      return { user: { id, name: p.name, color: p.color, eyes: p.eyes, shape: p.shape, hair, hairColor, sound, code, createdAt }, token };
    }
    throw new Error("could not generate a unique friend code");
  }

  async byToken(token: string): Promise<User | undefined> {
    const r = this.db.query(`SELECT ${COLUMNS} FROM users WHERE token_hash = ?`).get(await hashToken(token)) as UserRow | null;
    return r ? toUser(r) : undefined;
  }

  async byId(id: string): Promise<User | undefined> {
    const r = this.db.query(`SELECT ${COLUMNS} FROM users WHERE id = ?`).get(id) as UserRow | null;
    return r ? toUser(r) : undefined;
  }

  async byCode(input: string): Promise<User | undefined> {
    const key = codeKey(input);
    if (!key) return undefined;
    const r = this.db.query(`SELECT ${COLUMNS} FROM users WHERE code_key = ?`).get(key) as UserRow | null;
    return r ? toUser(r) : undefined;
  }

  async update(id: string, patch: Partial<Profile>): Promise<User> {
    const cur = await this.byId(id);
    if (!cur) throw new Error(`unknown user ${id}`);
    const next = {
      name: patch.name ?? cur.name,
      color: patch.color ?? cur.color,
      eyes: patch.eyes ?? cur.eyes,
      shape: patch.shape ?? cur.shape,
      hair: patch.hair ?? cur.hair,
      hairColor: patch.hairColor ?? cur.hairColor,
      sound: patch.sound ?? cur.sound,
    };
    this.db
      .query("UPDATE users SET name = ?, color = ?, eyes = ?, shape = ?, hair = ?, hair_color = ?, sound = ? WHERE id = ?")
      .run(next.name, next.color, next.eyes, next.shape, next.hair, next.hairColor, soundJson(next.sound), id);
    return { ...cur, ...next };
  }

  async addFriendship(a: string, b: string): Promise<void> {
    if (a === b) throw new Error("cannot befriend yourself");
    if (await this.areFriends(a, b)) throw new AlreadyFriendsError();
    const at = this.now();
    const ins = this.db.query("INSERT INTO friendships (a, b, created_at) VALUES (?, ?, ?)");
    this.db.transaction(() => {
      ins.run(a, b, at);
      ins.run(b, a, at);
    })();
  }

  async areFriends(a: string, b: string): Promise<boolean> {
    return !!this.db.query("SELECT 1 FROM friendships WHERE a = ? AND b = ?").get(a, b);
  }

  async friendsOf(id: string): Promise<FriendSummary[]> {
    const rows = this.db
      .query(
        `SELECT u.id, u.name, u.color, u.eyes, u.shape, u.hair, u.hair_color, u.sound,
           (SELECT MAX(m.started_at) FROM messages m
              WHERE (m.from_id = u.id AND m.to_id = f.a) OR (m.from_id = f.a AND m.to_id = u.id)) AS last_at,
           (SELECT COUNT(*) FROM messages m
              WHERE m.from_id = u.id AND m.to_id = f.a AND m.heard_at IS NULL AND m.ended_at IS NOT NULL) AS unheard
         FROM friendships f JOIN users u ON u.id = f.b
         WHERE f.a = ?
         ORDER BY last_at IS NULL, last_at DESC, f.created_at DESC, f.rowid DESC`,
      )
      .all(id) as {
        id: string; name: string; color: string; eyes: string; shape: string;
        hair: string; hair_color: string; sound: string | null; last_at: number | null; unheard: number;
      }[];
    return rows.map((r) => ({
      id: r.id, name: r.name, color: r.color, eyes: r.eyes, shape: r.shape,
      hair: r.hair, hairColor: r.hair_color, sound: readSound(r), lastMessageAt: r.last_at, unheard: r.unheard,
    }));
  }

  toPublic(u: User): PublicUser {
    return {
      id: u.id, name: u.name, color: u.color, eyes: u.eyes, shape: u.shape,
      hair: u.hair, hairColor: u.hairColor, sound: u.sound,
    };
  }
}
