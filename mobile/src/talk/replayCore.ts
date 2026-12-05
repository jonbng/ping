// Replay, without the audio library (Task 20). Pure: ./replay.ts plugs in expo-audio and the store.
//
// One replay at a time: starting another stops the first. It reports the stored levels envelope
// (20 bytes/s, 0–255) at the player's position, so the blob wobbles like it did live. When a message
// from them that wasn't heard yet plays to the end, it's marked heard (once; retried after a failure).
import type { MessageRow } from "../api/client";
import { canReplay } from "../space/threadData";

/** Levels envelope rate (relay: 20 values per second). */
export const LEVELS_PER_S = 20;
/** Nothing playing this long after the tap → "couldn't play that". */
export const START_TIMEOUT_MS = 10_000;
/** After it started: give up quietly this long past the message's end if no finish arrives. */
export const END_GRACE_MS = 3_000;

export type PlayerStatus = {
  duration?: number;
  currentTime: number;
  playing: boolean;
  didJustFinish: boolean;
  error: string | null;
};

/** The slice of expo-audio's AudioPlayer replay uses. */
export type PlayerLike = {
  play(): void;
  pause(): void;
  remove(): void;
  addListener(event: "playbackStatusUpdate", fn: (s: PlayerStatus) => void): { remove(): void };
};

export function decodeLevels(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return new Uint8Array(0);
  }
}

/** Raw level 0..1 at `t` seconds: levels[floor(t·20)] / 255 (0 outside the envelope). */
export function levelAt(levels: Uint8Array, t: number): number {
  if (!(t >= 0)) return 0;
  const i = Math.floor(t * LEVELS_PER_S);
  return i < levels.length ? levels[i] / 255 : 0;
}

export type ReplayState = { msgId: string; playing: boolean } | null;

export type ReplayMessage = MessageRow & { translatedUri?: string };

export type Replayer = {
  replay(msg: MessageRow, onLevel: (v: number) => void): { stop(): void };
  stopAll(): void;
  /** The msgId replaying (or loading), if any. */
  current(): string | null;
};

export function createReplayer(o: {
  prepare?: (msg: MessageRow, cancelled: () => boolean) => Promise<ReplayMessage>;
  open: (msg: ReplayMessage) => PlayerLike;
  meId: () => string | null | undefined;
  /** The store's latest word on it (the row may have been marked since it was rendered). */
  isHeard: (msgId: string) => boolean;
  markHeard: (msgId: string) => Promise<void>;
  /** For the bubble's fill: which message, and whether sound has started. */
  onState: (s: ReplayState) => void;
  onError: (e: unknown) => void;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (h: unknown) => void;
}): Replayer {
  type Run = { msgId: string; end: (finished: boolean) => void };
  let run: Run | null = null;
  const marking = new Set<string>();

  const mark = (m: MessageRow) => {
    if (m.from === o.meId() || m.heard || o.isHeard(m.id) || marking.has(m.id)) return;
    marking.add(m.id);
    o.markHeard(m.id).then(
      () => {}, // stays in `marking`: once is enough
      (e) => {
        marking.delete(m.id);
        console.warn("markHeard failed", e);
      },
    );
  };

  function replay(m: ReplayMessage, onLevel: (v: number) => void): { stop(): void } {
    run?.end(false);
    if (!canReplay(m)) return { stop() {} };

    let levels = decodeLevels(m.levels);
    let player: PlayerLike | null = null;
    let sub: { remove(): void } | null = null;
    let timer: unknown = null;
    let started = false;
    let over = false;

    const self: Run = {
      msgId: m.id,
      end(finished) {
        if (over) return;
        over = true;
        if (timer !== null) o.clearTimer(timer);
        timer = null;
        sub?.remove();
        try {
          player?.pause();
          player?.remove();
        } catch (e) {
          console.warn("replay cleanup failed", e);
        }
        onLevel(0);
        if (run === self) {
          run = null;
          o.onState(null);
        }
        if (finished) mark(m);
      },
    };
    const fail = (e: unknown) => {
      if (over) return;
      self.end(false);
      o.onError(e);
    };

    run = self;
    o.onState({ msgId: m.id, playing: false });
    const start = () => {
      if (over) return;
      try {
        player = o.open(m);
        sub = player.addListener("playbackStatusUpdate", (s) => {
          if (over) return;
          if (s.error) return fail(new Error(s.error));
          if (s.didJustFinish) return self.end(true);
          if (s.playing && !started) {
            started = true;
            if (timer !== null) o.clearTimer(timer);
            timer = o.setTimer(() => self.end(false), (s.duration && s.duration > 0 ? s.duration * 1000 : m.durationMs ?? 0) + END_GRACE_MS);
            o.onState({ msgId: m.id, playing: true });
          }
          if (s.playing) onLevel(levelAt(levels, s.currentTime));
        });
        timer = o.setTimer(() => fail(new Error("replay never started")), START_TIMEOUT_MS);
        player.play();
      } catch (e) {
        fail(e);
      }
    };
    if (o.prepare) {
      timer = o.setTimer(() => fail(new Error("translation timed out")), 300_000);
      o.prepare(m, () => over).then((prepared) => {
        if (over) return;
        if (timer !== null) o.clearTimer(timer);
        m = prepared;
        levels = decodeLevels(m.levels);
        start();
      }, fail);
    } else start();
    return { stop: () => self.end(false) };
  }

  return {
    replay,
    stopAll: () => run?.end(false),
    current: () => run?.msgId ?? null,
  };
}
