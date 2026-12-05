// Reading a Ping code from a camera frame (plain JS: Ping ships without ML Kit).
//
// 1. Ink = how dark or saturated each pixel is (255 − min(r,g,b)), so arcs in any blob color read like black.
// 2. Adaptive threshold, connected components; ring-shaped ones are candidates for the outer ring, biggest first.
// 3. The ring's second moments give an ellipse (the code seen at a slant); rays across the ring refine it.
// 4. The dot outside the ring gives the rotation; the blank band and the ring give white and black levels.
// 5. Each slot's ink, scaled to 0..1, goes to decodeSoft (CRC-checked).
import { decodeSoft } from "./code";
import { DOT, GAP_R, OUTER, RINGS, SLOTS, STROKE, polar, slotAngle } from "./geometry";

export type Frame = { data: Uint8Array | Uint8ClampedArray; width: number; height: number };

/** Maps code units to pixels: p = c + M·(x, y). */
type Fit = { cx: number; cy: number; m: [number, number, number, number] };

const MAX_CANDIDATES = 6;

export function readCode(f: Frame): string | null {
  const { width: W, height: H } = f;
  const ink = inkOf(f);
  const bin = threshold(ink, W, H);
  for (const c of candidates(bin, W, H)) {
    let fit: Fit | null = c;
    for (const spread of [0.1, 0.07, 0.05, 0.05]) if (fit) fit = refine(ink, W, H, fit, spread);
    if (!fit) continue;
    const code = readAt(ink, W, H, fit);
    if (code) return code;
  }
  return null;
}

function inkOf({ data, width, height }: Frame): Float32Array {
  const n = width * height;
  const ink = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) ink[i] = 255 - Math.min(data[p], data[p + 1], data[p + 2]);
  return ink;
}

/** Ink clearly above its neighbourhood's mean (window ~1/8 of the frame). */
function threshold(ink: Float32Array, W: number, H: number): Uint8Array {
  const sum = new Float64Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) {
    let row = 0;
    for (let x = 0; x < W; x++) {
      row += ink[y * W + x];
      sum[(y + 1) * (W + 1) + x + 1] = sum[y * (W + 1) + x + 1] + row;
    }
  }
  const h = Math.max(4, Math.round(Math.min(W, H) / 16));
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    const y0 = Math.max(0, y - h);
    const y1 = Math.min(H, y + h + 1);
    for (let x = 0; x < W; x++) {
      const x0 = Math.max(0, x - h);
      const x1 = Math.min(W, x + h + 1);
      const s = sum[y1 * (W + 1) + x1] - sum[y0 * (W + 1) + x1] - sum[y1 * (W + 1) + x0] + sum[y0 * (W + 1) + x0];
      const mean = s / ((x1 - x0) * (y1 - y0));
      out[y * W + x] = ink[y * W + x] > mean + 14 ? 1 : 0;
    }
  }
  return out;
}

/** Ring-shaped components, biggest first, each as a first-guess fit from its second moments. */
function candidates(bin: Uint8Array, W: number, H: number): Fit[] {
  const label = new Int32Array(W * H);
  const stack = new Int32Array(W * H);
  const found: { size: number; fit: Fit }[] = [];
  const minSide = Math.min(W, H) * 0.18;
  let next = 0;
  for (let start = 0; start < W * H; start++) {
    if (!bin[start] || label[start]) continue;
    next++;
    let top = 0;
    stack[top++] = start;
    label[start] = next;
    let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
    let minX = W, maxX = 0, minY = H, maxY = 0;
    while (top) {
      const i = stack[--top];
      const x = i % W;
      const y = (i - x) / W;
      n++; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x > 0 && bin[i - 1] && !label[i - 1]) {
        label[i - 1] = next;
        stack[top++] = i - 1;
      }
      if (x < W - 1 && bin[i + 1] && !label[i + 1]) {
        label[i + 1] = next;
        stack[top++] = i + 1;
      }
      if (y > 0 && bin[i - W] && !label[i - W]) {
        label[i - W] = next;
        stack[top++] = i - W;
      }
      if (y < H - 1 && bin[i + W] && !label[i + W]) {
        label[i + W] = next;
        stack[top++] = i + W;
      }
    }
    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    if (bw < minSide || bh < minSide || bw / bh > 2.5 || bh / bw > 2.5) continue;
    if (n / (bw * bh) > 0.4) continue; // a ring is mostly hole
    const cx = sx / n;
    const cy = sy / n;
    if (Math.abs(cx - (minX + maxX) / 2) > bw * 0.12 || Math.abs(cy - (minY + maxY) / 2) > bh * 0.12) continue;
    // An annulus of radii a, b has E[x²] = (a² + b²) / 4 per axis; M·Mᵀ = C / that.
    const a = OUTER.r + OUTER.w / 2;
    const b = OUTER.r - OUTER.w / 2;
    const k = (a * a + b * b) / 4;
    const m = sqrtm([(sxx / n - cx * cx) / k, (sxy / n - cx * cy) / k, (syy / n - cy * cy) / k]);
    if (!m) continue;
    found.push({ size: bw * bh, fit: { cx, cy, m } });
  }
  return found
    .sort((p, q) => q.size - p.size)
    .slice(0, MAX_CANDIDATES)
    .map((c) => c.fit);
}

