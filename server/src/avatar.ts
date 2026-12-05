// Avatar catalog (colors, eyes, shapes, hair) and profile validation.
export const COLORS = ["#ff6b4a", "#ffb547", "#b9dd55", "#3ccf9e", "#4aa8ff", "#7b6cff", "#ff6fa8", "#c9b39a", "#2b2c31"] as const;
export const EYES = ["dots", "ovals", "tilted", "wide", "sleepy", "happy", "odd", "cyclops"] as const;
export const SHAPES = ["round", "pebble", "bean", "cloud", "drop", "lump"] as const;
export const HAIRCUTS = [
  "bald", "buzz", "fringe", "bowl", "side", "ponytail", "tuft", "cowlick",
  "mohawk", "spiky", "afro", "puffs", "bun", "long",
] as const;
/** Hair's own palette — independent of the blob's body color. */
export const HAIR_COLORS = [
  "#2b2422", "#5c3a26", "#8f6a45", "#c96a2d", "#d9a441", "#f2e7c9",
  "#c7c9cf", "#ff85b3", "#8f6bff", "#3f8ae0", "#35c2a0", "#e0554f",
] as const;
/** What a profile without hair gets: the pre-haircut look, and a plain brown if they later pick a cut. */
export const DEFAULT_HAIR = "bald";
export const DEFAULT_HAIR_COLOR = "#5c3a26";

// Sound IDs (spec 2026-12-05-sound-ids-design.md §6): a recipe the phone synthesizes.
export const VOICES = ["marimba", "pluck", "bell", "whistle", "hum", "wood"] as const;
export const MOTIFS = ["up", "down", "updown", "downup", "knock", "triple", "climb", "fall"] as const;
export const PITCHES = ["low", "mid", "high"] as const;
export type Sound = { v: 1; voice: string; motif: string; pitch: string };

/** Avatar fields; `sound` and hair are optional on input (defaults are derived). */
export type Profile = {
  name: string;
  color: string;
  eyes: string;
  shape: string;
  hair?: string;
  hairColor?: string;
  sound?: Sound;
};
type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const MAX_NAME = 16;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

function checkName(v: unknown): Result<string> {
  if (typeof v !== "string") return { ok: false, error: "name must be a string" };
  const name = v.trim();
  const len = [...name].length;
  if (len < 1 || len > MAX_NAME) return { ok: false, error: `name must be 1-${MAX_NAME} characters` };
  if (CONTROL.test(name)) return { ok: false, error: "name has control characters" };
  return { ok: true, value: name };
}

function checkOne(field: "color" | "eyes" | "shape" | "hair" | "hairColor", v: unknown): Result<string> {
  const allowed: readonly string[] =
    field === "color"
      ? COLORS
      : field === "eyes"
        ? EYES
        : field === "shape"
          ? SHAPES
          : field === "hair"
            ? HAIRCUTS
            : HAIR_COLORS;
  if (typeof v !== "string" || !allowed.includes(v)) return { ok: false, error: `unknown ${field}` };
  return { ok: true, value: v };
}

/** A sound recipe, given as an object or its JSON. Unknown keys are dropped. */
export function checkSound(input: unknown): Result<Sound> {
  let v = input;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return { ok: false, error: "sound is not JSON" };
    }
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return { ok: false, error: "sound must be an object" };
  const o = v as Record<string, unknown>;
  if (o.v !== 1) return { ok: false, error: "unknown sound version" };
  const pick = (allowed: readonly string[], x: unknown) => (typeof x === "string" && allowed.includes(x) ? x : undefined);
  const voice = pick(VOICES, o.voice), motif = pick(MOTIFS, o.motif), pitch = pick(PITCHES, o.pitch);
  if (!voice || !motif || !pitch) return { ok: false, error: "unknown sound" };
  return { ok: true, value: { v: 1, voice, motif, pitch } };
}

/** The canonical stored form: keys always in this order. */
export function soundJson(s: Sound): string {
  return JSON.stringify({ v: s.v, voice: s.voice, motif: s.motif, pitch: s.pitch });
}

const VOICE_FOR_SHAPE: Record<string, string> = {
  round: "marimba", pebble: "wood", bean: "pluck", cloud: "hum", drop: "bell", lump: "whistle",
};
const MOTIF_FOR_EYES: Record<string, string> = {
  dots: "knock", ovals: "updown", tilted: "up", wide: "triple", sleepy: "fall", happy: "climb", odd: "downup", cyclops: "down",
};

/** WCAG relative luminance of a #rrggbb color, 0–1. */
function luminance(hex: string): number {
  const ch = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5);
}

/** Everyone's first sound, from their blob: shape → voice, eyes → motif, a dark or light color → low or high. */
export function defaultSound(color: string, eyes: string, shape: string): Sound {
  const l = /^#[0-9a-f]{6}$/i.test(color) ? luminance(color) : 0.4;
  return {
    v: 1,
    voice: VOICE_FOR_SHAPE[shape] ?? "marimba",
    motif: MOTIF_FOR_EYES[eyes] ?? "updown",
    pitch: l < 0.3 ? "low" : l > 0.5 ? "high" : "mid",
  };
}

export function validateProfilePatch(input: unknown): Result<Partial<Profile>> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return { ok: false, error: "profile must be an object" };
  const src = input as Record<string, unknown>;
  const out: Partial<Profile> = {};
  if ("name" in src) {
    const r = checkName(src.name);
    if (!r.ok) return r;
    out.name = r.value;
  }
  for (const f of ["color", "eyes", "shape", "hair", "hairColor"] as const) {
    if (!(f in src)) continue;
    const r = checkOne(f, src[f]);
    if (!r.ok) return r;
    out[f] = r.value;
  }
  if ("sound" in src) {
    const r = checkSound(src.sound);
    if (!r.ok) return r;
    out.sound = r.value;
  }
  return { ok: true, value: out };
}

export function validateProfile(input: unknown): Result<Profile> {
  const r = validateProfilePatch(input);
  if (!r.ok) return r;
  for (const f of ["name", "color", "eyes", "shape"] as const) if (r.value[f] === undefined) return { ok: false, error: `missing ${f}` };
  return { ok: true, value: r.value as Profile };
}
