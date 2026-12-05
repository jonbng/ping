import { expect, test } from "bun:test";
import type { MessageRow } from "../api/client";
import { displayLevel } from "./levels";
import { createReplayer, decodeLevels, levelAt, type PlayerLike, type PlayerStatus } from "./replayCore";

test("decodeLevels: base64 → bytes; junk or empty → none", () => {
  expect([...decodeLevels("AH//")]).toEqual([0, 127, 255]);
  expect(decodeLevels("").length).toBe(0);
  expect(decodeLevels("%%%").length).toBe(0);
});

test("levelAt samples levels[floor(t*20)]/255, 0 outside the envelope", () => {
  const lv = new Uint8Array([0, 51, 255, 102]);
  expect(levelAt(lv, 0)).toBe(0);
  expect(levelAt(lv, 0.05)).toBeCloseTo(0.2, 6);
  expect(levelAt(lv, 0.0999)).toBeCloseTo(0.2, 6);
  expect(levelAt(lv, 0.1)).toBe(1);
  expect(levelAt(lv, 0.19)).toBeCloseTo(0.4, 6);
  expect(levelAt(lv, 0.2)).toBe(0);
  expect(levelAt(lv, -1)).toBe(0);
  expect(levelAt(lv, Number.NaN)).toBe(0);
  // Through the live display mapping: same wobble as live.
  expect(displayLevel(levelAt(lv, 0.05))).toBeCloseTo(0.48, 6);
  expect(displayLevel(levelAt(lv, 0))).toBe(0);
});

const ME = "me";
const F = "f";
function msg(id: string, over: Partial<MessageRow> = {}): MessageRow {
  return {
    id,
    from: F,
    to: ME,
    startedAt: 0,
    endedAt: 2000,
    durationMs: 2000,
    truncated: false,
    transcript: null,
    transcriptStatus: "done",
    heard: false,
    levels: "ADP/", // 0, 51, 255
    ...over,
  };
}

class FakePlayer implements PlayerLike {
  currentTime = 0;
  played = false;
  removed = false;
  paused = false;
  listener: ((s: PlayerStatus) => void) | null = null;
  constructor(public msgId: string) {}
  play() {
    this.played = true;
  }
  pause() {
    this.paused = true;
  }
  remove() {
    this.removed = true;
  }
  addListener(_e: "playbackStatusUpdate", fn: (s: PlayerStatus) => void) {
    this.listener = fn;
    return { remove: () => (this.listener = null) };
  }
  emit(s: Partial<PlayerStatus>) {
    if (s.currentTime !== undefined) this.currentTime = s.currentTime;
    this.listener?.({ currentTime: this.currentTime, playing: true, didJustFinish: false, error: null, ...s });
  }
}

