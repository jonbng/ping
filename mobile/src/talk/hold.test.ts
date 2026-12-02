import { describe, expect, test } from "bun:test";
import { createHold } from "./hold";

/** A hand-driven clock: timers fire only when the test advances time. */
function fakeClock() {
  let now = 0;
  let next = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimer: (fn: () => void, ms: number): unknown => {
      const id = next++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer: (h: unknown) => {
      timers.delete(h as number);
    },
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = until;
    },
    pending: () => timers.size,
  };
}

function setup() {
  const clock = fakeClock();
  const calls: string[] = [];
  const hold = createHold({
    thresholdMs: 230,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onPrepare: () => calls.push("prepare"),
    onStart: () => calls.push("start"),
    onStop: () => calls.push("stop"),
    onCancel: () => calls.push("cancel"),
    onTap: () => calls.push("tap"),
  });
  return { clock, calls, hold };
}

test("tap: prepare, cancel, tap — never start", () => {
  const { clock, calls, hold } = setup();
  hold.down();
  expect(calls).toEqual(["prepare"]);
  clock.advance(229);
  hold.up();
  expect(calls).toEqual(["prepare", "cancel", "tap"]);
  expect(clock.pending()).toBe(0);
  clock.advance(1000);
  expect(calls).toEqual(["prepare", "cancel", "tap"]);
});

test("hold: start fires at 230 ms; up → stop", () => {
  const { clock, calls, hold } = setup();
  hold.down();
  clock.advance(229);
  expect(calls).toEqual(["prepare"]);
  clock.advance(1);
  expect(calls).toEqual(["prepare", "start"]);
  clock.advance(2000);
  expect(calls).toEqual(["prepare", "start"]);
  hold.up();
  expect(calls).toEqual(["prepare", "start", "stop"]);
  // A stray second up does nothing.
  hold.up();
  expect(calls).toEqual(["prepare", "start", "stop"]);
});

test("leave during hold → stop; leave before threshold → cancel, no tap", () => {
  const a = setup();
  a.hold.down();
  a.clock.advance(500);
  a.hold.leave();
  expect(a.calls).toEqual(["prepare", "start", "stop"]);
  a.hold.up(); // the finger lifting later is ignored
  expect(a.calls).toEqual(["prepare", "start", "stop"]);

  const b = setup();
  b.hold.down();
  b.clock.advance(100);
  b.hold.leave();
  expect(b.calls).toEqual(["prepare", "cancel"]);
  b.clock.advance(1000); // the threshold timer was cleared
  b.hold.up();
  expect(b.calls).toEqual(["prepare", "cancel"]);
});

test("down twice without up is ignored", () => {
  const { clock, calls, hold } = setup();
  hold.down();
  clock.advance(100);
  hold.down();
  expect(calls).toEqual(["prepare"]);
  clock.advance(130); // still 230 ms from the first down, not the second
  expect(calls).toEqual(["prepare", "start"]);
  expect(clock.pending()).toBe(0);
  hold.up();
  expect(calls).toEqual(["prepare", "start", "stop"]);
  // After a full cycle a new down works again.
  hold.down();
  expect(calls).toEqual(["prepare", "start", "stop", "prepare"]);
});

function setupGated(kind: () => "hold" | "tap" | "ignore") {
  const clock = fakeClock();
  const calls: string[] = [];
  const hold = createHold({
    thresholdMs: 230,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    kind,
    onPrepare: () => calls.push("prepare"),
    onStart: () => calls.push("start"),
    onStop: () => calls.push("stop"),
    onCancel: () => calls.push("cancel"),
    onTap: () => calls.push("tap"),
  });
  return { clock, calls, hold };
}

test("kind tap (not field/focus): no prepare, no start, release is a tap, leave is nothing", () => {
  const { clock, calls, hold } = setupGated(() => "tap");
  hold.down();
  expect(calls).toEqual([]);
  expect(clock.pending()).toBe(0);
  clock.advance(1000);
  hold.up();
  expect(calls).toEqual(["tap"]);
  hold.down();
  hold.leave();
  hold.up();
  expect(calls).toEqual(["tap"]);
});

test("kind ignore (a talk still settling): the whole press is nothing", () => {
  const { clock, calls, hold } = setupGated(() => "ignore");
  hold.down();
  clock.advance(1000);
  hold.up();
  hold.down();
  hold.leave();
  expect(calls).toEqual([]);
  expect(clock.pending()).toBe(0);
});

describe("latch", () => {
  const make = (latchOk: boolean) => {
    const log: string[] = [];
    let fire: (() => void) | null = null;
    const h = createHold({
      thresholdMs: 100,
      setTimer: (fn) => ((fire = fn), 1),
      clearTimer: () => {},
      onPrepare: () => log.push("prepare"),
      onStart: () => log.push("start"),
      onStop: () => log.push("stop"),
      onCancel: () => log.push("cancel"),
      onTap: () => log.push("tap"),
      onLatch: () => (log.push("latch"), latchOk),
    });
    return { h, log, fire: () => fire?.() };
  };

  test("before the threshold there's nothing to latch", () => {
    const { h, log } = make(true);
    h.down();
    expect(h.latch()).toBe(false);
    expect(log).toEqual(["prepare"]);
  });

  test("a latched talk ends the press without stopping", () => {
    const { h, log, fire } = make(true);
    h.down();
    fire();
    expect(h.talking()).toBe(true);
    expect(h.latch()).toBe(true);
    h.up();
    h.leave();
    expect(log).toEqual(["prepare", "start", "latch"]);
    expect(h.talking()).toBe(false);
  });

  test("a refused latch keeps the hold going", () => {
    const { h, log, fire } = make(false);
    h.down();
    fire();
    expect(h.latch()).toBe(false);
    h.up();
    expect(log).toEqual(["prepare", "start", "latch", "stop"]);
  });
});
