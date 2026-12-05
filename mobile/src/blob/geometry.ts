import type { EyeId, HaircutId, Harmonic } from "./catalog";

export type EyePart =
  | { kind: "circle"; cx: number; cy: number; r: number; fill: string }
  | { kind: "ellipse"; cx: number; cy: number; rx: number; ry: number; fill: string }
  | { kind: "capsule"; x: number; y: number; w: number; h: number; rotate: number; fill: string }
  | { kind: "stroke"; d: string; width: number; color: string };

export type HairPart =
  | { kind: "fill"; d: string; color: string }
  | { kind: "stroke"; d: string; width: number; color: string }
  | { kind: "circle"; cx: number; cy: number; r: number; color: string };

/** Hair in three layers: behind the body, a cap clipped to its outline, and pieces drawn on top. */
export type Hair = { back: HairPart[]; cap: HairPart[]; front: HairPart[] };

/** Closed 36-point Catmull-Rom outline in a 100x100 box. Runs on the UI thread. */
export function shapePath(h: Harmonic[], t: number = 0, wobble: number = 0): string {
  "worklet";
  const N = 36;
  const pts: number[][] = [];
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2;
    let r = 1;
    for (let j = 0; j < h.length; j++) r += h[j][1] * Math.cos(h[j][0] * a + h[j][2]);
    if (wobble) {
      r +=
        wobble *
        (0.045 * Math.sin(4 * a + t * 7) +
          0.03 * Math.sin(3 * a - t * 5) +
          0.02 * Math.sin(7 * a + t * 9));
    }
    pts.push([50 + 40 * r * Math.cos(a), 52 + 40 * r * Math.sin(a)]);
  }
  let d = `M${pts[0][0].toFixed(2)} ${pts[0][1].toFixed(2)}`;
  for (let i = 0; i < N; i++) {
    const p0 = pts[(i - 1 + N) % N];
    const p1 = pts[i];
    const p2 = pts[(i + 1) % N];
    const p3 = pts[(i + 2) % N];
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    const c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    const c2y = p2[1] - (p3[1] - p1[1]) / 6;
    d += `C${c1x.toFixed(2)} ${c1y.toFixed(2)} ${c2x.toFixed(2)} ${c2y.toFixed(2)} ${p2[0].toFixed(2)} ${p2[1].toFixed(2)}`;
  }
  return d + "Z";
}

const DARK = "#1d1e22";
const WHITE = "#ffffff";

export function eyeParts(eyes: EyeId, ink: string): EyePart[] {
  const c = (cx: number, cy: number, r: number, fill: string): EyePart => ({ kind: "circle", cx, cy, r, fill });
  const cap = (x: number, y: number): EyePart => ({
    kind: "capsule", x, y, w: 7, h: 15, rotate: -14, fill: ink,
  });
  switch (eyes) {
    case "dots":
      return [c(41, 47, 4, ink), c(59, 47, 4, ink)];
    case "ovals":
      return [
        { kind: "ellipse", cx: 41, cy: 46, rx: 3.6, ry: 6.2, fill: ink },
        { kind: "ellipse", cx: 59, cy: 46, rx: 3.6, ry: 6.2, fill: ink },
      ];
    case "tilted":
      return [cap(37.5, 39), cap(55.5, 39)];
    case "wide":
      return [c(39, 46, 7.5, WHITE), c(61, 46, 7.5, WHITE), c(40.5, 47, 3.4, DARK), c(62.5, 47, 3.4, DARK)];
    case "sleepy":
      return [{ kind: "stroke", d: "M35 47q6 4.5 12 0M53 47q6 4.5 12 0", width: 3, color: ink }];
    case "happy":
      return [{ kind: "stroke", d: "M35 49q6-6 12 0M53 49q6-6 12 0", width: 3, color: ink }];
    case "odd":
      return [c(40, 46, 6, ink), c(60, 48, 3, ink)];
    case "cyclops":
      return [c(50, 45, 8.5, WHITE), c(51.5, 46, 4, DARK)];
  }
}

const hex2rgb = (h: string): number[] => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

export function lighten(hex: string, t: number): string {
  return "#" + hex2rgb(hex).map((v) => Math.round(v + (255 - v) * t).toString(16).padStart(2, "0")).join("");
}

export function inkFor(color: string): "#ffffff" | "#1d1e22" {
  const [r, g, b] = hex2rgb(color);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5 ? WHITE : DARK;
}

