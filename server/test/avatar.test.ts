// Profile validation and the avatar catalog.
import { expect, test } from "bun:test";
import {
  COLORS, DEFAULT_HAIR, DEFAULT_HAIR_COLOR, EYES, HAIRCUTS, HAIR_COLORS, MOTIFS, PITCHES, SHAPES, VOICES,
  checkSound, defaultSound, soundJson, validateProfile, validateProfilePatch,
} from "../src/avatar";

test("catalog values", () => {
  expect(COLORS).toEqual(["#ff6b4a", "#ffb547", "#b9dd55", "#3ccf9e", "#4aa8ff", "#7b6cff", "#ff6fa8", "#c9b39a", "#2b2c31"]);
  expect(EYES).toEqual(["dots", "ovals", "tilted", "wide", "sleepy", "happy", "odd", "cyclops"]);
  expect(SHAPES).toEqual(["round", "pebble", "bean", "cloud", "drop", "lump"]);
  expect(HAIRCUTS).toEqual([
    "bald", "buzz", "fringe", "bowl", "side", "ponytail", "tuft", "cowlick",
    "mohawk", "spiky", "afro", "puffs", "bun", "long",
  ]);
  expect(HAIR_COLORS).toEqual([
    "#2b2422", "#5c3a26", "#8f6a45", "#c96a2d", "#d9a441", "#f2e7c9",
    "#c7c9cf", "#ff85b3", "#8f6bff", "#3f8ae0", "#35c2a0", "#e0554f",
  ]);
});

test("hair: at least ten cuts, its own palette, and safe defaults", () => {
  expect(HAIRCUTS.length).toBeGreaterThanOrEqual(10);
  expect(DEFAULT_HAIR).toBe("bald");
  expect(HAIR_COLORS).toContain(DEFAULT_HAIR_COLOR);
  // Hair colors are their own palette, not the body's.
  for (const c of HAIR_COLORS) expect(COLORS).not.toContain(c);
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

test("hair is optional, validated against the catalog, and independent of the body color", () => {
  expect(validateProfilePatch({ hair: "mohawk" })).toEqual({ ok: true, value: { hair: "mohawk" } });
  expect(validateProfilePatch({ hairColor: "#ff85b3" })).toEqual({ ok: true, value: { hairColor: "#ff85b3" } });
  expect(validateProfilePatch({ hair: "mohawk", hairColor: "#ff85b3" })).toEqual({
    ok: true, value: { hair: "mohawk", hairColor: "#ff85b3" },
  });
  // Unknown cuts and colors are rejected — including body colors, which are not hair colors.
  expect(validateProfilePatch({ hair: "perm" }).ok).toBe(false);
  expect(validateProfilePatch({ hairColor: "#ff6b4a" }).ok).toBe(false);
  expect(validateProfilePatch({ hairColor: "brown" }).ok).toBe(false);
  // A full profile carries hair like any other field.
  expect(validateProfile({ name: "Mia", color: "#ff6b4a", eyes: "dots", shape: "round", hair: "puffs", hairColor: "#2b2422" })).toEqual({
    ok: true, value: { name: "Mia", color: "#ff6b4a", eyes: "dots", shape: "round", hair: "puffs", hairColor: "#2b2422" },
  });
});

// Sound IDs (spec 2026-12-05-sound-ids-design.md §6).

test("sound catalog values", () => {
  expect(VOICES).toEqual(["marimba", "pluck", "bell", "whistle", "hum", "wood"]);
  expect(MOTIFS).toEqual(["up", "down", "updown", "downup", "knock", "triple", "climb", "fall"]);
  expect(PITCHES).toEqual(["low", "mid", "high"]);
});

test("checkSound accepts every combination, as an object or a JSON string", () => {
  for (const voice of VOICES) for (const motif of MOTIFS) for (const pitch of PITCHES) {
    const s = { v: 1 as const, voice, motif, pitch };
    expect(checkSound(s)).toEqual({ ok: true, value: s });
    expect(checkSound(JSON.stringify(s))).toEqual({ ok: true, value: s });
  }
});

test("checkSound drops unknown keys and rejects anything malformed", () => {
  expect(checkSound({ v: 1, voice: "bell", motif: "up", pitch: "low", extra: 1 })).toEqual({
    ok: true, value: { v: 1, voice: "bell", motif: "up", pitch: "low" },
  });
  for (const bad of [
    null, undefined, 5, [], "", "{", "[]",
    { voice: "bell", motif: "up", pitch: "low" },
    { v: 2, voice: "bell", motif: "up", pitch: "low" },
    { v: "1", voice: "bell", motif: "up", pitch: "low" },
    { v: 1, voice: "kazoo", motif: "up", pitch: "low" },
    { v: 1, voice: "bell", motif: "sideways", pitch: "low" },
    { v: 1, voice: "bell", motif: "up", pitch: "medium" },
    { v: 1, voice: "bell", motif: "up" },
  ]) expect(checkSound(bad).ok).toBe(false);
});

test("soundJson is canonical: fixed key order whatever the input order", () => {
  expect(soundJson({ pitch: "high", motif: "fall", voice: "hum", v: 1 } as never)).toBe(
    '{"v":1,"voice":"hum","motif":"fall","pitch":"high"}',
  );
});

test("defaultSound is valid and stable for every blob", () => {
  for (const c of COLORS) for (const e of EYES) for (const s of SHAPES) {
    const d = defaultSound(c, e, s);
    expect(checkSound(d).ok).toBe(true);
    expect(defaultSound(c, e, s)).toEqual(d);
  }
});

test("defaultSound: shape picks the voice, eyes the motif, color brightness the pitch", () => {
  expect(defaultSound("#ff6b4a", "dots", "round")).toEqual({ v: 1, voice: "marimba", motif: "knock", pitch: "mid" });
  expect(defaultSound("#2b2c31", "sleepy", "cloud")).toEqual({ v: 1, voice: "hum", motif: "fall", pitch: "low" });
  expect(defaultSound("#b9dd55", "happy", "bean")).toEqual({ v: 1, voice: "pluck", motif: "climb", pitch: "high" });
  // Every voice, motif and pitch is reachable from some blob.
  const all = COLORS.flatMap((c) => EYES.flatMap((e) => SHAPES.map((s) => defaultSound(c, e, s))));
  expect(new Set(all.map((d) => d.voice)).size).toBe(VOICES.length);
  expect(new Set(all.map((d) => d.motif)).size).toBe(MOTIFS.length);
  expect(new Set(all.map((d) => d.pitch)).size).toBe(PITCHES.length);
});

test("validateProfile and validateProfilePatch take an optional sound", () => {
  const sound = { v: 1 as const, voice: "bell", motif: "up", pitch: "low" };
  expect(validateProfile({ name: "Mia", color: "#ff6b4a", eyes: "dots", shape: "round", sound })).toEqual({
    ok: true, value: { name: "Mia", color: "#ff6b4a", eyes: "dots", shape: "round", sound },
  });
  expect(validateProfilePatch({ sound })).toEqual({ ok: true, value: { sound } });
  expect(validateProfilePatch({ sound: { ...sound, voice: "kazoo" } }).ok).toBe(false);
  expect(validateProfile({ name: "Mia", color: "#ff6b4a", eyes: "dots", shape: "round", sound: null }).ok).toBe(false);
});