/** The symmetric square root of [[a, b], [b, c]] as a row-major 2×2, or null if it isn't positive definite. */
function sqrtm([a, b, c]: [number, number, number]): Fit["m"] | null {
  const det = a * c - b * b;
  if (!(det > 0) || a <= 0) return null;
  const s = Math.sqrt(det);
  const t = Math.sqrt(a + c + 2 * s);
  return [(a + s) / t, b / t, b / t, (c + s) / t];
}

function at(fit: Fit, x: number, y: number): [number, number] {
  const [a, b, c, d] = fit.m;
  return [fit.cx + a * x + b * y, fit.cy + c * x + d * y];
}

/** Bilinear ink at a pixel position, NaN off the frame. */
function sample(ink: Float32Array, W: number, H: number, px: number, py: number): number {
  if (px < 0 || py < 0 || px > W - 1.001 || py > H - 1.001) return NaN;
  const x = Math.floor(px);
  const y = Math.floor(py);
  const fx = px - x;
  const fy = py - y;
  const i = y * W + x;
  return (
    ink[i] * (1 - fx) * (1 - fy) + ink[i + 1] * fx * (1 - fy) + ink[i + W] * (1 - fx) * fy + ink[i + W + 1] * fx * fy
  );
}

function median(v: number[]): number {
  const s = v.filter((x) => !Number.isNaN(x)).sort((a, b) => a - b);
  return s.length ? s[s.length >> 1] : NaN;
}

const RAYS = 72;
/** How far (code units) the inner rings' centre may sit off the outer ring's, and the search step. */
const SHIFT = 12;
const SHIFT_STEP = 2;

/**
 * Walk rays across the outer ring, take each crossing's ink-weighted centre, and fit an ellipse (conic) through
 * them. Rotation stays unknown (the fit is symmetric); the dot settles it later.
 */
function refine(ink: Float32Array, W: number, H: number, fit: Fit, spread: number): Fit | null {
  const pts: [number, number][] = [];
  const lo = OUTER.r * (1 - spread);
  const hi = OUTER.r * (1 + spread);
  const steps = 24;
  for (let i = 0; i < RAYS; i++) {
    const [ux, uy] = polar(1, (i / RAYS) * Math.PI * 2);
    const vals: number[] = [];
    for (let s = 0; s <= steps; s++) {
      const r = lo + ((hi - lo) * s) / steps;
      const [px, py] = at(fit, ux * r, uy * r);
      vals.push(sample(ink, W, H, px, py));
    }
    if (vals.some(Number.isNaN)) continue;
    const floor = Math.min(...vals);
    const peak = Math.max(...vals);
    if (peak - floor < 25) continue;
    let w = 0;
    let wr = 0;
    vals.forEach((v, s) => {
      const k = Math.max(0, v - (floor + peak) / 2);
      w += k;
      wr += k * (lo + ((hi - lo) * s) / steps);
    });
    if (!w) continue;
    pts.push(at(fit, (ux * wr) / w, (uy * wr) / w));
  }
  if (pts.length < RAYS * 0.6) return null;
  return fitEllipse(pts, fit.cx, fit.cy);
}

/** Least-squares conic A x² + B xy + C y² + D x + E y = 1 (about a point inside), as a Fit for radius OUTER.r. */
function fitEllipse(pts: [number, number][], ox: number, oy: number): Fit | null {
  const n = 5;
  const ata = Array.from({ length: n }, () => new Float64Array(n + 1));
  for (const [px, py] of pts) {
    const x = px - ox;
    const y = py - oy;
    const row = [x * x, x * y, y * y, x, y];
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) ata[i][j] += row[i] * row[j];
      ata[i][n] += row[i];
    }
  }
  const s = solve(ata);
  if (!s) return null;
  const [A, B, C, D, E] = s;
  // Centre: [2A B; B 2C]·c = −[D; E].
  const det = 4 * A * C - B * B;
  if (!(det > 0)) return null;
  const x0 = (-2 * C * D + B * E) / det;
  const y0 = (B * D - 2 * A * E) / det;
  const f = 1 - (D * x0 + E * y0) / 2; // A x'² + B x'y' + C y'² = f about the centre
  if (!(f > 0)) return null;
  // (p−c)ᵀ Q (p−c) = 1 with Q = [A B/2; B/2 C] / f. M = OUTER.r⁻¹ · Q^(−1/2).
  const qa = A / f;
  const qb = B / 2 / f;
  const qc = C / f;
  const qd = qa * qc - qb * qb;
  if (!(qd > 0)) return null;
  const inv: [number, number, number] = [qc / qd, -qb / qd, qa / qd];
  const r2 = OUTER.r * OUTER.r;
  const m = sqrtm([inv[0] / r2, inv[1] / r2, inv[2] / r2]);
  return m ? { cx: ox + x0, cy: oy + y0, m } : null;
}

