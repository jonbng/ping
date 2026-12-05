export const COLORS = [
  "#ff6b4a",
  "#ffb547",
  "#b9dd55",
  "#3ccf9e",
  "#4aa8ff",
  "#7b6cff",
  "#ff6fa8",
  "#c9b39a",
  "#2b2c31",
] as const;

export const EYES = [
  "dots",
  "ovals",
  "tilted",
  "wide",
  "sleepy",
  "happy",
  "odd",
  "cyclops",
] as const;

export type EyeId = (typeof EYES)[number];

export type Harmonic = [k: number, amp: number, phase: number];

export type ShapeId = "round" | "pebble" | "bean" | "cloud" | "drop" | "lump";

export const SHAPES: Record<ShapeId, Harmonic[]> = {
  round: [[3, 0.015, 0]],
  pebble: [[2, 0.08, 0.3], [3, 0.025, 1.2]],
  bean: [[2, 0.1, 0], [3, 0.055, 1.57]],
  cloud: [[6, 0.045, 0], [2, 0.035, 0.6]],
  drop: [[1, 0.09, -1.57], [2, 0.035, 0], [3, 0.02, 0.8]],
  lump: [[2, 0.06, 0.9], [3, 0.06, 2.1], [5, 0.022, 0.3]],
};

// Hair. The cut is the shape, the color its own picker — separate from the blob's body color.
export const HAIRCUTS = [
  "bald",
  "buzz",
  "fringe",
  "bowl",
  "side",
  "ponytail",
  "tuft",
  "cowlick",
  "mohawk",
  "spiky",
  "afro",
  "puffs",
  "bun",
  "long",
] as const;

export type HaircutId = (typeof HAIRCUTS)[number];

export const HAIR_COLORS = [
  "#2b2422",
  "#5c3a26",
  "#8f6a45",
  "#c96a2d",
  "#d9a441",
  "#f2e7c9",
  "#c7c9cf",
  "#ff85b3",
  "#8f6bff",
  "#3f8ae0",
  "#35c2a0",
  "#e0554f",
] as const;

export type Avatar = { color: string; eyes: EyeId; shape: ShapeId; hair?: HaircutId; hairColor?: string };
