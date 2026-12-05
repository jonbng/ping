// Live talk (spec §5.3, §5.4, §6.3): latches, live stretches, and their transcript-only history.
//
// - LiveState: who is latched to whom (one latch per person), and which pairs have an open stretch. A stretch
//   opens on the first latch in a pair and closes graceMs after the last latch in it is released. Pure,
//   injectable timers — identical in both shells.
// - LiveLog: the interface both shells share. The Bun relay's sqlite + temp WAV files implementation is
//   BunLiveLog in liveLog.bun.ts; the Workers relay's is D1LiveLog (D1 rows + R2 temp objects). This file
//   is runtime-neutral.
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
  /** Epoch ms the grace close is due. Absent while someone in the pair is still latched. */
  closeAt?: number;
  closeTimer?: Timer;
}

/** What survives a Durable Object eviction. Restored with hydrate; no events fire. */
export interface LiveStretchSnap {
  id: string;
  a: string;
  b: string;
  lastReleaseAt: number;
  closeAt?: number;
}

export interface LiveSnapshot {
  latches: [string, string][];
  open: LiveStretchSnap[];
}

/** `closeAbandoned` scope. The Bun process passes nothing and closes every open stretch. */
export interface CloseAbandonedOpts {
  /** Still live here: leave these open. */
  keep?: ReadonlySet<string>;
  /** When both are set, only this pair is closed. */
  a?: string;
  b?: string;
}

/** One pair, either order. Startup recovery on a PairDO passes this so it cannot touch another pair. */
export interface PairScope {
  a: string;
  b: string;
}

/** No scope means every pair (the Bun process, which runs this once at boot). */
export function inPair(a: string, b: string, scope?: PairScope): boolean {
  if (!scope) return true;
  return (a === scope.a && b === scope.b) || (a === scope.b && b === scope.a);
}

/** True when a startup sweep should close this stretch. */
export function isAbandonedStretch(row: { id: string; a: string; b: string }, opts?: CloseAbandonedOpts): boolean {
  if (opts?.keep?.has(row.id)) return false;
  if (opts?.a !== undefined && opts?.b !== undefined) return inPair(row.a, row.b, { a: opts.a, b: opts.b });
  return true;
}

const pairKey = (x: string, y: string) => (x < y ? `${x}|${y}` : `${y}|${x}`);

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

  /** Latches and open stretches, including a grace deadline. */
  snapshot(): LiveSnapshot {
    return {
      latches: [...this.latches],
      open: [...this.open.values()].map((s) => ({
        id: s.id,
        a: s.a,
        b: s.b,
        lastReleaseAt: s.lastReleaseAt,
        ...(s.closeAt !== undefined ? { closeAt: s.closeAt } : {}),
      })),
    };
  }

  /** Rebuild after eviction. Does not emit. Arm grace with sweepGrace. */
  hydrate(snap: LiveSnapshot): void {
    for (const s of this.open.values()) this.clearTimer(s.closeTimer);
    this.latches.clear();
    this.open.clear();
    for (const [by, w] of snap.latches ?? []) if (by && w) this.latches.set(by, w);
    for (const s of snap.open ?? []) {
      if (!s?.id || !s.a || !s.b) continue;
      this.open.set(pairKey(s.a, s.b), {
        id: s.id,
        a: s.a,
        b: s.b,
        lastReleaseAt: s.lastReleaseAt,
        ...(typeof s.closeAt === "number" ? { closeAt: s.closeAt } : {}),
      });
    }
  }

  /**
   * Close stretches whose grace has elapsed. Re-arm the rest so a warm instance still
   * closes on time. Returns the next deadline, for a single DO alarm.
   */
  sweepGrace(now = this.now()): number | undefined {
    let next: number | undefined;
    for (const [key, s] of [...this.open]) {
      if (s.closeAt === undefined) continue;
      if (s.closeAt <= now) {
        this.finishClose(key, s);
        continue;
      }
      if (!s.closeTimer) s.closeTimer = this.setTimer(() => this.finishClose(key, s), s.closeAt - now);
      if (next === undefined || s.closeAt < next) next = s.closeAt;
    }
    return next;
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
        s.closeAt = undefined;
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
    this.clearTimer(s.closeTimer);
    s.closeTimer = undefined;
    if (this.latches.get(withId) === by) {
      s.closeAt = undefined; // the other side is still latched
      return;
    }
    s.closeAt = this.now() + this.graceMs;
    s.closeTimer = this.setTimer(() => this.finishClose(key, s), this.graceMs);
  }

  private finishClose(key: string, s: OpenStretch): void {
    if (this.open.get(key) !== s) return;
    this.clearTimer(s.closeTimer);
    s.closeTimer = undefined;
    s.closeAt = undefined;
    this.open.delete(key);
    this.opts.onClosed(s.id, s.a, s.b, s.lastReleaseAt);
  }
}

/** Stretches and utterances, shared by both shells. `open` returns its id synchronously — the
 * implementations may queue the insert (the Bun one writes it immediately) because LiveState.onOpened
 * needs the id on the spot. Everything else is Promise-returning (D1 shares these signatures). */
export interface LiveLog {
  open(a: string, b: string, startedAt: number): string;
  /** Resolves once queued writes (the Workers INSERT behind open) have landed. */
  flushed(): Promise<void>;
  close(id: string, endedAt: number): Promise<void>;
  addUtterance(u: { id: string; stretchId: string; speaker: string; startedAt: number; endedAt: number; pcm: Uint8Array }): Promise<void>;
  utteranceParties(id: string): Promise<{ speaker: string; other: string } | undefined>;
  /** The Bun shell: a file path. The Workers shell: an R2 key. */
  utterancePath(id: string): Promise<string | undefined>;
  setUtterance(id: string, status: Exclude<UtteranceStatus, "pending">, text?: string): Promise<string | undefined>;
  pendingUtterances(scope?: PairScope): Promise<string[]>;
  closeAbandoned(opts?: CloseAbandonedOpts): Promise<string[]>;
  readyToFinish(id: string): Promise<boolean>;
  pendingStretches(scope?: PairScope): Promise<string[]>;
  finish(id: string, summary: string | null): Promise<void>;
  get(id: string): Promise<Stretch | undefined>;
  page(me: string, friend: string, before?: number, limit?: number): Promise<Stretch[]>;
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
