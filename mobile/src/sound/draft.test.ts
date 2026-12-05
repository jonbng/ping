import { expect, test } from "bun:test";
import type { Avatar } from "../blob/catalog";
import { defaultSound } from "./catalog";
import { draftSound, pickSound } from "./draft";

const blob: Avatar = { color: "#ff6b4a", eyes: "dots", shape: "round" };

test("the draft follows the blob until the first pick", () => {
  expect(draftSound(null, blob)).toEqual(defaultSound(blob.color, blob.eyes, blob.shape));
  const other: Avatar = { color: "#2b2c31", eyes: "sleepy", shape: "cloud" };
  expect(draftSound(null, other)).toEqual({ v: 1, voice: "hum", motif: "fall", pitch: "low" });
});

test("a pick keeps the rest of the draft and then stops following the blob", () => {
  const picked = pickSound(null, blob, { pitch: "high" });
  expect(picked).toEqual({ v: 1, voice: "marimba", motif: "knock", pitch: "high" });
  const other: Avatar = { color: "#2b2c31", eyes: "sleepy", shape: "cloud" };
  expect(draftSound(picked, other)).toEqual(picked);
  expect(pickSound(picked, other, { voice: "bell" })).toEqual({ v: 1, voice: "bell", motif: "knock", pitch: "high" });
});
