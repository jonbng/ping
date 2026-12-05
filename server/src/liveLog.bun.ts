// The Bun/VPS live log: SQLite rows for stretches and utterances, temp WAV files for utterance
// audio (deleted once transcribed), behind the shared Promise-returning LiveLog interface. The
// Workers shell's twin is D1LiveLog (D1 rows + R2 temp objects).
import type { Database } from "bun:sqlite";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { MSG_ID_RE } from "./protocol";
import { pcm16ToWav } from "./audio";
import { isAbandonedStretch, type CloseAbandonedOpts, type LiveLog, type PairScope, type Stretch, type StretchStatus, type UtteranceStatus } from "./live";

type StretchRaw = { id: string; a: string; b: string; started_at: number; ended_at: number | null; summary: string | null; status: StretchStatus };
type UttRaw = { id: string; stretch_id: string; speaker: string; started_at: number; ended_at: number; text: string | null; status: UtteranceStatus };

const toUtt = (r: UttRaw): Stretch["utterances"][number] => ({ id: r.id, speaker: r.speaker, startedAt: r.started_at, endedAt: r.ended_at, text: r.text, status: r.status });

export class BunLiveLog implements LiveLog {
  private readonly dir: string;

  constructor(private readonly db: Database, audioDir: string) {
    this.dir = resolve(audioDir, "live");
  }

  open(a: string, b: string, startedAt: number): string {
    const id = crypto.randomUUID();
    this.db.query("INSERT INTO live_stretches (id, a, b, started_at, status) VALUES (?, ?, ?, ?, 'open')").run(id, a, b, startedAt);
    return id;
  }

  async flushed(): Promise<void> {}

  async close(id: string, endedAt: number): Promise<void> {
    this.db.query("UPDATE live_stretches SET ended_at = ?, status = 'pending' WHERE id = ? AND status = 'open'").run(endedAt, id);
  }

  /** Writes the utterance's audio to a temp WAV and records it as pending. */
  async addUtterance(u: { id: string; stretchId: string; speaker: string; startedAt: number; endedAt: number; pcm: Uint8Array }): Promise<void> {
    if (!MSG_ID_RE.test(u.id)) throw new Error("invalid utterance id");
    mkdirSync(this.dir, { recursive: true });
    const path = join(this.dir, `${u.id}.wav`);
    await Bun.write(path, pcm16ToWav(u.pcm));
    this.db
      .query("INSERT OR IGNORE INTO live_utterances (id, stretch_id, speaker, started_at, ended_at, audio_path, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')")
      .run(u.id, u.stretchId, u.speaker, u.startedAt, u.endedAt, path);
  }

  /** Who said it and who they were talking to. */
  async utteranceParties(id: string): Promise<{ speaker: string; other: string } | undefined> {
    const r = this.db
      .query("SELECT u.speaker, s.a, s.b FROM live_utterances u JOIN live_stretches s ON s.id = u.stretch_id WHERE u.id = ?")
      .get(id) as { speaker: string; a: string; b: string } | null;
    return r ? { speaker: r.speaker, other: r.speaker === r.a ? r.b : r.a } : undefined;
  }

  async utterancePath(id: string): Promise<string | undefined> {
    const r = this.db.query("SELECT audio_path FROM live_utterances WHERE id = ?").get(id) as { audio_path: string | null } | null;
    return r?.audio_path ?? undefined;
  }

  /** Saves the text and deletes the audio (spec §6.3: only transcripts are kept). Returns the stretch id. */
  async setUtterance(id: string, status: Exclude<UtteranceStatus, "pending">, text?: string): Promise<string | undefined> {
    const path = await this.utterancePath(id);
    if (path) rmSync(path, { force: true });
    this.db.query("UPDATE live_utterances SET status = ?, text = ?, audio_path = NULL WHERE id = ?").run(status, text ?? null, id);
    const r = this.db.query("SELECT stretch_id FROM live_utterances WHERE id = ?").get(id) as { stretch_id: string } | null;
    return r?.stretch_id;
  }

