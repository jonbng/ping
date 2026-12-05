// The Workers message log: the same Promise-returning MessageLog interface the VPS relay implements
// over sqlite + disk, here over D1 rows + R2 objects (workers-relay design §7). The audio_path and
// photo_path columns carry R2 keys (audio/<id>.wav, audio/<id>.jpg) where the Bun shell carries file
// paths — same column, same semantics, different substrate.
import { bytesToBase64 } from "../../../src/base64";
import { framesToPcm, levelsEnvelope, pcm16ToWav } from "../../../src/audio";
import { MSG_ID_RE } from "../../../src/protocol";
import type { StoredMessage } from "../../../src/messageStore";
import type { PairScope } from "../../../src/live";
import type { MessageLog, MessageRow, TranscriptStatus } from "../../../src/history";
import { asBlob, blobBytes } from "./blob";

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
  levels: ArrayBuffer | null;
  photo_path: string | null;
};

const COLS =
  "id, from_id, to_id, started_at, ended_at, duration_ms, truncated, transcript, transcript_status, heard_at, levels, photo_path";

function toRow(r: Raw): MessageRow {
  const levels = blobBytes(r.levels);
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
    levels: levels ? bytesToBase64(levels) : "",
    photo: r.photo_path !== null,
  };
}

export class D1MessageLog implements MessageLog {
  private now: () => number;

  constructor(
    private readonly db: D1Database,
    private readonly audio: R2Bucket,
    opts: { now?: () => number } = {},
  ) {
    this.now = opts.now ?? Date.now;
  }

  async started(m: { msgId: string; from: string; to: string; codec: string; startedAt: number }): Promise<void> {
    if (!MSG_ID_RE.test(m.msgId)) throw new Error(`invalid msgId`);
    await this.db
      .prepare("INSERT OR IGNORE INTO messages (id, from_id, to_id, codec, started_at) VALUES (?, ?, ?, ?, ?)")
      .bind(m.msgId, m.from, m.to, m.codec, m.startedAt)
      .run();
  }

  async ended(m: StoredMessage): Promise<{ kept: boolean; durationMs: number }> {
    if (!MSG_ID_RE.test(m.msgId)) throw new Error(`invalid msgId`);
    if (m.frames.length === 0) {
      // Nothing was said, but a photo came with it: it stays, as a photo on its own.
      const r = await this.db
        .prepare(
          "UPDATE messages SET ended_at = COALESCE(ended_at, ?), duration_ms = 0, transcript_status = 'none' WHERE id = ? AND photo_path IS NOT NULL",
        )
        .bind(m.endedAt ?? this.now(), m.msgId)
        .run();
      if (r.meta.changes > 0) return { kept: true, durationMs: 0 };
      await this.db.prepare("DELETE FROM messages WHERE id = ?").bind(m.msgId).run();
      return { kept: false, durationMs: 0 };
    }
    const done = await this.db.prepare("SELECT ended_at, duration_ms FROM messages WHERE id = ?").bind(m.msgId).first<{
      ended_at: number | null;
      duration_ms: number | null;
    }>();
    if (done?.ended_at != null) return { kept: true, durationMs: done.duration_ms ?? 0 };
    await this.started(m); // no-op when started() already recorded it
    const endedAt = m.endedAt ?? this.now();
    const truncated = m.truncated ? 1 : 0;
    if (m.codec !== "pcm16/16000") {
      await this.db
        .prepare("UPDATE messages SET ended_at = ?, truncated = ?, transcript_status = 'none' WHERE id = ?")
        .bind(endedAt, truncated, m.msgId)
        .run();
      return { kept: true, durationMs: 0 };
    }
    const pcm = framesToPcm(m.frames);
    const durationMs = Math.floor(pcm.length / 32); // 16 kHz * 2 bytes = 32 bytes per ms
    const key = `audio/${m.msgId}.wav`;
    await this.audio.put(key, pcm16ToWav(pcm));
    await this.db
      .prepare(
        `UPDATE messages SET ended_at = ?, duration_ms = ?, truncated = ?, audio_path = ?, levels = ?,
           transcript_status = 'pending' WHERE id = ?`,
      )
      .bind(endedAt, durationMs, truncated, key, asBlob(levelsEnvelope(pcm)), m.msgId)
      .run();
    return { kept: true, durationMs };
  }

