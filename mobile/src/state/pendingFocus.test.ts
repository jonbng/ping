import { expect, test } from "bun:test";
import type { Mode } from "./store";
import { createPendingFocus } from "./pendingFocus";

function setup(mode: Mode = "field", friends: string[] = []) {
  const s = { mode, friends: friends.map((id) => ({ id })) };
  const focused: string[] = [];
  const pf = createPendingFocus({
    get: () => s,
    focus: (id) => {
      focused.push(id);
      s.mode = "focus";
    },
  });
  return { s, pf, focused };
}

test("a link before boot is remembered, and applied once boot is done and the friend is known", () => {
  const { s, pf, focused } = setup();
  pf.request("a");
  pf.check();
  expect(focused).toEqual([]);
  // Boot loads friends (but hasn't finished: index still sets the mode afterwards).
  s.friends = [{ id: "a" }];
  pf.check();
  expect(focused).toEqual([]);
  pf.ready();
  expect(focused).toEqual(["a"]);
  expect(pf.pending()).toBeNull();
  pf.check();
  expect(focused).toEqual(["a"]);
});

test("booted, friend not known yet: waits for the friends list", () => {
  const { s, pf, focused } = setup();
  pf.ready();
  pf.request("b");
  expect(focused).toEqual([]);
  s.friends = [{ id: "a" }];
  pf.check();
  expect(focused).toEqual([]);
  s.friends = [{ id: "a" }, { id: "b" }];
  pf.check();
  expect(focused).toEqual(["b"]);
});

test("booted and known: focuses right away (from field, focus, me, add)", () => {
  for (const mode of ["field", "focus", "me", "add"] as Mode[]) {
    const { pf, focused } = setup(mode, ["a"]);
    pf.ready();
    pf.request("a");
    expect(focused).toEqual(["a"]);
  }
});

test("mid-onboarding or editing your blob: waits until you're back", () => {
  const { s, pf, focused } = setup("edit", ["a"]);
  pf.ready();
  pf.request("a");
  expect(focused).toEqual([]);
  s.mode = "me";
  pf.check();
  expect(focused).toEqual(["a"]);
  const o = setup("name", []);
  o.pf.ready();
  o.pf.request("x");
  o.s.mode = "make";
  o.s.friends = [{ id: "x" }];
  o.pf.check();
  expect(o.focused).toEqual([]);
});

test("a newer link replaces an older pending one; clear() forgets it", () => {
  const { s, pf, focused } = setup();
  pf.request("a");
  pf.request("b");
  s.friends = [{ id: "a" }, { id: "b" }];
  pf.ready();
  expect(focused).toEqual(["b"]);
  pf.request("c");
  pf.clear();
  s.friends.push({ id: "c" });
  pf.check();
  expect(focused).toEqual(["b"]);
});
