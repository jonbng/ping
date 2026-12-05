import { expect, test } from "bun:test";
import { callLayout, layout, ME, seatBeside } from "./layout";

const ids = (n: number) => Array.from({ length: n }, (_, i) => `f${i}`);

test("field: most recent friend is center + biggest", () => {
  const l = layout("field", ["a", "b", "c"], null, { w: 320, h: 660 });
  expect(l.a).toEqual({ x: 160, y: 292, size: 120 });
});

test("12 friends: no two blobs overlap in the field", () => {
  const l = layout("field", ids(12), null, { w: 390, h: 844 });
  const all = Object.values(l);
  for (let i = 0; i < all.length; i++)
    for (let j = i + 1; j < all.length; j++)
      expect(Math.hypot(all[i].x - all[j].x, all[i].y - all[j].y)).toBeGreaterThanOrEqual(
        (all[i].size + all[j].size) / 2,
      );
});

test("focus: row fits the width with 12 friends", () => {
  const list = ids(12);
  const l = layout("focus", list, "f0", { w: 320, h: 660 });
  const row = list.slice(1).filter((id) => l[id]);
  expect(row.length).toBe(10);
  for (const id of row) {
    expect(l[id].size).toBeGreaterThanOrEqual(24);
    expect(l[id].x - l[id].size / 2).toBeGreaterThanOrEqual(0);
    expect(l[id].x + l[id].size / 2).toBeLessThanOrEqual(320);
  }
});

test("scales to screen size", () => {
  const l = layout("field", ["a"], null, { w: 390, h: 844 });
  expect(l.a.x).toBeCloseTo(195);
  expect(l.a.y).toBeCloseTo(373.4, 1);
  expect(l.a.size).toBeCloseTo(146.25);
});

test("field: me in the corner, friends fill the slots in recency order", () => {
  const l = layout("field", ids(7), null, { w: 320, h: 660 });
  expect(l.me).toEqual({ x: 286, y: 40, size: 30 });
  expect(l.f1).toEqual({ x: 74, y: 176, size: 84 });
  expect(l.f6).toEqual({ x: 158, y: 96, size: 54 });
});

test("field: friends 8+ are size 44 inside the y 120-560 band", () => {
  const l = layout("field", ids(12), null, { w: 320, h: 660 });
  for (const id of ids(12).slice(7)) {
    expect(l[id].size).toBe(44);
    expect(l[id].y - 22).toBeGreaterThanOrEqual(120);
    expect(l[id].y + 22).toBeLessThanOrEqual(560);
    expect(l[id].x - 22).toBeGreaterThanOrEqual(0);
    expect(l[id].x + 22).toBeLessThanOrEqual(320);
  }
});

test("field: every extra position stays clear of the others (design space)", () => {
  const l = layout("field", ids(40), null, { w: 320, h: 660 });
  const all = Object.values(l);
  expect(all.length).toBeGreaterThanOrEqual(13); // me + 12
  for (let i = 0; i < all.length; i++)
    for (let j = i + 1; j < all.length; j++)
      expect(Math.hypot(all[i].x - all[j].x, all[i].y - all[j].y)).toBeGreaterThanOrEqual(
        (all[i].size + all[j].size) / 2,
      );
});

test("field: layout is deterministic", () => {
  expect(layout("field", ids(15), null, { w: 360, h: 780 })).toEqual(
    layout("field", ids(15), null, { w: 360, h: 780 }),
  );
});

test("focus: focused friend on top, others in a 32px row at y 610", () => {
  const l = layout("focus", ["a", "b", "c"], "b", { w: 320, h: 660 });
  expect(l.b).toEqual({ x: 160, y: 136, size: 140 });
  expect(l.me).toEqual({ x: 286, y: 40, size: 30 });
  expect(l.a.y).toBe(610);
  expect(l.c.y).toBe(610);
  expect(l.a.size).toBe(32);
  // evenly spaced across 14..306: two others → centers at 14+73 and 14+219
  expect(l.a.x).toBeCloseTo(87);
  expect(l.c.x).toBeCloseTo(233);
});

