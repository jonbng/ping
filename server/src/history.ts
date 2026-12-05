// Persistent message log: SQLite rows plus WAV files on disk.
//
// `MessageLog` is the interface both relay shells share (Promise-returning, so D1 fits it);
// BunMessageLog is the VPS relay's implementation. Audio bytes land wherever the shell puts them:
// WAV files under audioDir here, R2 objects in the Workers relay.
import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { bytesToBase64 } from "./base64";
import { framesToPcm, levelsEnvelope, pcm16ToWav } from "./audio";
import { MSG_ID_RE } from "./protocol";
import type { StoredMessage } from "./messageStore";

export type TranscriptStatus = "pending" | "done" | "failed" | "none";

export type MessageRow = {
  id: string;
  from: string;
  to: string;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  truncated: boolean;
  transcript: string | null;
  transcriptStatus: TranscriptStatus | null;
  heard: boolean;
  levels: string; // base64
  /** A photo goes with it (photos design §4). */
  photo: boolean;
};

type Raw = {
  id: string;
  from_id: string;
  to_id: string;
  started_at: number;
  ended_at: number | null;
  duration_ms: number | null;
  truncated: number | null;
  transcript: string | null;
  transcript_status: TranscriptStatus | null;
  heard_at: number | null;
  levels: Uint8Array | null;
  photo_path: string | null;
};

const COLS =
  "id, from_id, to_id, started_at, ended_at, duration_ms, truncated, transcript, transcript_status, heard_at, levels, photo_path";

function toRow(r: Raw): MessageRow {
  return {
    id: r.id,
    from: r.from_id,
    to: r.to_id,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    durationMs: r.duration_ms,
    truncated: !!r.truncated,
    transcript: r.transcript,
    transcriptStatus: r.transcript_status,
    heard: r.heard_at !== null,
    levels: r.levels ? bytesToBase64(r.levels) : "",
    photo: r.photo_path !== null,
  };
}

export interface MessageLog {
  started(m: { msgId: string; from: string; to: string; codec: string; startedAt: number }): Promise<void>;
  ended(m: StoredMessage): Promise<{ kept: boolean; durationMs: number }>;
  get(id: string): Promise<MessageRow | undefined>;
  audioPath(id: string): Promise<string | undefined>;
  photoPath(id: string): Promise<string | undefined>;
  attachPhoto(id: string, from: string, to: string, jpeg: Uint8Array): Promise<"forbidden" | { created: boolean; endedAt: number | null }>;
  page(me: string, friend: string, before?: number, limit?: number): Promise<MessageRow[]>;
  markHeard(msgId: string, by: string): Promise<boolean>;
  markMissed(msgId: string): Promise<void>;
  setTranscript(id: string, status: "done" | "failed" | "none", text?: string): Promise<void>;
  pendingTranscripts(): Promise<string[]>;
  unheardFrom(receiver: string, sender: string): Promise<number>;
}

export class BunMessageLog implements MessageLog {
  private readonly audioDir: string;
  private readonly now: () => number;

  constructor(private readonly db: Database, audioDir: string, opts: { now?: () => number } = {}) {
    this.audioDir = resolve(audioDir);
    this.now = opts.now ?? Date.now;
  }

  async started(m: { msgId: string; from: string; to: string; codec: string; startedAt: number }): Promise<void> {
    if (!MSG_ID_RE.test(m.msgId)) throw new Error(`invalid msgId`);
    this.db
      .query("INSERT OR IGNORE INTO messages (id, from_id, to_id, codec, started_at) VALUES (?, ?, ?, ?, ?)")
      .run(m.msgId, m.from, m.to, m.codec, m.startedAt);
  }

  async ended(m: StoredMessage): Promise<{ kept: boolean; durationMs: number }> {
    if (!MSG_ID_RE.test(m.msgId)) throw new Error(`invalid msgId`);
    if (m.frames.length === 0) {
      // Nothing was said, but a photo came with it: it stays, as a photo on its own.
      const r = this.db
        .query("UPDATE messages SET ended_at = COALESCE(ended_at, ?), duration_ms = 0, transcript_status = 'none' WHERE id = ? AND photo_path IS NOT NULL")
        .run(m.endedAt ?? this.now(), m.msgId);
      if (r.changes > 0) return { kept: true, durationMs: 0 };
      this.db.query("DELETE FROM messages WHERE id = ?").run(m.msgId);
      return { kept: false, durationMs: 0 };
    }
    const done = this.db.query("SELECT ended_at, duration_ms FROM messages WHERE id = ?").get(m.msgId) as
      | { ended_at: number | null; duration_ms: number | null }
      | null;
    if (done?.ended_at != null) return { kept: true, durationMs: done.duration_ms ?? 0 };
    await this.started(m); // no-op when started() already recorded it
    const endedAt = m.endedAt ?? this.now();
    const truncated = m.truncated ? 1 : 0;
    if (m.codec !== "pcm16/16000") {
      this.db
        .query(
          "UPDATE messages SET ended_at = ?, truncated = ?, transcript_status = 'none' WHERE id = ?",
        )
        .run(endedAt, truncated, m.msgId);
      return { kept: true, durationMs: 0 };
    }
    const pcm = framesToPcm(m.frames);
    const durationMs = Math.floor(pcm.length / 32); // 16 kHz * 2 bytes = 32 bytes per ms
    mkdirSync(this.audioDir, { recursive: true });
    const path = join(this.audioDir, `${m.msgId}.wav`);
    await Bun.write(path, pcm16ToWav(pcm));
    this.db
      .query(
        `UPDATE messages SET ended_at = ?, duration_ms = ?, truncated = ?, audio_path = ?, levels = ?,
           transcript_status = 'pending' WHERE id = ?`,
      )
      .run(endedAt, durationMs, truncated, path, levelsEnvelope(pcm), m.msgId);
    return { kept: true, durationMs };
  }

