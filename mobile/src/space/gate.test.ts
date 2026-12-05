import { expect, test } from "bun:test";
import { createBusyGate, retryOnce } from "./gate";

test("busy gate ignores a second call while the first is in flight", async () => {
  const states: boolean[] = [];
  const gate = createBusyGate((b) => states.push(b));
  let calls = 0;
  let release!: () => void;
  const first = gate.run(() => {
    calls++;
    return new Promise<string>((r) => (release = () => r("one")));
  });
  // Same tick as the first tap: no render has happened, the gate is already closed.
  expect(gate.isBusy()).toBe(true);
  const second = await gate.run(async () => {
    calls++;
    return "two";
  });
  expect(second).toBeUndefined();
  release();
  expect(await first).toBe("one");
  expect(calls).toBe(1);
  expect(gate.isBusy()).toBe(false);
  expect(states).toEqual([true, false]);
});

test("busy gate reopens after a rejection", async () => {
  const gate = createBusyGate();
  await expect(gate.run(() => Promise.reject(new Error("x")))).rejects.toThrow("x");
  expect(gate.isBusy()).toBe(false);
  expect(await gate.run(async () => 2)).toBe(2);
});

test("retryOnce: succeeds first time without sleeping", async () => {
  let slept = 0;
  expect(await retryOnce(async () => 1, 1000, async (ms) => void (slept += ms))).toBe(1);
  expect(slept).toBe(0);
});

test("retryOnce: one retry after the delay, then gives up", async () => {
  const slept: number[] = [];
  let n = 0;
  const flaky = async () => {
    if (++n < 2) throw new Error("first");
    return "ok";
  };
  expect(await retryOnce(flaky, 1000, async (ms) => void slept.push(ms))).toBe("ok");
  expect(slept).toEqual([1000]);

  n = 0;
  const dead = async () => {
    n++;
    throw new Error(`fail ${n}`);
  };
  await expect(retryOnce(dead, 1000, async () => {})).rejects.toThrow("fail 2");
  expect(n).toBe(2);
});
