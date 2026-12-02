// Sound IDs (spec 2026-12-02-sound-ids-design.md §6): a recipe the walkie service synthesizes. The lists match the
// relay (server/src/avatar.ts) and the Kotlin synth (checked against its sound-catalog.json fixture).

export const VOICES = ["marimba", "pluck", "bell", "whistle", "hum", "wood"] as const;
export const MOTIFS = ["up", "down", "updown", "downup", "knock", "triple", "climb", "fall"] as const;
export const PITCHES = ["low", "mid", "high"] as const;

export type VoiceId = (typeof VOICES)[number];
export type MotifId = (typeof MOTIFS)[number];
export type PitchId = (typeof PITCHES)[number];
export type Sound = { v: 1; voice: VoiceId; motif: MotifId; pitch: PitchId };

/** The canonical JSON the walkie service takes (same key order as the relay stores). */
export function soundJson(s: Sound): string {
  return JSON.stringify({ v: s.v, voice: s.voice, motif: s.motif, pitch: s.pitch });
}

export function sameSound(a: Sound | undefined, b: Sound | undefined): boolean {
  return !!a && !!b && a.voice === b.voice && a.motif === b.motif && a.pitch === b.pitch && a.v === b.v;
}

/** A sound from the relay, or undefined if this build doesn't know it (a newer version or preset). */
export function asSound(x: unknown): Sound | undefined {
  if (typeof x !== "object" || x === null) return undefined;
  const o = x as Record<string, unknown>;
  const ok =
    o.v === 1 &&
    (VOICES as readonly unknown[]).includes(o.voice) &&
    (MOTIFS as readonly unknown[]).includes(o.motif) &&
    (PITCHES as readonly unknown[]).includes(o.pitch);
  return ok ? { v: 1, voice: o.voice as VoiceId, motif: o.motif as MotifId, pitch: o.pitch as PitchId } : undefined;
}

const VOICE_FOR_SHAPE: Record<string, VoiceId> = {
  round: "marimba", pebble: "wood", bean: "pluck", cloud: "hum", drop: "bell", lump: "whistle",
};
const MOTIF_FOR_EYES: Record<string, MotifId> = {
  dots: "knock", ovals: "updown", tilted: "up", wide: "triple", sleepy: "fall", happy: "climb", odd: "downup", cyclops: "down",
};

function luminance(hex: string): number {
  const ch = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5);
}

/** Everyone's first sound, from their blob. Mirrors the relay's defaultSound exactly. */
export function defaultSound(color: string, eyes: string, shape: string): Sound {
  const l = /^#[0-9a-f]{6}$/i.test(color) ? luminance(color) : 0.4;
  return {
    v: 1,
    voice: VOICE_FOR_SHAPE[shape] ?? "marimba",
    motif: MOTIF_FOR_EYES[eyes] ?? "updown",
    pitch: l < 0.3 ? "low" : l > 0.5 ? "high" : "mid",
  };
}

export const VOICE_LABELS: Record<VoiceId, string> = {
  marimba: "marimba", pluck: "pluck", bell: "bell", whistle: "whistle", hum: "hum", wood: "wood",
};

/** Each motif's notes as pentatonic steps, for drawing its little contour (matches MOTIF_NOTES in SoundId.kt). */
export const MOTIF_STEPS: Record<MotifId, number[]> = {
  up: [0, 3],
  down: [3, 0],
  updown: [0, 3, 1],
  downup: [3, 0, 2],
  knock: [0, 0],
  triple: [2, 2, 2],
  climb: [0, 1, 2, 4],
  fall: [4, 2, 1, 0],
};