  /** Pending utterances, for re-queueing on startup. Ones whose audio is gone are marked failed.
   *  The failure write is guarded: a row that finished between the read and the write stays finished. */
  async pendingUtterances(scope?: PairScope): Promise<string[]> {
    const rows = (
      scope
        ? this.db
            .query(
              `SELECT u.id AS id, u.audio_path AS audio_path FROM live_utterances u
                 JOIN live_stretches s ON s.id = u.stretch_id
                 WHERE u.status = 'pending' AND ((s.a = ? AND s.b = ?) OR (s.a = ? AND s.b = ?))
                 ORDER BY u.started_at`,
            )
            .all(scope.a, scope.b, scope.b, scope.a)
        : this.db.query("SELECT id, audio_path FROM live_utterances WHERE status = 'pending' ORDER BY started_at").all()
    ) as { id: string; audio_path: string | null }[];
    const out: string[] = [];
    for (const r of rows) {
      if (r.audio_path && (await Bun.file(r.audio_path).exists())) out.push(r.id);
      else this.db.query("UPDATE live_utterances SET status = 'failed', audio_path = NULL WHERE id = ? AND status = 'pending'").run(r.id);
    }
    return out;
  }

  /** Stretches left open by a restart: close them at their last utterance (or start). */
  async closeAbandoned(opts?: CloseAbandonedOpts): Promise<string[]> {
    const rows = this.db.query("SELECT id, a, b, started_at FROM live_stretches WHERE status = 'open'").all() as {
      id: string;
      a: string;
      b: string;
      started_at: number;
    }[];
    const mine = rows.filter((r) => isAbandonedStretch(r, opts));
    for (const r of mine) {
      const last = this.db.query("SELECT MAX(ended_at) AS t FROM live_utterances WHERE stretch_id = ?").get(r.id) as { t: number | null };
      await this.close(r.id, last.t ?? r.started_at);
    }
    return mine.map((r) => r.id);
  }

  /** Ended, and no utterance is still pending. */
  async readyToFinish(id: string): Promise<boolean> {
    const s = this.raw(id);
    if (!s || s.status !== "pending") return false;
    const n = this.db.query("SELECT COUNT(*) AS n FROM live_utterances WHERE stretch_id = ? AND status = 'pending'").get(id) as { n: number };
    return n.n === 0;
  }

  /** Stretches still waiting for transcripts or a summary (startup). */
  async pendingStretches(scope?: PairScope): Promise<string[]> {
    const rows = (
      scope
        ? this.db
            .query("SELECT id FROM live_stretches WHERE status = 'pending' AND ((a = ? AND b = ?) OR (a = ? AND b = ?))")
            .all(scope.a, scope.b, scope.b, scope.a)
        : this.db.query("SELECT id FROM live_stretches WHERE status = 'pending'").all()
    ) as { id: string }[];
    return rows.map((r) => r.id);
  }

  async finish(id: string, summary: string | null): Promise<void> {
    this.db.query("UPDATE live_stretches SET summary = ?, status = 'done' WHERE id = ?").run(summary, id);
  }

  async get(id: string): Promise<Stretch | undefined> {
    const s = this.raw(id);
    return s ? this.withUtterances(s) : undefined;
  }

  /** Newest first, like /messages. */
  async page(me: string, friend: string, before?: number, limit = 20): Promise<Stretch[]> {
    const n = Math.min(50, Math.max(1, Math.floor(limit)));
    const rows = this.db
      .query(
        `SELECT id, a, b, started_at, ended_at, summary, status FROM live_stretches
           WHERE ((a = ?1 AND b = ?2) OR (a = ?2 AND b = ?1)) AND (?3 IS NULL OR started_at < ?3)
           ORDER BY started_at DESC LIMIT ?4`,
      )
      .all(me, friend, before ?? null, n) as StretchRaw[];
    return rows.map((r) => this.withUtterances(r));
  }

  private raw(id: string): StretchRaw | undefined {
    return (this.db.query("SELECT id, a, b, started_at, ended_at, summary, status FROM live_stretches WHERE id = ?").get(id) as StretchRaw | null) ?? undefined;
  }

  private withUtterances(s: StretchRaw): Stretch {
    const utts = this.db
      .query("SELECT id, stretch_id, speaker, started_at, ended_at, text, status FROM live_utterances WHERE stretch_id = ? ORDER BY started_at, rowid")
      .all(s.id) as UttRaw[];
    return { id: s.id, a: s.a, b: s.b, startedAt: s.started_at, endedAt: s.ended_at, summary: s.summary, status: s.status, utterances: utts.map(toUtt) };
  }
}
