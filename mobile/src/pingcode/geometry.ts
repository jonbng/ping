// A Ping code's layout, shared by the drawing (PingCode.tsx), the reader (read.ts) and the tests.
//
// Code units, centred on your blob: three rings of sound-wave arcs (the bits), a closed outer ring the reader
// finds first, and one dot above it that says which way is up. Angles are measured from the top, clockwise.
//
//            ·            <- DOT: orientation
//        ( ======= )      <- OUTER: finder ring, always closed
//       (  ─  ── ─  )     <- RINGS[2]: 20 slots
//        ( ──  ─ ─ )      <- RINGS[1]: 16 slots
//         (─ ── ─ )       <- RINGS[0]: 12 slots
//           (blob)
import { BITS } from "./code";

export const STROKE = 9;
export const RINGS = [
  { r: 52, n: 12 },
  { r: 66, n: 16 },
  { r: 80, n: 20 },
] as const;
export const OUTER = { r: 95, w: 7 };
export const DOT = { r: 111, size: 6.5 };
/** Everything the reader needs lies inside this radius. */
export const EXTENT = DOT.r + DOT.size;
/** The blank band between the last ring of arcs and the outer ring: the reader's "white". */
export const GAP_R = (RINGS[2].r + STROKE / 2 + OUTER.r - OUTER.w / 2) / 2;
/** Your blob sits inside this radius (its size in code units, as drawn). */
export const BLOB_SIZE = 86;
/** A run's ends stop this far (code units of arc) short of its slot edges, so neighbouring runs stay apart. */
const PAD = 3;

if (RINGS.reduce((n, r) => n + r.n, 0) !== BITS) throw new Error("ring slots must hold exactly BITS bits");

/** The ring and slot of each bit, in order. */
export const SLOTS: readonly { ring: number; slot: number }[] = RINGS.flatMap((ring, k) =>
  Array.from({ length: ring.n }, (_, slot) => ({ ring: k, slot })),
);

/** The centre angle (radians from the top, clockwise) of a slot. */
export function slotAngle(ring: number, slot: number): number {
  return ((slot + 0.5) / RINGS[ring].n) * Math.PI * 2;
}

/** A code point (radius, angle from the top clockwise) in screen-style x/y (y down). */
export function polar(r: number, a: number): [number, number] {
  return [r * Math.sin(a), -r * Math.cos(a)];
}

export type Run = {
  ring: number;
  /** Start / end angles, radians from the top clockwise, for the arc's centre line (caps extend past). */
  from: number;
  to: number;
};

/** The arcs to draw: each stretch of set slots in a ring becomes one arc (wrapping past the top). */
export function arcRuns(bits: readonly boolean[]): Run[] {
  const out: Run[] = [];
  let base = 0;
  RINGS.forEach((ring, k) => {
    const on = (j: number) => bits[base + (((j % ring.n) + ring.n) % ring.n)];
    const step = (Math.PI * 2) / ring.n;
    const inset = (PAD + STROKE / 2) / ring.r; // keep the round cap inside the slot
    if (Array.from({ length: ring.n }, (_, j) => on(j)).every(Boolean)) {
      out.push({ ring: k, from: 0, to: Math.PI * 2 });
    } else {
      for (let j = 0; j < ring.n; j++) {
        if (!on(j) || on(j - 1)) continue; // start of a run
        let end = j;
        while (on(end + 1)) end++;
        out.push({ ring: k, from: j * step + inset, to: (end + 1) * step - inset });
      }
    }
    base += ring.n;
  });
  return out;
}

const INK: [number, number, number] = [29, 30, 34];
/** Most ink the reader asks for (255 − min channel ≥ 135): pale blob colors are deepened toward ink. */
const MAX_MIN_CHANNEL = 120;

/** The color to draw a code in: your blob color, deepened just enough for a camera to read it. */
export function codeInk(hex: string): string {
  const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  if (rgb.some(Number.isNaN)) return "#1d1e22";
  const lo = Math.min(...rgb);
  const t = lo <= MAX_MIN_CHANNEL ? 0 : (lo - MAX_MIN_CHANNEL) / (lo - INK[rgb.indexOf(lo)]);
  return "#" + rgb.map((v, i) => Math.round(v + (INK[i] - v) * t).toString(16).padStart(2, "0")).join("");
}
