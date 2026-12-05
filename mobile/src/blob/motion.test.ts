import { expect, test } from "bun:test";
import { BLINK_AT_S, BLINK_MIN, blinkScaleY, bodyScale, glanceAmount } from "./motion";

test("breathing peaks at 1.018 mid-cycle and rests at 1", () => {
  expect(bodyScale(0, 0, 0, 0)).toBeCloseTo(1, 6);
  expect(bodyScale(2.5, 0, 0, 0)).toBeCloseTo(1.018, 6);
  expect(bodyScale(5, 0, 0, 0)).toBeCloseTo(1, 6);
});

test("phase offsets breathing, negative times included", () => {
  expect(bodyScale(0, 2.5, 0, 0)).toBeCloseTo(1.018, 6);
  expect(bodyScale(-2.5, 0, 0, 0)).toBeCloseTo(1.018, 6);
});

test("breathing fades with level instead of switching off", () => {
  const full = bodyScale(2.5, 0, 0, 0);
  const near = bodyScale(2.5, 0, 0.019, 0);
  const past = bodyScale(2.5, 0, 0.021, 0);
  expect(Math.abs(near - past)).toBeLessThan(0.001); // no step at the wobble threshold
  expect(near).toBeLessThan(full);
  expect(bodyScale(2.5, 0, 0.05, 0)).toBeCloseTo(1, 6);
  expect(bodyScale(2.5, 0, 0.8, 0)).toBeCloseTo(1, 6);
});

test("squeeze shrinks by up to 6%, clamped", () => {
  expect(bodyScale(0, 0, 0, 1)).toBeCloseTo(0.94, 6);
  expect(bodyScale(0, 0, 0, 2)).toBeCloseTo(0.94, 6);
});

test("blink closes to 0.08 at 97% of the 7 s cycle, for ~120 ms", () => {
  expect(blinkScaleY(BLINK_AT_S, 0)).toBeCloseTo(BLINK_MIN, 6);
  expect(blinkScaleY(BLINK_AT_S - 0.061, 0)).toBe(1);
  expect(blinkScaleY(BLINK_AT_S + 0.061, 0)).toBe(1);
  expect(blinkScaleY(1, 0)).toBe(1);
  expect(blinkScaleY(BLINK_AT_S + 7, 0)).toBeCloseTo(BLINK_MIN, 6);
  expect(blinkScaleY(BLINK_AT_S - 1.7, 1.7)).toBeCloseTo(BLINK_MIN, 6);
});

test("glance: eases in, holds, eases out, rests; never past 1", () => {
  const at = (t: number) => glanceAmount(t - 2, 0); // phase 0 starts the cycle at t = -2
  expect(at(0)).toBe(0);
  expect(at(0.125)).toBeCloseTo(0.5);
  expect(at(0.5)).toBe(1);
  expect(at(1.375)).toBeCloseTo(0.5);
  expect(at(3)).toBe(0);
  for (let t = 0; t < 12; t += 0.05) {
    const g = glanceAmount(t, 1.3);
    expect(g).toBeGreaterThanOrEqual(0);
    expect(g).toBeLessThanOrEqual(1);
  }
});
