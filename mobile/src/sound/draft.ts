// The sound being made (sound IDs spec §5.1). Until you pick something it follows your blob's default, so
// changing the blob after a look at the sound step still gives the matching default.
import type { Avatar } from "../blob/catalog";
import { defaultSound, type Sound } from "./catalog";

export function draftSound(picked: Sound | null, blob: Avatar): Sound {
  return picked ?? defaultSound(blob.color, blob.eyes, blob.shape);
}

/** The draft after picking a voice, motif or pitch: from here on it no longer follows the blob. */
export function pickSound(picked: Sound | null, blob: Avatar, patch: Partial<Omit<Sound, "v">>): Sound {
  return { ...draftSound(picked, blob), ...patch };
}
