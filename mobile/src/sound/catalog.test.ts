import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COLORS, EYES } from "../blob/catalog";
import { MOTIFS, MOTIF_STEPS, PITCHES, VOICES, asSound, defaultSound, soundJson } from "./catalog";

test("the lists match the Kotlin synth's fixture", () => {
  const fixture = JSON.parse(
    readFileSync(join(import.meta.dir, "../../modules/expo-walkie-service/android/src/test/resources/sound-catalog.json"), "utf8"),
  );
  expect([...VOICES]).toEqual(fixture.voices);
  expect([...MOTIFS]).toEqual(fixture.motifs);
  expect([...PITCHES]).toEqual(fixture.pitches);
  expect(Object.keys(MOTIF_STEPS).sort()).toEqual([...MOTIFS].sort());
});

test("defaultSound matches the relay's (same table as server/test)", () => {
  expect(defaultSound("#ff6b4a", "dots", "round")).toEqual({ v: 1, voice: "marimba", motif: "knock", pitch: "mid" });
  expect(defaultSound("#2b2c31", "sleepy", "cloud")).toEqual({ v: 1, voice: "hum", motif: "fall", pitch: "low" });
  expect(defaultSound("#b9dd55", "happy", "bean")).toEqual({ v: 1, voice: "pluck", motif: "climb", pitch: "high" });
  expect(defaultSound("#ff6b4a", "tilted", "bean")).toEqual({ v: 1, voice: "pluck", motif: "up", pitch: "mid" });
  expect(defaultSound("#3ccf9e", "odd", "lump")).toEqual({ v: 1, voice: "whistle", motif: "downup", pitch: "mid" });
  const pitches = COLORS.map((c) => defaultSound(c, EYES[0], "round").pitch);
  expect(pitches.filter((p) => p === "low").length).toBe(2);
  expect(pitches.filter((p) => p === "high").length).toBe(2);
});

test("asSound accepts known recipes only; soundJson is canonical", () => {
  const s = { v: 1, voice: "bell", motif: "up", pitch: "low" };
  expect(asSound({ ...s, extra: 1 })).toEqual(s as never);
  for (const bad of [null, "x", { ...s, v: 2 }, { ...s, voice: "kazoo" }, { v: 1 }]) expect(asSound(bad)).toBeUndefined();
  expect(soundJson({ pitch: "low", motif: "up", voice: "bell", v: 1 } as never)).toBe('{"v":1,"voice":"bell","motif":"up","pitch":"low"}');
});
