import { describe, expect, test } from "bun:test";
import { Presence } from "../src/presence";

function setup() {
  const changes: string[] = [];
  const timers: { fn: () => void; ms: number; dead: boolean }[] = [];
  const p = new Presence({
    onChange: (id, here) => changes.push(`${id}:${here}`),
    timeoutMs: 10_000,
    setTimer: (fn, ms) => {
      const t = { fn, ms, dead: false };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      if (h) (h as { dead: boolean }).dead = true;
    },
  });
  const fire = () => timers.filter((t) => !t.dead).forEach((t) => ((t.dead = true), t.fn()));
  const sink = () => ({ sent: [] as unknown[], send(m: unknown) { this.sent.push(m); } });
  return { p, changes, fire, sink };
}

describe("presence", () => {
  test("attached but not here until it says so", () => {
    const { p, changes, sink } = setup();
    const s = sink();
    p.attach("A", s);
    expect(p.isHere("A")).toBe(false);
    p.set("A", s, true);
    expect(p.isHere("A")).toBe(true);
    p.set("A", s, true);
    p.set("A", s, false);
    expect(changes).toEqual(["A:true", "A:false"]);
  });

  test("no ping within the timeout drops presence; pings keep it", () => {
    const { p, changes, fire, sink } = setup();
    const s = sink();
    p.attach("A", s);
    p.set("A", s, true);
    p.ping("A", s); // re-arms: the old timer is dead
    fire();
    expect(p.isHere("A")).toBe(false);
    expect(changes).toEqual(["A:true", "A:false"]);
  });

  test("detach while here reports not here; a stale socket can't change anything", () => {
    const { p, changes, sink } = setup();
    const s1 = sink();
    const s2 = sink();
    const off1 = p.attach("A", s1);
    p.set("A", s1, true);
    p.attach("A", s2); // replaces s1: not here until s2 says so
    expect(changes).toEqual(["A:true", "A:false"]);
    p.set("A", s1, true);
    expect(p.isHere("A")).toBe(false);
    off1(); // old socket closing does nothing
    p.set("A", s2, true);
    expect(p.isHere("A")).toBe(true);
    expect(p.send("A", { type: "x" })).toBe(true);
    expect(s2.sent).toEqual([{ type: "x" }]);
  });

  test("send without a socket is false", () => {
    const { p } = setup();
    expect(p.send("nobody", { type: "x" })).toBe(false);
  });
});
