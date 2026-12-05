// Pure helpers for the name / blob-maker / add-friend states (unit-tested under bun).
import { ApiError, isNetworkError, type Profile } from "../api/client";
import { sameSound } from "../sound/catalog";

export const NAME_MAX = 16;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** The name as the relay will store it (trimmed, 1–16 code points, no control chars), or null. */
export function cleanName(raw: string): string | null {
  const name = raw.trim();
  const len = [...name].length;
  if (len < 1 || len > NAME_MAX || CONTROL.test(name)) return null;
  return name;
}

/** A friend code worth sending: anything non-blank (the relay normalizes case, spaces and dashes). */
export function cleanCode(raw: string): string | null {
  const code = raw.trim();
  return code ? code : null;
}

/** Only the fields that differ, for PATCH /me. */
export function profilePatch(before: Profile, after: Profile): Partial<Profile> {
  const out: Partial<Profile> = {};
  if (before.name !== after.name) out.name = after.name;
  if (before.color !== after.color) out.color = after.color;
  if (before.eyes !== after.eyes) out.eyes = after.eyes;
  if (before.shape !== after.shape) out.shape = after.shape;
  if (before.hair !== after.hair) out.hair = after.hair;
  if (before.hairColor !== after.hairColor) out.hairColor = after.hairColor;
  if (after.sound && !sameSound(before.sound, after.sound)) out.sound = after.sound;
  return out;
}

const COPY: Record<string, string> = {
  unknown_code: "no one has that code",
  own_code: "that's your code",
  already_friends: "you're already friends",
};

/** The pill for a failed request: the relay's known codes, "couldn't reach Ping" for network failures. */
export function errorCopy(e: unknown): string {
  if (e instanceof ApiError) return COPY[e.code] ?? "something went wrong";
  if (isNetworkError(e)) return "couldn't reach Ping";
  return "something went wrong";
}
