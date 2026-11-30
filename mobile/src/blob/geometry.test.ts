import { expect, test } from "bun:test";
import { COLORS, EYES, SHAPES } from "./catalog";
import { eyeParts, inkFor, lighten, shapePath } from "./geometry";

test("every shape path is closed and deterministic", () => { for (const h of Object.values(SHAPES)) { const d = shapePath(h); expect(d.startsWith("M")).toBe(true); expect(d.endsWith("Z")).toBe(true); expect(shapePath(h)).toBe(d); } });
test("no wobble → time-independent", () => expect(shapePath(SHAPES.bean, 3)).toBe(shapePath(SHAPES.bean, 0)));
test("wobble changes the outline", () => expect(shapePath(SHAPES.bean, 1, 1)).not.toBe(shapePath(SHAPES.bean, 1, 0)));
test("ink", () => { expect(inkFor("#2b2c31")).toBe("#ffffff"); expect(inkFor("#ffb547")).toBe("#1d1e22"); });
test("lighten", () => expect(lighten("#000000", 0.1)).toBe("#1a1a1a"));
test("every eye style has parts", () => { for (const e of EYES) expect(eyeParts(e, "#000").length).toBeGreaterThan(0); });
test("catalog matches the relay", () => { expect(COLORS).toEqual(["#ff6b4a","#ffb547","#b9dd55","#3ccf9e","#4aa8ff","#7b6cff","#ff6fa8","#c9b39a","#2b2c31"]); });