  async get(id: string): Promise<MessageRow | undefined> {
    const r = this.db.query(`SELECT ${COLS} FROM messages WHERE id = ?`).get(id) as Raw | null;
    return r ? toRow(r) : undefined;
  }

  async audioPath(id: string): Promise<string | undefined> {
    const r = this.db.query("SELECT audio_path FROM messages WHERE id = ?").get(id) as { audio_path: string | null } | null;
    return r?.audio_path ?? undefined;
  }

  async photoPath(id: string): Promise<string | undefined> {
    const r = this.db.query("SELECT photo_path FROM messages WHERE id = ?").get(id) as { photo_path: string | null } | null;
    return r?.photo_path ?? undefined;
  }

  /**
   * Stores a JPEG for message `id` from `from` to `to` (photos design §4). If that message exists (my voice
   * message to them), the photo goes with it; otherwise it becomes a finished photo on its own. Returns
   * "forbidden" if the id belongs to someone else's message, and whether a new row was made.
   */
  async attachPhoto(id: string, from: string, to: string, jpeg: Uint8Array): Promise<"forbidden" | { created: boolean; endedAt: number | null }> {
    if (!MSG_ID_RE.test(id)) throw new Error("invalid msgId");
    const have = this.db.query("SELECT from_id, to_id, ended_at FROM messages WHERE id = ?").get(id) as
      | { from_id: string; to_id: string; ended_at: number | null }
      | null;
    if (have && (have.from_id !== from || have.to_id !== to)) return "forbidden";
    mkdirSync(this.audioDir, { recursive: true });
    const path = join(this.audioDir, `${id}.jpg`);
    await Bun.write(path, jpeg);
    if (have) {
      this.db.query("UPDATE messages SET photo_path = ? WHERE id = ?").run(path, id);
      return { created: false, endedAt: have.ended_at };
    }
    const t = this.now();
    this.db
      .query(
        `INSERT INTO messages (id, from_id, to_id, codec, started_at, ended_at, duration_ms, truncated, transcript_status, photo_path)
           VALUES (?, ?, ?, 'photo', ?, ?, 0, 0, 'none', ?)`,
      )
      .run(id, from, to, t, t, path);
    return { created: true, endedAt: t };
  }

  async page(me: string, friend: string, before?: number, limit = 50): Promise<MessageRow[]> {
    const n = Math.min(100, Math.max(1, Math.floor(limit)));
    const rows = this.db
      .query(
        `SELECT ${COLS} FROM messages
           WHERE ((from_id = ?1 AND to_id = ?2) OR (from_id = ?2 AND to_id = ?1))
             AND (?3 IS NULL OR started_at < ?3)
           ORDER BY started_at DESC, rowid DESC LIMIT ?4`,
      )
      .all(me, friend, before ?? null, n) as Raw[];
    return rows.map(toRow);
  }

  async markHeard(msgId: string, by: string): Promise<boolean> {
    const r = this.db
      .query("UPDATE messages SET heard_at = ? WHERE id = ? AND to_id = ? AND heard_at IS NULL")
      .run(this.now(), msgId, by);
    return r.changes > 0;
  }

  async markMissed(msgId: string): Promise<void> {
    this.db.query("UPDATE messages SET missed_at = ? WHERE id = ?").run(this.now(), msgId);
  }

  async setTranscript(id: string, status: "done" | "failed" | "none", text?: string): Promise<void> {
    this.db
      .query("UPDATE messages SET transcript_status = ?, transcript = ? WHERE id = ?")
      .run(status, text ?? null, id);
  }

  async pendingTranscripts(): Promise<string[]> {
    return (
      this.db.query("SELECT id FROM messages WHERE transcript_status = 'pending' ORDER BY started_at").all() as { id: string }[]
    ).map((r) => r.id);
  }

  async unheardFrom(receiver: string, sender: string): Promise<number> {
    const r = this.db
      .query(
        "SELECT COUNT(*) AS n FROM messages WHERE from_id = ? AND to_id = ? AND heard_at IS NULL AND ended_at IS NOT NULL",
      )
      .get(sender, receiver) as { n: number };
    return r.n;
  }
}