function setup(opts: { heard?: Set<string>; markFails?: boolean } = {}) {
  const players: FakePlayer[] = [];
  const marked: string[] = [];
  const states: ({ msgId: string; playing: boolean } | null)[] = [];
  const errors: string[] = [];
  const heard = opts.heard ?? new Set<string>();
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const replay = createReplayer({
    open: (m) => {
      const p = new FakePlayer(m.id);
      players.push(p);
      return p;
    },
    meId: () => ME,
    isHeard: (id) => heard.has(id),
    markHeard: async (id) => {
      marked.push(id);
      if (opts.markFails) throw new Error("offline");
      heard.add(id);
    },
    onState: (s) => states.push(s),
    onError: () => errors.push("couldn't play that"),
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => void ((h as { cleared: boolean }).cleared = true),
  });
  return { replay, players, marked, states, errors, timers };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

test("replay plays, reports levels from the envelope, fills while playing, marks their message heard once on finish", async () => {
  const s = setup();
  const levels: number[] = [];
  s.replay.replay(msg("a"), (v) => levels.push(v));
  const p = s.players[0];
  expect(p.played).toBe(true);
  expect(s.states).toEqual([{ msgId: "a", playing: false }]);
  p.emit({ currentTime: 0, playing: true });
  expect(s.states.at(-1)).toEqual({ msgId: "a", playing: true });
  p.emit({ currentTime: 0.06 });
  p.emit({ currentTime: 0.11 });
  expect(levels).toEqual([0, 0.2, 1]);
  p.emit({ currentTime: 2, playing: false, didJustFinish: true });
  await flush();
  expect(s.marked).toEqual(["a"]);
  expect(levels.at(-1)).toBe(0);
  expect(p.removed).toBe(true);
  expect(s.states.at(-1)).toBeNull();
  // A second finish event (or replaying it) doesn't mark again.
  p.emit({ didJustFinish: true });
  s.replay.replay(msg("a"), () => {});
  s.players[1].emit({ playing: true });
  s.players[1].emit({ didJustFinish: true, playing: false });
  await flush();
  expect(s.marked).toEqual(["a"]);
});

test("replay never marks my own messages or ones already heard", async () => {
  const s = setup({ heard: new Set(["b"]) });
  s.replay.replay(msg("mine", { from: ME, to: F }), () => {});
  s.players[0].emit({ playing: true });
  s.players[0].emit({ didJustFinish: true, playing: false });
  s.replay.replay(msg("b"), () => {});
  s.players[1].emit({ didJustFinish: true, playing: false });
  s.replay.replay(msg("c", { heard: true }), () => {});
  s.players[2].emit({ didJustFinish: true, playing: false });
  await flush();
  expect(s.marked).toEqual([]);
});

test("a failed markHeard can be retried on the next replay", async () => {
  const s = setup({ markFails: true });
  s.replay.replay(msg("a"), () => {});
  s.players[0].emit({ didJustFinish: true, playing: false });
  await flush();
  s.replay.replay(msg("a"), () => {});
  s.players[1].emit({ didJustFinish: true, playing: false });
  await flush();
  expect(s.marked).toEqual(["a", "a"]);
});

test("one replay at a time: starting another stops the first (no heard for the stopped one)", async () => {
  const s = setup();
  const l1: number[] = [];
  const h1 = s.replay.replay(msg("a"), (v) => l1.push(v));
  s.players[0].emit({ playing: true, currentTime: 0.06 });
  s.replay.replay(msg("b"), () => {});
  expect(s.players[0].removed).toBe(true);
  expect(s.players[0].listener).toBeNull();
  expect(l1.at(-1)).toBe(0);
  expect(s.replay.current()).toBe("b");
  // Stale handle: stopping the first again does nothing to the second.
  h1.stop();
  expect(s.players[1].removed).toBe(false);
  s.players[1].emit({ didJustFinish: true, playing: false });
  await flush();
  expect(s.marked).toEqual(["b"]);
});

test("stop(): stops without marking heard; stopAll() too", async () => {
  const s = setup();
  const h = s.replay.replay(msg("a"), () => {});
  h.stop();
  expect(s.players[0].removed).toBe(true);
  expect(s.states.at(-1)).toBeNull();
  expect(s.replay.current()).toBeNull();
  s.replay.replay(msg("b"), () => {});
  s.replay.stopAll();
  expect(s.players[1].removed).toBe(true);
  await flush();
  expect(s.marked).toEqual([]);
});

test("errors: a status error, a throwing open, or nothing starting in time → the error pill, no heard", async () => {
  const s = setup();
  s.replay.replay(msg("a"), () => {});
  s.players[0].emit({ error: "404", playing: false });
  expect(s.errors.length).toBe(1);
  expect(s.players[0].removed).toBe(true);
  expect(s.states.at(-1)).toBeNull();

  const t = setup();
  t.replay.replay(msg("b"), () => {});
  // The start watchdog fires: never started.
  t.timers.filter((x) => !x.cleared)[0].fn();
  expect(t.errors.length).toBe(1);
  expect(t.players[0].removed).toBe(true);

  const u = createReplayer({
    open: () => {
      throw new Error("bad source");
    },
    meId: () => ME,
    isHeard: () => false,
    markHeard: async () => {},
    onState: () => {},
    onError: () => u_errors.push(1),
    setTimer: () => 0,
    clearTimer: () => {},
  });
  const u_errors: number[] = [];
  u.replay(msg("c"), () => {});
  expect(u_errors.length).toBe(1);
  expect(u.current()).toBeNull();
  await flush();
});

test("a message that isn't replayable yet (live) does nothing", () => {
  const s = setup();
  s.replay.replay(msg("a", { endedAt: null }), () => {});
  expect(s.players.length).toBe(0);
  expect(s.replay.current()).toBeNull();
});

test("cancelling while translation prepares prevents late audio and heard marking", async () => {
  let finish!: (m: MessageRow) => void;
  let opened = 0;
  let marked = 0;
  const r = createReplayer({
    prepare: () => new Promise<MessageRow>((resolve) => { finish = resolve; }),
    open: () => { opened++; return new FakePlayer("m"); },
    meId: () => ME, isHeard: () => false, markHeard: async () => { marked++; },
    onState: () => {}, onError: () => {}, setTimer: () => 1, clearTimer: () => {},
  });
  r.replay(msg("m"), () => {}).stop();
  finish(msg("m"));
  await Promise.resolve();
  expect(opened).toBe(0);
  expect(marked).toBe(0);
});

test("playback uses the dubbed audio duration rather than cutting it at the original end", () => {
  const s = setup();
  s.replay.replay(msg("longer-dub", { durationMs: 2000, levels: "" }), () => {});
  s.players[0]!.emit({ playing: true, duration: 12 });
  expect(s.timers.at(-1)!.ms).toBe(15_000);
  expect(s.marked).toEqual([]);
  s.players[0]!.emit({ didJustFinish: true });
  expect(s.marked).toEqual(["longer-dub"]);
});
