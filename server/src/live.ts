// Live talk (spec §5.3, §5.4, §6.3): latches, live stretches, and their transcript-only history.
//
// - LiveState: who is latched to whom (one latch per person), and which pairs have an open stretch. A stretch
//   opens on the first latch in a pair and closes graceMs after the last latch in it is released.
// - LiveLog: SQLite rows for stretches and their utterances. An utterance's audio is a temp WAV that is deleted
//   once it's transcribed; only the text is kept.
import type { Database } from "bun:sqlite";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pcm16ToWav } from "./audio";
import { MSG_ID_RE } from "./protocol";

type Timer = unknown;

export type StretchStatus = "open" | "pending" | "done";
export type UtteranceStatus = "pending" | "done" | "failed" | "none";

export type Utterance = {
  id: string;
  speaker: string;
  startedAt: number;
  endedAt: number;
  text: string | null;
  status: UtteranceStatus;
};

export type Stretch = {
  id: string;
  a: string;
  b: string;
  startedAt: number;
  endedAt: number | null;
  summary: string | null;
  status: StretchStatus;
  utterances: Utterance[];
};

const pairKey = (x: string, y: string) => (x < y ? `${x}|${y}` : `${y}|${x}`);

export interface LiveStateOptions {
  /** A stretch stays open this long after its last latch is released (spec §5.4). Default 5000. */
  graceMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => Timer;
  clearTimer?: (h: Timer) => void;
  onLatch(by: string, withId: string, on: boolean): void;
  onOpened(a: string, b: string, startedAt: number): string; // returns the stretch id
  onClosed(stretchId: string, a: string, b: string, endedAt: number): void;
}

interface OpenStretch {
  id: string;
  a: string;
  b: string;
  lastReleaseAt: number;
  closeTimer?: Timer;
}

export class LiveState {
  private readonly latches = new Map<string, string>(); // by → with
  private readonly open = new Map<string, OpenStretch>(); // pairKey → stretch
  private readonly graceMs: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => Timer;
  private readonly clearTimer: (h: Timer) => void;

  constructor(private readonly opts: LiveStateOptions) {
    this.graceMs = opts.graceMs ?? 5_000;
    this.now = opts.now ?? Date.now;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  latchedWith(by: string): string | undefined {
    return this.latches.get(by);
  }

  /** The open stretch between two people, if any. */
  stretchBetween(x: string, y: string): string | undefined {
    return this.open.get(pairKey(x, y))?.id;
  }

  /** Whether this person has any open stretch (spec §5.5: third-party messages are held). */
  inStretch(user: string): boolean {
    for (const s of this.open.values()) if (s.a === user || s.b === user) return true;
    return false;
  }

  /** The caller has checked friendship and presence for on=true. */
  latch(by: string, withId: string, on: boolean): void {
    if (on) {
      const prev = this.latches.get(by);
      if (prev === withId) return;
      if (prev !== undefined) this.unlatch(by, prev);
      this.latches.set(by, withId);
      this.opts.onLatch(by, withId, true);
      const key = pairKey(by, withId);
      const s = this.open.get(key);
      if (s) {
        this.clearTimer(s.closeTimer);
        s.closeTimer = undefined;
      } else {
        const [a, b] = by < withId ? [by, withId] : [withId, by];
        const startedAt = this.now();
        const id = this.opts.onOpened(a, b, startedAt);
        this.open.set(key, { id, a, b, lastReleaseAt: startedAt });
      }
    } else if (this.latches.get(by) === withId) {
      this.unlatch(by, withId);
    }
  }

  /** Presence lost (spec §5.3): this person's latch and any latch on them are released. */
  release(user: string): void {
    const mine = this.latches.get(user);
    if (mine !== undefined) this.unlatch(user, mine);
    for (const [by, w] of [...this.latches]) if (w === user) this.unlatch(by, w);
  }

  /** Closes everything now (shutdown). */
  stop(): void {
    for (const s of this.open.values()) this.clearTimer(s.closeTimer);
    this.open.clear();
    this.latches.clear();
  }

  private unlatch(by: string, withId: string) {
    this.latches.delete(by);
    this.opts.onLatch(by, withId, false);
    const key = pairKey(by, withId);
    const s = this.open.get(key);
    if (!s) return;
    s.lastReleaseAt = this.now();
    if (this.latches.get(withId) === by) return; // the other side is still latched
    this.clearTimer(s.closeTimer);
    s.closeTimer = this.setTimer(() => {
      if (this.open.get(key) !== s) return;
      this.open.delete(key);
      this.opts.onClosed(s.id, s.a, s.b, s.lastReleaseAt);
    }, this.graceMs);
  }
}

type StretchRaw = { id: string; a: string; b: string; started_at: number; ended_at: number | null; summary: string | null; status: StretchStatus };
type UttRaw = { id: string; stretch_id: string; speaker: string; started_at: number; ended_at: number; text: string | null; status: UtteranceStatus };

const toUtt = (r: UttRaw): Utterance => ({ id: r.id, speaker: r.speaker, startedAt: r.started_at, endedAt: r.ended_at, text: r.text, status: r.status });

/** Stretches and utterances, shared by both relay shells. `open` returns its id synchronously — the
 * implementations may queue the insert (the Bun one writes it immediately) because LiveState.onOpened
 * needs the id on the spot. Everything else is Promise-returning (D1 shares these signatures). */
export interface LiveLog {
  open(a: string, b: string, startedAt: number): string;
  close(id: string, endedAt: number): Promise<void>;
  addUtterance(u: { id: string; stretchId: string; speaker: string; startedAt: number; endedAt: number; pcm: Uint8Array }): Promise<void>;
  utteranceParties(id: string): Promise<{ speaker: string; other: string } | undefined>;
  utterancePath(id: string): Promise<string | undefined>;
  setUtterance(id: string, status: Exclude<UtteranceStatus, "pending">, text?: string): Promise<string | undefined>;
  pendingUtterances(): Promise<string[]>;
  closeAbandoned(): Promise<string[]>;
  readyToFinish(id: string): Promise<boolean>;
  pendingStretches(): Promise<string[]>;
  finish(id: string, summary: string | null): Promise<void>;
  get(id: string): Promise<Stretch | undefined>;
  page(me: string, friend: string, before?: number, limit?: number): Promise<Stretch[]>;
}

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

