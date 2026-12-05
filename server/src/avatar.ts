// Avatar catalog (colors, eyes, shapes) and profile validation.
export const COLORS = ["#ff6b4a", "#ffb547", "#b9dd55", "#3ccf9e", "#4aa8ff", "#7b6cff", "#ff6fa8", "#c9b39a", "#2b2c31"] as const;
export const EYES = ["dots", "ovals", "tilted", "wide", "sleepy", "happy", "odd", "cyclops"] as const;
export const SHAPES = ["round", "pebble", "bean", "cloud", "drop", "lump"] as const;

export type Profile = { name: string; color: string; eyes: string; shape: string };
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

function checkOne(field: "color" | "eyes" | "shape", v: unknown): Result<string> {
  const allowed: readonly string[] = field === "color" ? COLORS : field === "eyes" ? EYES : SHAPES;
  if (typeof v !== "string" || !allowed.includes(v)) return { ok: false, error: `unknown ${field}` };
  return { ok: true, value: v };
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
  for (const f of ["color", "eyes", "shape"] as const) {
    if (!(f in src)) continue;
    const r = checkOne(f, src[f]);
    if (!r.ok) return r;
    out[f] = r.value;
  }
  return { ok: true, value: out };
}

export function validateProfile(input: unknown): Result<Profile> {
  const r = validateProfilePatch(input);
  if (!r.ok) return r;
  for (const f of ["name", "color", "eyes", "shape"] as const) if (r.value[f] === undefined) return { ok: false, error: `missing ${f}` };
  return { ok: true, value: r.value as Profile };
}
