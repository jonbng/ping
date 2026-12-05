-- D1 schema, fresh start (decided 2026-12-05): byte-identical to the Bun shell's db.ts, plus the
-- registry (was registry.json on the VPS), and photo_path inlined (no legacy ALTERs on a fresh DB).
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  eyes TEXT NOT NULL,
  shape TEXT NOT NULL,
  hair TEXT NOT NULL DEFAULT 'bald',
  hair_color TEXT NOT NULL DEFAULT '#5c3a26',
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
  missed_at INTEGER,
  photo_path TEXT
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

CREATE TABLE IF NOT EXISTS registry (
  device_id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  token TEXT NOT NULL,
  updated_at INTEGER NOT NULL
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
