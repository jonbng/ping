// Pure breathe/blink math (worklets; also run under bun tests).

export const BREATHE_S = 5; // scale 1 → 1.018 → 1
export const BREATHE_AMP = 0.018;
export const BLINK_EVERY_S = 7;
export const BLINK_AT_S = 0.97 * BLINK_EVERY_S; // the prototype's keyframe: closed at 97%
export const BLINK_HALF_S = 0.06; // ~120 ms closed-and-open
export const BLINK_MIN = 0.08;
export const WOBBLE_MIN = 0.02;
/** Loudness at which breathing has fully faded out. */
export const BREATHE_FADE_LEVEL = 0.05;
export const SQUEEZE_MAX = 0.06;

const mod = (x: number, p: number): number => {
  "worklet";
  return ((x % p) + p) % p;
};

const clamp01 = (x: number): number => {
  "worklet";
  return Math.min(1, Math.max(0, x));
};

/** Body scale: breathing faded out by loudness (no hard step), times the squeeze. */
export function bodyScale(t: number, phase: number, level: number, squeeze: number): number {
  "worklet";
  const u = mod(t + phase, BREATHE_S) / BREATHE_S;
  const breathe = (BREATHE_AMP * (1 - Math.cos(2 * Math.PI * u))) / 2;
  const bw = clamp01(1 - level / BREATHE_FADE_LEVEL);
  return (1 + bw * breathe) * (1 - SQUEEZE_MAX * clamp01(squeeze));
}

/** Eyes' scaleY: 1, dipping linearly to 0.08 and back over ~120 ms once per 7 s. */
export function blinkScaleY(t: number, phase: number): number {
  "worklet";
  const lt = mod(t + phase, BLINK_EVERY_S);
  const k = Math.max(0, 1 - Math.abs(lt - BLINK_AT_S) / BLINK_HALF_S);
  return 1 - (1 - BLINK_MIN) * k;
}
