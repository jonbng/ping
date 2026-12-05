import { expect, test } from "bun:test";
import { createLevelWatch, displayLevel, LEVEL_STALE_MS } from "./levels";

test("displayLevel: silence stays 0, speech lifts to a visible wobble, capped at 1", () => {
  expect(displayLevel(0)).toBe(0);
  expect(displayLevel(0.02)).toBe(0);
  expect(displayLevel(-1)).toBe(0);
  expect(displayLevel(Number.NaN)).toBe(0);
  expect(displayLevel(0.03)).toBeCloseTo(0.327, 6);
  expect(displayLevel(0.5)).toBeCloseTo(0.75, 6);
  expect(displayLevel(0.78)).toBe(1);
  expect(displayLevel(1)).toBe(1);
  expect(displayLevel(5)).toBe(1);
});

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
    clearTimer: (h: unknown) => void timers.delete(h as number),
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

test("level watch: shows mapped levels, decays to 0 after 150 ms without one", () => {
  expect(LEVEL_STALE_MS).toBe(150);
  const clock = fakeClock();
  const shown: [string, number][] = [];
  const watch = createLevelWatch({
    staleMs: LEVEL_STALE_MS,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    show: (id, v) => shown.push([id, v]),
  });
  watch.level("ana", 0.5);
  expect(shown).toEqual([["ana", 0.75]]);
  clock.advance(100);
  watch.level("ana", 1); // a fresh level restarts the 150 ms
  clock.advance(149);
  expect(shown).toEqual([["ana", 0.75], ["ana", 1]]);
  clock.advance(1);
  expect(shown).toEqual([["ana", 0.75], ["ana", 1], ["ana", 0]]);
  expect(clock.pending()).toBe(0);
});

test("level watch: users decay independently; a 0 level needs no timer; reset clears", () => {
  const clock = fakeClock();
  const shown: [string, number][] = [];
  const watch = createLevelWatch({
    staleMs: 150,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    show: (id, v) => shown.push([id, v]),
  });
  watch.level("ana", 0.4);
  clock.advance(100);
  watch.level("bo", 0.4);
  clock.advance(50);
  expect(shown.at(-1)).toEqual(["ana", 0]);
  watch.level("bo", 0); // a final 0 (e.g. after onTransmissionEnded) is harmless
  expect(shown.at(-1)).toEqual(["bo", 0]);
  expect(clock.pending()).toBe(0);

  watch.level("ana", 0.9);
  watch.reset("ana");
  expect(shown.at(-1)).toEqual(["ana", 0]);
  expect(clock.pending()).toBe(0);
});
