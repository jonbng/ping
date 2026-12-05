// SQLite schema for the relay. openDb owns every table; other modules only query them.
import { Database } from "bun:sqlite";
import { DEFAULT_HAIR, DEFAULT_HAIR_COLOR, defaultSound, soundJson } from "./avatar";

export function openDb(path: string): Database {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT NOT NULL,
      eyes TEXT NOT NULL,
      shape TEXT NOT NULL,
      hair TEXT NOT NULL DEFAULT '${DEFAULT_HAIR}',
      hair_color TEXT NOT NULL DEFAULT '${DEFAULT_HAIR_COLOR}',
      sound TEXT,
      code TEXT UNIQUE NOT NULL,
      code_key TEXT UNIQUE NOT NULL,
      token_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS users_token_hash ON users(token_hash);
    CREATE TABLE IF NOT EXISTS friendships (
      a TEXT NOT NULL,
      b TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (a, b)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      from_id TEXT NOT NULL,
      to_id TEXT NOT NULL,
      codec TEXT,
      started_at INTEGER,
      ended_at INTEGER,
      duration_ms INTEGER,
      truncated INTEGER,
      audio_path TEXT,
      levels BLOB,
      transcript TEXT,
      transcript_status TEXT,
      heard_at INTEGER,
      missed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS messages_pair_time ON messages(from_id, to_id, started_at);
    CREATE TABLE IF NOT EXISTS live_stretches (
      id TEXT PRIMARY KEY,
      a TEXT NOT NULL,
      b TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      summary TEXT,
      status TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS live_stretches_pair_time ON live_stretches(a, b, started_at);
    CREATE TABLE IF NOT EXISTS live_utterances (
      id TEXT PRIMARY KEY,
      stretch_id TEXT NOT NULL,
      speaker TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER NOT NULL,
      audio_path TEXT,
      text TEXT,
      status TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS live_utterances_stretch ON live_utterances(stretch_id, started_at);
    CREATE TABLE IF NOT EXISTS voice_translation_settings (
      user_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, language TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS translations (
      message_id TEXT NOT NULL,
      language TEXT NOT NULL,
      status TEXT NOT NULL,
      project_id TEXT,
      language_id TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (message_id, language)
    );
  `);
  fillMissingSounds(db);
  addPhotoColumn(db);
  addHairColumns(db);
  return db;
}

/** Sound IDs: everyone who has no sound yet gets the default derived from their blob. */
function fillMissingSounds(db: Database): void {
  const rows = db.query("SELECT id, color, eyes, shape FROM users WHERE sound IS NULL").all() as {
    id: string; color: string; eyes: string; shape: string;
  }[];
  if (rows.length === 0) return;
  const set = db.query("UPDATE users SET sound = ? WHERE id = ? AND sound IS NULL");
  db.transaction(() => {
    for (const r of rows) set.run(soundJson(defaultSound(r.color, r.eyes, r.shape)), r.id);
  })();
}

/** Photos (photos design §4): a JPEG on disk per message, added to databases made before photos. */
function addPhotoColumn(db: Database): void {
  const cols = db.query("PRAGMA table_info(messages)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "photo_path")) db.exec("ALTER TABLE messages ADD COLUMN photo_path TEXT");
}

/**
 * Haircuts: the two avatar columns added to databases made before hair. NOT NULL DEFAULT
 * backfills every existing row in the same step — old users keep the bald look.
 */
function addHairColumns(db: Database): void {
  const cols = db.query("PRAGMA table_info(users)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "hair")) {
    db.exec(`ALTER TABLE users ADD COLUMN hair TEXT NOT NULL DEFAULT '${DEFAULT_HAIR}'`);
    db.exec(`ALTER TABLE users ADD COLUMN hair_color TEXT NOT NULL DEFAULT '${DEFAULT_HAIR_COLOR}'`);
  }
}
