// The Workers live log: the same Promise-returning LiveLog interface the VPS relay implements over
// sqlite + temp WAV files, here over D1 rows + R2 temp objects (workers-relay design §7). Utterance
// audio lives at audio/live/<id>.wav and is deleted once transcribed (live talk spec §6.3).
//
// `open` returns its id synchronously, so LiveState.onOpened can stay sync; its INSERT is queued on
// an internal chain, and every other statement goes through the same chain — a close can never land
// before its open, and a read always sees every prior write.
import { MSG_ID_RE } from "../../../src/protocol";
import { pcm16ToWav } from "../../../src/audio";
import { isAbandonedStretch, type CloseAbandonedOpts, type LiveLog, type PairScope, type Stretch, type StretchStatus, type Utterance, type UtteranceStatus } from "../../../src/live";

type StretchRaw = { id: string; a: string; b: string; started_at: number; ended_at: number | null; summary: string | null; status: StretchStatus };
type UttRaw = { id: string; stretch_id: string; speaker: string; started_at: number; ended_at: number; text: string | null; status: UtteranceStatus };

const toUtt = (r: UttRaw): Utterance => ({ id: r.id, speaker: r.speaker, startedAt: r.started_at, endedAt: r.ended_at, text: r.text, status: r.status });

export class D1LiveLog implements LiveLog {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly db: D1Database,
    private readonly audio: R2Bucket,
  ) {}

  /** Every statement rides this chain; `open`'s fire-and-forget insert is queued the same way. */
  private seq<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => {});
    return run;
  }

  open(a: string, b: string, startedAt: number): string {
    const id = crypto.randomUUID();
    void this.seq(() =>
      this.db.prepare("INSERT INTO live_stretches (id, a, b, started_at, status) VALUES (?, ?, ?, ?, 'open')").bind(id, a, b, startedAt).run(),
    );
    return id;
  }

  /** The INSERT from open() is queued; callers that must see the row wait on this. */
  flushed(): Promise<void> {
    return this.seq(async () => {});
  }

  async close(id: string, endedAt: number): Promise<void> {
    await this.seq(() =>
      this.db.prepare("UPDATE live_stretches SET ended_at = ?, status = 'pending' WHERE id = ? AND status = 'open'").bind(endedAt, id).run(),
    );
  }

  /** Writes the utterance's audio to a temp R2 object and records it as pending. */
  async addUtterance(u: { id: string; stretchId: string; speaker: string; startedAt: number; endedAt: number; pcm: Uint8Array }): Promise<void> {
    if (!MSG_ID_RE.test(u.id)) throw new Error("invalid utterance id");
    const key = `audio/live/${u.id}.wav`;
    await this.seq(async () => {
      await this.audio.put(key, pcm16ToWav(u.pcm));
      await this.db
        .prepare("INSERT OR IGNORE INTO live_utterances (id, stretch_id, speaker, started_at, ended_at, audio_path, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')")
        .bind(u.id, u.stretchId, u.speaker, u.startedAt, u.endedAt, key)
        .run();
    });
  }

  /** Who said it and who they were talking to. */
  async utteranceParties(id: string): Promise<{ speaker: string; other: string } | undefined> {
    return this.seq(async () => {
      const r = await this.db
        .prepare("SELECT u.speaker, s.a, s.b FROM live_utterances u JOIN live_stretches s ON s.id = u.stretch_id WHERE u.id = ?")
        .bind(id)
        .first<{ speaker: string; a: string; b: string }>();
      return r ? { speaker: r.speaker, other: r.speaker === r.a ? r.b : r.a } : undefined;
    });
  }

  async utterancePath(id: string): Promise<string | undefined> {
    return this.seq(async () => {
      const r = await this.db.prepare("SELECT audio_path FROM live_utterances WHERE id = ?").bind(id).first<{ audio_path: string | null }>();
      return r?.audio_path ?? undefined;
    });
  }

  /** Saves the text and deletes the audio (spec §6.3: only transcripts are kept). Returns the stretch id. */
  async setUtterance(id: string, status: Exclude<UtteranceStatus, "pending">, text?: string): Promise<string | undefined> {
    return this.seq(async () => {
      const row = await this.db.prepare("SELECT audio_path, stretch_id FROM live_utterances WHERE id = ?").bind(id).first<{
        audio_path: string | null;
        stretch_id: string;
      }>();
      if (row?.audio_path) await this.audio.delete(row.audio_path);
      await this.db.prepare("UPDATE live_utterances SET status = ?, text = ?, audio_path = NULL WHERE id = ?").bind(status, text ?? null, id).run();
      return row?.stretch_id;
    });
  }

  /** Pending utterances, for re-queueing on startup. Ones whose audio is gone are marked failed.
   *  The failure write is guarded: a row that finished between the read and the write stays finished. */
  async pendingUtterances(scope?: PairScope): Promise<string[]> {
    return this.seq(async () => {
      const stmt = scope
        ? this.db
            .prepare(
              `SELECT u.id AS id, u.audio_path AS audio_path FROM live_utterances u
                 JOIN live_stretches s ON s.id = u.stretch_id
                 WHERE u.status = 'pending' AND ((s.a = ? AND s.b = ?) OR (s.a = ? AND s.b = ?))
                 ORDER BY u.started_at`,
            )
            .bind(scope.a, scope.b, scope.b, scope.a)
        : this.db.prepare("SELECT id, audio_path FROM live_utterances WHERE status = 'pending' ORDER BY started_at");
      const rows = await stmt.all<{ id: string; audio_path: string | null }>();
      const out: string[] = [];
      for (const r of rows.results) {
        // The raw UPDATE, not setUtterance: we are already inside the chain. Guarded so a row that
        // reached done between the SELECT and this write is not flipped back to failed.
        if (r.audio_path && (await this.audio.head(r.audio_path)) !== null) out.push(r.id);
        else await this.db.prepare("UPDATE live_utterances SET status = 'failed', audio_path = NULL WHERE id = ? AND status = 'pending'").bind(r.id).run();
      }
      return out;
    });
  }

  /** Stretches left open by a restart: close them at their last utterance (or start). */
  async closeAbandoned(opts?: CloseAbandonedOpts): Promise<string[]> {
    return this.seq(async () => {
      const rows = await this.db
        .prepare("SELECT id, a, b, started_at FROM live_stretches WHERE status = 'open'")
        .all<{ id: string; a: string; b: string; started_at: number }>();
      const mine = rows.results.filter((r) => isAbandonedStretch(r, opts));
      for (const r of mine) {
        const last = await this.db.prepare("SELECT MAX(ended_at) AS t FROM live_utterances WHERE stretch_id = ?").bind(r.id).first<{ t: number | null }>();
        await this.db
          .prepare("UPDATE live_stretches SET ended_at = ?, status = 'pending' WHERE id = ? AND status = 'open'")
          .bind(last?.t ?? r.started_at, r.id)
          .run();
      }
      return mine.map((r) => r.id);
    });
  }

  /** Ended, and no utterance is still pending. */
  async readyToFinish(id: string): Promise<boolean> {
    return this.seq(async () => {
      const s = await this.raw(id);
      if (!s || s.status !== "pending") return false;
      const n = await this.db.prepare("SELECT COUNT(*) AS n FROM live_utterances WHERE stretch_id = ? AND status = 'pending'").bind(id).first<{ n: number }>();
      return (n?.n ?? 0) === 0;
    });
  }

  /** Stretches still waiting for transcripts or a summary (startup). */
  async pendingStretches(scope?: PairScope): Promise<string[]> {
    return this.seq(async () => {
      const stmt = scope
        ? this.db
            .prepare("SELECT id FROM live_stretches WHERE status = 'pending' AND ((a = ? AND b = ?) OR (a = ? AND b = ?))")
            .bind(scope.a, scope.b, scope.b, scope.a)
        : this.db.prepare("SELECT id FROM live_stretches WHERE status = 'pending'");
      const rows = await stmt.all<{ id: string }>();
      return rows.results.map((r) => r.id);
    });
  }

  async finish(id: string, summary: string | null): Promise<void> {
    await this.seq(() => this.db.prepare("UPDATE live_stretches SET summary = ?, status = 'done' WHERE id = ?").bind(summary, id).run());
  }

  async get(id: string): Promise<Stretch | undefined> {
    return this.seq(async () => {
      const s = await this.raw(id);
      return s ? this.withUtterances(s) : undefined;
    });
  }

  /** Newest first, like /messages. */
  async page(me: string, friend: string, before?: number, limit = 20): Promise<Stretch[]> {
    return this.seq(async () => {
      const n = Math.min(50, Math.max(1, Math.floor(limit)));
      const rows = await this.db
        .prepare(
          `SELECT id, a, b, started_at, ended_at, summary, status FROM live_stretches
             WHERE ((a = ?1 AND b = ?2) OR (a = ?2 AND b = ?1)) AND (?3 IS NULL OR started_at < ?3)
             ORDER BY started_at DESC LIMIT ?4`,
        )
        .bind(me, friend, before ?? null, n)
        .all<StretchRaw>();
      const out: Stretch[] = [];
      for (const r of rows.results) out.push(await this.withUtterances(r));
      return out;
    });
  }

  private raw(id: string): Promise<StretchRaw | undefined> {
    return this.db
      .prepare("SELECT id, a, b, started_at, ended_at, summary, status FROM live_stretches WHERE id = ?")
      .bind(id)
      .first<StretchRaw>()
      .then((r) => r ?? undefined);
  }

  /** Assumes the caller already holds the chain (every public method does). */
  private async withUtterances(s: StretchRaw): Promise<Stretch> {
    const utts = await this.db
      .prepare("SELECT id, stretch_id, speaker, started_at, ended_at, text, status FROM live_utterances WHERE stretch_id = ? ORDER BY started_at, rowid")
      .bind(s.id)
      .all<UttRaw>();
    return { id: s.id, a: s.a, b: s.b, startedAt: s.started_at, endedAt: s.ended_at, summary: s.summary, status: s.status, utterances: utts.results.map(toUtt) };
  }
}
