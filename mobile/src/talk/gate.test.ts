import { expect, test } from "bun:test";
import { createTalkGate } from "./gate";

test("a second hold is refused while a start is pending; once settled and stopped, holds work again", () => {
  const gate = createTalkGate();
  expect(gate.isOpen()).toBe(true);
  const first = gate.enter();
  expect(first).not.toBeNull();
  expect(gate.isOpen()).toBe(false);
  expect(gate.enter()).toBeNull(); // second hold at its threshold: refused

  first!.released(); // finger up while startTransmitting is still in flight
  expect(gate.isOpen()).toBe(false);
  expect(gate.enter()).toBeNull();
  first!.settled(); // start resolved; its stop is being sent
  expect(gate.isOpen()).toBe(false);
  first!.stopSent();
  expect(gate.isOpen()).toBe(true);

  const next = gate.enter();
  expect(next).not.toBeNull();
});

test("a start that never needed a stop (denied mic, refused) opens on settle + release", () => {
  const gate = createTalkGate();
  const t = gate.enter()!;
  t.settled({ needsStop: false });
  expect(gate.isOpen()).toBe(false); // finger still down
  t.released();
  expect(gate.isOpen()).toBe(true);
});

test("stale tickets can't reopen a later talk; repeated calls are harmless", () => {
  const gate = createTalkGate();
  const a = gate.enter()!;
  a.settled({ needsStop: false });
  a.released();
  a.released();
  const b = gate.enter()!;
  a.stopSent();
  a.settled({ needsStop: false });
  expect(gate.isOpen()).toBe(false);
  b.settled({ needsStop: false });
  b.released();
  expect(gate.isOpen()).toBe(true);
});