test("focus: only the 10 most recent others appear", () => {
  const list = ids(15);
  const l = layout("focus", list, "f3", { w: 320, h: 660 });
  const shown = list.filter((id) => id !== "f3" && l[id]);
  expect(shown).toEqual(["f0", "f1", "f2", "f4", "f5", "f6", "f7", "f8", "f9", "f10"]);
});

test("me and edit: me centered, friends in the row", () => {
  const m = layout("me", ["a", "b"], null, { w: 320, h: 660 });
  expect(m.me).toEqual({ x: 160, y: 196, size: 150 });
  expect(m.a.y).toBe(610);
  const e = layout("edit", ["a", "b"], null, { w: 320, h: 660 });
  expect(e.me).toEqual({ x: 160, y: 156, size: 130 });
  expect(e.b.y).toBe(610);
});

test("add: you smaller, with room for your code round you; scan: you're the lens", () => {
  const a = layout("add", ["a"], null, { w: 320, h: 660 });
  expect(a.me).toEqual({ x: 160, y: 178, size: 92 });
  expect(a.a.y).toBe(610);
  expect(layout("scan", ["a"], null, { w: 320, h: 660 }).me).toEqual({ x: 160, y: 214, size: 214 });
});

test("name and make: me only, friends hidden", () => {
  const n = layout("name", ["a"], null, { w: 320, h: 660 });
  expect(n).toEqual({ me: { x: 160, y: 220, size: 120 } });
  const k = layout("make", ["a"], null, { w: 320, h: 660 });
  expect(k).toEqual({ me: { x: 160, y: 156, size: 130 } });
});

test("focus with an unknown focusedId falls back to the field", () => {
  expect(layout("focus", ["a"], "zzz", { w: 320, h: 660 })).toEqual(
    layout("field", ["a"], null, { w: 320, h: 660 }),
  );
});

test("the seat beside a friend stays on screen and doesn't cover them", () => {
  const screen = { w: 390, h: 844 };
  for (const mode of ["field", "focus"] as const) {
    const l = layout(mode, ids(7), "f0", screen);
    for (const id of Object.keys(l)) {
      if (id === ME) continue;
      const seat = seatBeside(l[id], screen);
      expect(seat.x - seat.size / 2).toBeGreaterThanOrEqual(0);
      expect(seat.x + seat.size / 2).toBeLessThanOrEqual(screen.w);
      expect(seat.y + seat.size / 2).toBeLessThanOrEqual(screen.h);
      // Its center is outside the friend.
      expect(Math.hypot(seat.x - l[id].x, seat.y - l[id].y)).toBeGreaterThan(l[id].size / 2);
    }
  }
});

test("call: touching when both are locked in, apart otherwise; the one not locked in is smaller", () => {
  const screen = { w: 320, h: 660 };
  const gap = (l: ReturnType<typeof callLayout>) => l[ME].x - l.f.x - (l[ME].size + l.f.size) / 2;
  expect(gap(callLayout("f", "both", screen))).toBeLessThan(0); // overlapping a little: touching
  const me = callLayout("f", "me", screen);
  const them = callLayout("f", "them", screen);
  expect(gap(me)).toBeGreaterThan(10);
  expect(gap(them)).toBeGreaterThan(10);
  expect(me.f.size).toBeLessThan(me[ME].size);
  expect(them[ME].size).toBeLessThan(them.f.size);
});

test("sound and editSound: me centered; friends hidden while onboarding, in the row when editing", () => {
  const k = layout("sound", ["a"], null, { w: 320, h: 660 });
  expect(Object.keys(k)).toEqual([ME]);
  const e = layout("editSound", ["a", "b"], null, { w: 320, h: 660 });
  expect(e[ME]).toEqual({ x: 160, y: 146, size: 120 });
  expect(e.a?.y).toBe(610);
});
