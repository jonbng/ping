import type { EyeId, Harmonic } from "./catalog";

export type EyePart =
  | { kind: "circle"; cx: number; cy: number; r: number; fill: string }
  | { kind: "ellipse"; cx: number; cy: number; rx: number; ry: number; fill: string }
  | { kind: "capsule"; x: number; y: number; w: number; h: number; rotate: number; fill: string }
  | { kind: "stroke"; d: string; width: number; color: string };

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