// ---- Hair ----
// All geometry lives in the same 100x100 box as the body (centre 50,52, radius ~40, eyes at
// y≈39–49). Caps are wide bands clipped to the blob's outline, so one haircut fits every shape.

const NO_HAIR: Hair = { back: [], cap: [], front: [] };

/** A point on a circle around the blob's centre, as an SVG coordinate pair. */
function polar(deg: number, r: number): string {
  const a = (deg * Math.PI) / 180;
  return `${(50 + r * Math.cos(a)).toFixed(1)} ${(52 + r * Math.sin(a)).toFixed(1)}`;
}

/** One closed triangle per degree: a base on the inner circle, a tip on the outer one. */
function spikes(degrees: number[], baseR: number, tipR: number): string {
  let d = "";
  for (const t of degrees) d += `M${polar(t - 9, baseR)}L${polar(t, tipR)}L${polar(t + 9, baseR)}Z`;
  return d;
}

/** Fills everything above y — clipped to the blob it hugs the outline like a cap of hair. */
const capAbove = (y: number) => `M0 ${y}H100V0H0Z`;

/**
 * The parts of a haircut. Unknown or missing ids draw nothing, so friends made before
 * haircuts (or listed by a stale relay) keep their old look.
 */
export function hairParts(hair: HaircutId | undefined, color: string | undefined): Hair {
  if (!hair || hair === "bald") return NO_HAIR;
  const c = color ?? "#2b2422";
  const fill = (d: string): HairPart => ({ kind: "fill", d, color: c });
  const stroke = (d: string): HairPart => ({ kind: "stroke", d, width: 2.4, color: c });
  const orb = (cx: number, cy: number, r: number): HairPart => ({ kind: "circle", cx, cy, r, color: c });
  switch (hair) {
    case "buzz": // a close cap, edge at the hairline
      return { ...NO_HAIR, cap: [fill(capAbove(27))] };
    case "fringe": // bangs, a scalloped edge over the forehead
      return { ...NO_HAIR, cap: [fill("M0 0H100V30Q88 40 76 31Q64 42 52 31Q40 42 28 31Q16 40 0 30Z")] };
    case "bowl": // a dome wider than the head, straight fringe
      return { ...NO_HAIR, front: [fill("M10 38Q10 10 50 6Q90 10 90 38Z")] };
    case "side": // swept: thin on the left, thick on the right
      return { ...NO_HAIR, cap: [fill("M0 0H100V38L0 27Z")] };
    case "ponytail": // pulled back, a tail hanging down the right
      return { ...NO_HAIR, cap: [fill(capAbove(20))], front: [orb(84, 25, 9.5), orb(87, 41, 6.5)] };
    case "tuft": // one little curl sprouting from the top
      return { ...NO_HAIR, front: [fill("M45 22Q41 8 50 4Q59 2 61 9Q62 14 54 13Q48 12 51 22Z")] };
    case "cowlick": // stray strands that won't lie flat
      return {
        ...NO_HAIR,
        front: [stroke("M46 16Q43 8 38 4"), stroke("M50 14Q50 6 46 2"), stroke("M54 16Q58 8 62 5")],
      };
    case "mohawk": // a crest of three spikes, centre of the head
      return { ...NO_HAIR, front: [fill("M36 26L41 5L46 26L50 1L54 26L59 5L64 26Q50 20 36 26Z")] };
    case "spiky": // spikes all the way around the top half
      return { ...NO_HAIR, front: [fill(spikes([-180, -144, -108, -72, -36, 0], 33, 45))] };
    case "afro": // a big halo behind the head, hairline in front
      return { ...NO_HAIR, back: [orb(50, 22, 33)], cap: [fill(capAbove(16))] };
    case "puffs": // two buns above the sides
      return { ...NO_HAIR, front: [orb(27, 15, 10.5), orb(73, 15, 10.5)] };
    case "bun": // a top knot
      return { ...NO_HAIR, cap: [fill(capAbove(16))], front: [orb(50, 3, 9.5)] };
    case "long": // a curtain behind, falling past the shoulders
      return {
        ...NO_HAIR,
        back: [fill("M6 40Q6 10 50 8Q94 10 94 40L94 74Q94 86 82 86L18 86Q6 86 6 74Z")],
        cap: [fill(capAbove(18))],
      };
  }
}
