// Profile validation and the avatar catalog.
import { expect, test } from "bun:test";
import { COLORS, EYES, SHAPES, validateProfile, validateProfilePatch } from "../src/avatar";

test("catalog values", () => {
  expect(COLORS).toEqual(["#ff6b4a", "#ffb547", "#b9dd55", "#3ccf9e", "#4aa8ff", "#7b6cff", "#ff6fa8", "#c9b39a", "#2b2c31"]);
  expect(EYES).toEqual(["dots", "ovals", "tilted", "wide", "sleepy", "happy", "odd", "cyclops"]);
  expect(SHAPES).toEqual(["round", "pebble", "bean", "cloud", "drop", "lump"]);
});

test("validateProfile trims and accepts a good profile", () => {
  expect(validateProfile({ name: "  Mia ", color: "#ff6b4a", eyes: "tilted", shape: "bean" })).toEqual({
    ok: true,
    value: { name: "Mia", color: "#ff6b4a", eyes: "tilted", shape: "bean" },
  });
});

test("rejects empty, 17-char, control-char names and unknown ids", () => {
  for (const bad of ["", "   ", "a".repeat(17), "Mi\u0007a"])
    expect(validateProfile({ name: bad, color: "#ff6b4a", eyes: "dots", shape: "round" }).ok).toBe(false);
  expect(validateProfile({ name: "Mia", color: "#000000", eyes: "dots", shape: "round" }).ok).toBe(false);
  expect(validateProfile({ name: "Mia", color: "#ff6b4a", eyes: "lasers", shape: "round" }).ok).toBe(false);
  expect(validateProfile({ name: "Mia", color: "#ff6b4a", eyes: "dots", shape: "square" }).ok).toBe(false);
});

test("rejects non-objects and non-string fields", () => {
  for (const bad of [null, undefined, "x", 5, [], { name: 5, color: "#ff6b4a", eyes: "dots", shape: "round" }])
    expect(validateProfile(bad).ok).toBe(false);
});

test("16 emoji count as 16 characters", () => {
  expect(validateProfile({ name: "🙂".repeat(16), color: "#ff6b4a", eyes: "dots", shape: "round" }).ok).toBe(true);
  expect(validateProfile({ name: "🙂".repeat(17), color: "#ff6b4a", eyes: "dots", shape: "round" }).ok).toBe(false);
});

test("validateProfilePatch accepts any subset and rejects bad values", () => {
  expect(validateProfilePatch({ eyes: "wide" })).toEqual({ ok: true, value: { eyes: "wide" } });
  expect(validateProfilePatch({ name: " Bo ", shape: "drop" })).toEqual({ ok: true, value: { name: "Bo", shape: "drop" } });
  expect(validateProfilePatch({})).toEqual({ ok: true, value: {} });
  expect(validateProfilePatch({ eyes: "lasers" }).ok).toBe(false);
  expect(validateProfilePatch({ name: "" }).ok).toBe(false);
  expect(validateProfilePatch("x").ok).toBe(false);
});