  /** Pending utterances, for re-queueing on startup. Ones whose audio is gone are marked failed. */
  async pendingUtterances(): Promise<string[]> {
    const rows = this.db.query("SELECT id, audio_path FROM live_utterances WHERE status = 'pending' ORDER BY started_at").all() as { id: string; audio_path: string | null }[];
    const out: string[] = [];
    for (const r of rows) {
      if (r.audio_path && (await Bun.file(r.audio_path).exists())) out.push(r.id);
      else await this.setUtterance(r.id, "failed");
    }
    return out;
  }

  /** Stretches left open by a restart: close them at their last utterance (or start). */
  async closeAbandoned(): Promise<string[]> {
    const rows = this.db.query("SELECT id, started_at FROM live_stretches WHERE status = 'open'").all() as { id: string; started_at: number }[];
    for (const r of rows) {
      const last = this.db.query("SELECT MAX(ended_at) AS t FROM live_utterances WHERE stretch_id = ?").get(r.id) as { t: number | null };
      await this.close(r.id, last.t ?? r.started_at);
    }
    return rows.map((r) => r.id);
  }

  /** Ended, and no utterance is still pending. */
  async readyToFinish(id: string): Promise<boolean> {
    const s = this.raw(id);
    if (!s || s.status !== "pending") return false;
    const n = this.db.query("SELECT COUNT(*) AS n FROM live_utterances WHERE stretch_id = ? AND status = 'pending'").get(id) as { n: number };
    return n.n === 0;
  }

  /** Stretches still waiting for transcripts or a summary (startup). */
  async pendingStretches(): Promise<string[]> {
    return (this.db.query("SELECT id FROM live_stretches WHERE status = 'pending'").all() as { id: string }[]).map((r) => r.id);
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

/** Plain transcript for the summarizer: "Name: text" lines in time order. */
export function transcriptText(s: Stretch, nameOf: (id: string) => string): string {
  return s.utterances
    .filter((u) => u.status === "done" && u.text)
    .map((u) => `${nameOf(u.speaker)}: ${u.text}`)
    .join("\n");
}

/** Stretches at least this long get a summary (spec §5.4). */
export const SUMMARY_MIN_MS = 120_000;
