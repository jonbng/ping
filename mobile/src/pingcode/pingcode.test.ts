import { expect, test } from "bun:test";
import { WORDS as RELAY_WORDS } from "../../../server/src/codes";
import { BITS, decodeBits, decodeSoft, encodeCode, parseCode } from "./code";
import { arcRuns, codeInk, DOT, OUTER, polar, RINGS, STROKE, type Run } from "./geometry";
import { readCode } from "./read";
import { WORDS } from "./words";

test("the word list matches the relay's, in order", () => {
  expect([...WORDS]).toEqual([...RELAY_WORDS]);
  expect(WORDS.length).toBeLessThanOrEqual(512); // 9 bits per word
});

test("encode → decode round-trips every word in both places and every number", () => {
  for (let i = 0; i < WORDS.length; i++) {
    const code = `${WORDS[i].toUpperCase()}-${WORDS[(i * 7) % WORDS.length].toUpperCase()}-${10 + (i % 90)}`;
    const bits = encodeCode(code)!;
    expect(bits).toHaveLength(BITS);
    expect(decodeBits(bits)).toBe(code);
  }
});

test("parseCode ignores case and separators, rejects strangers", () => {
  expect(parseCode("fog moss 27")).toEqual({ a: 0, b: 1, n: 27 });
  expect(parseCode("FOG-MOSS-27")).toEqual({ a: 0, b: 1, n: 27 });
  expect(parseCode("FOG-NOTAWORD-27")).toBeNull();
  expect(parseCode("FOG-MOSS-7")).toBeNull();
  expect(encodeCode("hello")).toBeNull();
});

test("a flipped bit fails the CRC; soft decoding fixes the unsure ones", () => {
  const bits = encodeCode("OTTER-PEAR-42")!;
  for (let i = 0; i < BITS; i++) {
    const bad = bits.slice();
    bad[i] = !bad[i];
    expect(decodeBits(bad)).toBeNull();
  }
  const values = bits.map((b) => (b ? 0.9 : 0.1));
  values[3] = bits[3] ? 0.45 : 0.55; // read wrong, but unsure
  values[30] = bits[30] ? 0.4 : 0.6;
  expect(decodeSoft(values)).toBe("OTTER-PEAR-42");
});

test("random soft readings almost never pass", () => {
  let s = 7;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  let passed = 0;
  for (let i = 0; i < 3000; i++) if (decodeSoft(Array.from({ length: BITS }, rnd))) passed++;
  expect(passed).toBeLessThan(3);
});

test("every ring has runs and gaps for typical codes", () => {
  const runs = arcRuns(encodeCode("FOG-MOSS-27")!);
  for (let k = 0; k < RINGS.length; k++) expect(runs.some((r) => r.ring === k)).toBe(true);
});

// ---- synthetic camera frames ----

type Scene = {
  code: string;
  size: number; // frame side, px
  radius: number; // the code's outer extent in px
  rot: number; // radians
  tilt: number; // radians about the x axis (the phone held at a slant)
  dx?: number;
  dy?: number;
  blur?: number;
  noise?: number;
  glare?: number; // 0..1, a bright wash from one corner
  color?: [number, number, number];
  bezel?: boolean;
  seed?: number;
};

function inCode(x: number, y: number, runs: Run[]): "ink" | "blob" | null {
  const r = Math.hypot(x, y);
  let a = Math.atan2(x, -y);
  if (a < 0) a += Math.PI * 2;
  if (Math.abs(r - OUTER.r) <= OUTER.w / 2) return "ink";
  const [dx, dy] = polar(DOT.r, 0);
  if (Math.hypot(x - dx, y - dy) <= DOT.size) return "ink";
  if (r < 40) return "blob";
  for (const run of runs) {
    const R = RINGS[run.ring].r;
    const within = run.from <= a && a <= run.to;
    if (within && Math.abs(r - R) <= STROKE / 2) return "ink";
    for (const e of [run.from, run.to]) {
      const [ex, ey] = polar(R, e);
      if (Math.hypot(x - ex, y - ey) <= STROKE / 2) return "ink";
    }
  }
  return null;
}

