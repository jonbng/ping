import { expect, test } from "bun:test";
import { ApiError } from "../api/client";
import { cleanCode, cleanName, errorCopy, profilePatch } from "./forms";

test("cleanName trims and accepts 1–16 code points", () => {
  expect(cleanName("  Jonathan ")).toBe("Jonathan");
  expect(cleanName("a")).toBe("a");
  expect(cleanName("x".repeat(16))).toBe("x".repeat(16));
  expect(cleanName("🐸".repeat(16))).toBe("🐸".repeat(16)); // 32 UTF-16 units, 16 code points
});

test("cleanName rejects blank, too long and control characters", () => {
  expect(cleanName("")).toBeNull();
  expect(cleanName("   ")).toBeNull();
  expect(cleanName("x".repeat(17))).toBeNull();
  expect(cleanName("a\nb")).toBeNull();
});

test("cleanCode trims, rejects blank", () => {
  expect(cleanCode(" fog moss 27 ")).toBe("fog moss 27");
  expect(cleanCode("  ")).toBeNull();
});

test("profilePatch keeps only changed fields", () => {
  const a = { name: "jo", color: "#ff6b4a", eyes: "dots", shape: "pebble", hair: "buzz", hairColor: "#5c3a26" } as const;
  expect(profilePatch(a, { ...a })).toEqual({});
  expect(profilePatch(a, { ...a, color: "#4aa8ff", shape: "bean" })).toEqual({ color: "#4aa8ff", shape: "bean" });
  expect(profilePatch(a, { ...a, name: "jon" })).toEqual({ name: "jon" });
  expect(profilePatch(a, { ...a, hair: "mohawk", hairColor: "#ff85b3" })).toEqual({ hair: "mohawk", hairColor: "#ff85b3" });
});

test("errorCopy maps relay codes and network failures", () => {
  expect(errorCopy(new ApiError(404, "unknown_code"))).toBe("no one has that code");
  expect(errorCopy(new ApiError(400, "own_code"))).toBe("that's your code");
  expect(errorCopy(new ApiError(409, "already_friends"))).toBe("you're already friends");
  expect(errorCopy(new ApiError(400, "bad_profile"))).toBe("something went wrong");
  expect(errorCopy(new TypeError("Network request failed"))).toBe("couldn't reach Ping");
  expect(errorCopy(new Error("fetch failed: Unable to resolve host"))).toBe("couldn't reach Ping");
  expect(errorCopy(new Error("boom"))).toBe("something went wrong");
});

test("profilePatch includes the sound only when it changed", () => {
  const before = { name: "Mia", color: "#ff6b4a", eyes: "dots" as const, shape: "round" as const, sound: { v: 1 as const, voice: "bell" as const, motif: "up" as const, pitch: "low" as const } };
  expect(profilePatch(before, { ...before, sound: { ...before.sound } })).toEqual({});
  expect(profilePatch(before, { ...before, sound: { ...before.sound, pitch: "high" } })).toEqual({ sound: { ...before.sound, pitch: "high" } });
  const { sound: _, ...noSound } = before;
  expect(profilePatch(before, noSound)).toEqual({});
});
