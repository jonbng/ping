import { expect, test } from "bun:test";
import { COLORS, EYES, HAIRCUTS, HAIR_COLORS, SHAPES } from "./catalog";
import { eyeParts, hairParts, inkFor, lighten, shapePath } from "./geometry";

test("every shape path is closed and deterministic", () => { for (const h of Object.values(SHAPES)) { const d = shapePath(h); expect(d.startsWith("M")).toBe(true); expect(d.endsWith("Z")).toBe(true); expect(shapePath(h)).toBe(d); } });
test("no wobble → time-independent", () => expect(shapePath(SHAPES.bean, 3)).toBe(shapePath(SHAPES.bean, 0)));
test("wobble changes the outline", () => expect(shapePath(SHAPES.bean, 1, 1)).not.toBe(shapePath(SHAPES.bean, 1, 0)));
test("ink", () => { expect(inkFor("#2b2c31")).toBe("#ffffff"); expect(inkFor("#ffb547")).toBe("#1d1e22"); });
test("lighten", () => expect(lighten("#000000", 0.1)).toBe("#1a1a1a"));
test("every eye style has parts", () => { for (const e of EYES) expect(eyeParts(e, "#000").length).toBeGreaterThan(0); });
test("catalog matches the relay", () => { expect(COLORS).toEqual(["#ff6b4a","#ffb547","#b9dd55","#3ccf9e","#4aa8ff","#7b6cff","#ff6fa8","#c9b39a","#2b2c31"]); });

test("every haircut has parts, except bald", () => {
  for (const h of HAIRCUTS) {
    const p = hairParts(h, "#2b2422");
    const n = p.back.length + p.cap.length + p.front.length;
    if (h === "bald") expect(n).toBe(0);
    else expect(n).toBeGreaterThan(0);
  }
});

test("hairParts is deterministic and safe without a haircut or color", () => {
  expect(hairParts("spiky", "#5c3a26")).toEqual(hairParts("spiky", "#5c3a26"));
  expect(hairParts(undefined, undefined)).toEqual({ back: [], cap: [], front: [] });
  expect(hairParts("bald", "#ff85b3")).toEqual({ back: [], cap: [], front: [] });
});

test("the hair color palette is separate from the body palette and well-formed", () => {
  for (const c of HAIR_COLORS) expect(c).toMatch(/^#[0-9a-f]{6}$/);
  expect(COLORS).not.toContain(HAIR_COLORS[0]);
  expect(HAIR_COLORS.length).toBeGreaterThanOrEqual(10);
});

test("hair catalog matches the relay", () => {
  expect(HAIRCUTS).toEqual([
    "bald", "buzz", "fringe", "bowl", "side", "ponytail", "tuft", "cowlick",
    "mohawk", "spiky", "afro", "puffs", "bun", "long",
  ]);
  expect(HAIR_COLORS).toEqual([
    "#2b2422", "#5c3a26", "#8f6a45", "#c96a2d", "#d9a441", "#f2e7c9",
    "#c7c9cf", "#ff85b3", "#8f6bff", "#3f8ae0", "#35c2a0", "#e0554f",
  ]);
});