/** Gauss–Jordan on an n × (n+1) augmented matrix. */
function solve(a: Float64Array[]): number[] | null {
  const n = a.length;
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(a[r][col]) > Math.abs(a[piv][col])) piv = r;
    if (Math.abs(a[piv][col]) < 1e-12) return null;
    [a[col], a[piv]] = [a[piv], a[col]];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const k = a[r][col] / a[col][col];
      for (let c = col; c <= n; c++) a[r][c] -= k * a[col][c];
    }
  }
  return a.map((row, i) => row[n] / row[i]);
}

function readAt(ink: Float32Array, W: number, H: number, fit: Fit): string | null {
  const ring = (r: number, rot: number, count: number) =>
    Array.from({ length: count }, (_, i) => {
      const [x, y] = polar(r, rot + (i / count) * Math.PI * 2);
      const [px, py] = at(fit, x, y);
      return sample(ink, W, H, px, py);
    });
  const black = median(ring(OUTER.r, 0, RAYS));
  const white = median(ring(GAP_R, 0, RAYS));
  if (!(black - white > 30)) return null;
  // The outer ring has to be there all the way round, and the band inside it blank.
  const solid = ring(OUTER.r, 0, RAYS).filter((v) => (v - white) / (black - white) > 0.5).length;
  if (solid < RAYS * 0.8) return null;

  // Up: the darkest stretch of the dot's circle, smoothed over the dot's width.
  const N = 180;
  // Over a band of radii: at a slant the dot drifts in or out a little.
  const band = [-0.8, -0.4, 0, 0.4, 0.8].map((k) => ring(DOT.r + k * DOT.size, 0, N));
  const dots = band[0].map((_, i) => Math.max(...band.map((b) => b[i] || 0)));
  const half = Math.max(1, Math.round((DOT.size / DOT.r / (Math.PI * 2)) * N * 0.7));
  let best = -Infinity;
  let bestAt = 0;
  for (let i = 0; i < N; i++) {
    let s = 0;
    for (let k = -half; k <= half; k++) s += dots[(i + k + N) % N] || 0;
    if (s > best) {
      best = s;
      bestAt = i;
    }
  }
  if ((dots[bestAt] - white) / (black - white) < 0.45) return null;
  const rot = (bestAt / N) * Math.PI * 2;

  // Seen at a slant, concentric circles don't share a centre in the image: the outer ring's ellipse sits off
  // the code's true centre by δ, and a ring of radius r by δ·(r/R)². Search δ for the most decisive reading
  // (one decode at the end, so the search doesn't add false reads).
  const read = (dx: number, dy: number) =>
    SLOTS.map(({ ring: k, slot }) => {
      const { r, n } = RINGS[k];
      const shift = 1 - (r / OUTER.r) ** 2;
      const a = slotAngle(k, slot) + rot;
      const spread = (Math.PI / n) * 0.35;
      let s = 0;
      for (const da of [-spread, 0, spread])
        for (const dr of [-STROKE / 5, STROKE / 5]) {
          const [x, y] = polar(r + dr, a + da);
          const [px, py] = at(fit, x - dx * shift, y - dy * shift);
          s += sample(ink, W, H, px, py);
        }
      return Math.min(1, Math.max(0, (s / 6 - white) / (black - white)));
    });
  let pick: number[] | null = null;
  let bestScore = -1;
  for (let dx = -SHIFT; dx <= SHIFT; dx += SHIFT_STEP)
    for (let dy = -SHIFT; dy <= SHIFT; dy += SHIFT_STEP) {
      const values = read(dx, dy);
      if (values.some(Number.isNaN)) continue;
      let score = 0;
      for (const v of values) score += Math.abs(v - 0.5);
      if (score > bestScore) {
        bestScore = score;
        pick = values;
      }
    }
  return pick ? decodeSoft(pick) : null;
}