function render(s: Scene): { data: Uint8Array; width: number; height: number } {
  const runs = arcRuns(encodeCode(s.code)!);
  const W = s.size;
  const scale = s.radius / (DOT.r + DOT.size);
  const ink = s.color ?? [255, 107, 74];
  const bg = [246, 245, 242];
  let seed = s.seed ?? 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const img = new Float32Array(W * W * 3);
  const f = W * 1.2; // focal length
  const D = f; // distance: code plane at depth f looks unscaled
  const cos = Math.cos(s.tilt);
  const sin = Math.sin(s.tilt);
  for (let py = 0; py < W; py++)
    for (let px = 0; px < W; px++) {
      let acc = [0, 0, 0];
      for (const [ox, oy] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) {
        // Ray through the pixel, hits the plane tilted about the x axis at depth D.
        const u = px + ox - W / 2 - (s.dx ?? 0);
        const v = py + oy - W / 2 - (s.dy ?? 0);
        // Plane point (X, Y) → camera (X, Y·cos, D + Y·sin) → pixel (f·X/z, f·Y·cos/z). Invert:
        const Y = (v * D) / (f * cos - v * sin);
        const X = (u * (D + Y * sin)) / f;
        const cx = X / scale;
        const cy = Y / scale;
        const xr = cx * Math.cos(-s.rot) - cy * Math.sin(-s.rot);
        const yr = cx * Math.sin(-s.rot) + cy * Math.cos(-s.rot);
        let c = bg;
        if (s.bezel && (Math.abs(cx) > 150 || Math.abs(cy) > 190)) c = [20, 20, 22];
        else {
          const hit = inCode(xr, yr, runs);
          if (hit === "ink") c = ink;
          if (hit === "blob") c = [60, 207, 158];
        }
        acc = acc.map((a, i) => a + c[i] / 4);
      }
      const g = (s.glare ?? 0) * Math.max(0, 1 - Math.hypot(px, py) / W) * 200;
      for (let i = 0; i < 3; i++) img[(py * W + px) * 3 + i] = acc[i] + g + (rnd() - 0.5) * 2 * (s.noise ?? 0);
    }
  // Box blur, radius s.blur, a few passes.
  const r = s.blur ?? 0;
  for (let pass = 0; pass < (r ? 2 : 0); pass++) {
    const tmp = new Float32Array(img.length);
    for (let y = 0; y < W; y++)
      for (let x = 0; x < W; x++)
        for (let ch = 0; ch < 3; ch++) {
          let sum = 0;
          let n = 0;
          for (let k = -r; k <= r; k++) {
            const xx = Math.min(W - 1, Math.max(0, x + k));
            sum += img[(y * W + xx) * 3 + ch];
            n++;
          }
          tmp[(y * W + x) * 3 + ch] = sum / n;
        }
    for (let y = 0; y < W; y++)
      for (let x = 0; x < W; x++)
        for (let ch = 0; ch < 3; ch++) {
          let sum = 0;
          let n = 0;
          for (let k = -r; k <= r; k++) {
            const yy = Math.min(W - 1, Math.max(0, y + k));
            sum += tmp[(yy * W + x) * 3 + ch];
            n++;
          }
          img[(y * W + x) * 3 + ch] = sum / n;
        }
  }
  const data = new Uint8Array(W * W * 4);
  for (let i = 0; i < W * W; i++) {
    for (let ch = 0; ch < 3; ch++) data[i * 4 + ch] = Math.max(0, Math.min(255, Math.round(img[i * 3 + ch])));
    data[i * 4 + 3] = 255;
  }
  return { data, width: W, height: W };
}

const CASES: [string, Scene][] = [
  ["straight on", { code: "FOG-MOSS-27", size: 320, radius: 130, rot: 0, tilt: 0 }],
  ["rotated", { code: "OTTER-PEAR-42", size: 320, radius: 120, rot: 2.1, tilt: 0 }],
  ["small, off-centre", { code: "SWAN-CLOUD-99", size: 320, radius: 75, rot: -0.7, tilt: 0, dx: 40, dy: -30 }],
  ["tilted 20°", { code: "BRAVE-KITE-10", size: 320, radius: 125, rot: 0.4, tilt: 0.35 }],
  ["blurred and noisy", { code: "MINT-HARP-55", size: 320, radius: 110, rot: 1.3, tilt: 0.3, blur: 2, noise: 25 }],
  ["glare", { code: "LAKE-DOVE-63", size: 320, radius: 120, rot: 4, tilt: 0.2, glare: 0.6, blur: 1, noise: 10 }],
  ["pale yellow ink", { code: "SUN-BEE-31", size: 320, radius: 120, rot: 5, tilt: 0.1, color: [255, 181, 71], blur: 1 }],
  ["dark ink, phone bezel", { code: "NIGHT-OWL-88", size: 320, radius: 115, rot: 3, tilt: 0.25, color: [43, 44, 49], bezel: true, blur: 1 }],
];

for (const [name, scene] of CASES) {
  test(`reads a frame: ${name}`, () => {
    expect(readCode(render(scene))).toBe(scene.code);
  });
}

test("reads nothing from an empty or noisy frame", () => {
  const W = 200;
  let s = 3;
  const data = new Uint8Array(W * W * 4).map((_, i) => (i % 4 === 3 ? 255 : (s = (s * 16807) % 2147483647) % 256));
  expect(readCode({ data, width: W, height: W })).toBeNull();
  expect(readCode({ data: new Uint8Array(W * W * 4).fill(240), width: W, height: W })).toBeNull();
});

test("codeInk keeps strong colors and deepens pale ones", () => {
  expect(codeInk("#ff6b4a")).toBe("#ff6b4a");
  expect(codeInk("#2b2c31")).toBe("#2b2c31");
  const tan = codeInk("#c9b39a");
  const lo = Math.min(...[1, 3, 5].map((i) => parseInt(tan.slice(i, i + 2), 16)));
  expect(lo).toBeLessThanOrEqual(120);
});