  async get(id: string): Promise<MessageRow | undefined> {
    const r = await this.db.prepare(`SELECT ${COLS} FROM messages WHERE id = ?`).bind(id).first<Raw>();
    return r ? toRow(r) : undefined;
  }

  async audioPath(id: string): Promise<string | undefined> {
    const r = await this.db.prepare("SELECT audio_path FROM messages WHERE id = ?").bind(id).first<{ audio_path: string | null }>();
    return r?.audio_path ?? undefined;
  }

  async photoPath(id: string): Promise<string | undefined> {
    const r = await this.db.prepare("SELECT photo_path FROM messages WHERE id = ?").bind(id).first<{ photo_path: string | null }>();
    return r?.photo_path ?? undefined;
  }

  /**
   * Stores a JPEG for message `id` from `from` to `to` (photos design §4). If that message exists (my voice
   * message to them), the photo goes with it; otherwise it becomes a finished photo on its own. Returns
   * "forbidden" if the id belongs to someone else's message, and whether a new row was made.
   */
  async attachPhoto(id: string, from: string, to: string, jpeg: Uint8Array): Promise<"forbidden" | { created: boolean; endedAt: number | null }> {
    if (!MSG_ID_RE.test(id)) throw new Error("invalid msgId");
    const have = await this.db.prepare("SELECT from_id, to_id, ended_at FROM messages WHERE id = ?").bind(id).first<{
      from_id: string;
      to_id: string;
      ended_at: number | null;
    }>();
    if (have && (have.from_id !== from || have.to_id !== to)) return "forbidden";
    const key = `audio/${id}.jpg`;
    await this.audio.put(key, jpeg);
    if (have) {
      await this.db.prepare("UPDATE messages SET photo_path = ? WHERE id = ?").bind(key, id).run();
      return { created: false, endedAt: have.ended_at };
    }
    const t = this.now();
    await this.db
      .prepare(
        `INSERT INTO messages (id, from_id, to_id, codec, started_at, ended_at, duration_ms, truncated, transcript_status, photo_path)
           VALUES (?, ?, ?, 'photo', ?, ?, 0, 0, 'none', ?)`,
      )
      .bind(id, from, to, t, t, key)
      .run();
    return { created: true, endedAt: t };
  }

  async page(me: string, friend: string, before?: number, limit = 50): Promise<MessageRow[]> {
    const n = Math.min(100, Math.max(1, Math.floor(limit)));
    const rows = await this.db
      .prepare(
        `SELECT ${COLS} FROM messages
           WHERE ((from_id = ?1 AND to_id = ?2) OR (from_id = ?2 AND to_id = ?1))
             AND (?3 IS NULL OR started_at < ?3)
           ORDER BY started_at DESC, rowid DESC LIMIT ?4`,
      )
      .bind(me, friend, before ?? null, n)
      .all<Raw>();
    return rows.results.map(toRow);
  }

  async markHeard(msgId: string, by: string): Promise<boolean> {
    const r = await this.db
      .prepare("UPDATE messages SET heard_at = ? WHERE id = ? AND to_id = ? AND heard_at IS NULL")
      .bind(this.now(), msgId, by)
      .run();
    return r.meta.changes > 0;
  }

  async markMissed(msgId: string): Promise<void> {
    await this.db.prepare("UPDATE messages SET missed_at = ? WHERE id = ?").bind(this.now(), msgId).run();
  }

  async setTranscript(id: string, status: "done" | "failed" | "none", text?: string): Promise<void> {
    await this.db
      .prepare("UPDATE messages SET transcript_status = ?, transcript = ? WHERE id = ?")
      .bind(status, text ?? null, id)
      .run();
  }

  async pendingTranscripts(scope?: PairScope): Promise<string[]> {
    const stmt = scope
      ? this.db
          .prepare(
            `SELECT id FROM messages WHERE transcript_status = 'pending'
               AND ((from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)) ORDER BY started_at`,
          )
          .bind(scope.a, scope.b, scope.b, scope.a)
      : this.db.prepare("SELECT id FROM messages WHERE transcript_status = 'pending' ORDER BY started_at");
    const rows = await stmt.all<{ id: string }>();
    return rows.results.map((r) => r.id);
  }

  async unheardFrom(receiver: string, sender: string): Promise<number> {
    const r = await this.db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE from_id = ? AND to_id = ? AND heard_at IS NULL AND ended_at IS NOT NULL")
      .bind(sender, receiver)
      .first<{ n: number }>();
    return r?.n ?? 0;
  }
}
