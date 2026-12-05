// SQLite schema for the relay. openDb owns every table; other modules only query them.
import { Database } from "bun:sqlite";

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
  `);
  return db;
}
