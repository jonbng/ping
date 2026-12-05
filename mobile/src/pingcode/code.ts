// What a Ping code says: your friend code (WORD-WORD-NN) as 48 bits.
//
//   2 bits version (0) · 9 bits word · 9 bits word · 7 bits number-10 · 5 bits zero · 16 bits CRC-16
//
// XORed with a fixed pattern so a quiet payload still draws a lively ring. The reader gets a soft value per
// bit and flips its least sure ones until the CRC agrees (decodeSoft).
import { WORDS } from "./words";

export const BITS = 48;
const DATA = 32;
/** How many of the least sure bits the reader may flip (all 2^n combinations are tried). */
const FLIPPABLE = 4;

const MASK: readonly boolean[] = (() => {
  let s = 0x5eed;
  return Array.from({ length: BITS }, () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return ((s >> 16) & 1) === 1;
  });
})();

function crc16(bits: readonly boolean[]): number {
  let crc = 0xffff;
  for (const b of bits) {
    const top = ((crc >> 15) & 1) === 1;
    crc = (crc << 1) & 0xffff;
    if (top !== b) crc ^= 0x1021;
  }
  return crc;
}

function put(out: boolean[], value: number, width: number) {
  for (let i = width - 1; i >= 0; i--) out.push(((value >> i) & 1) === 1);
}

function take(bits: readonly boolean[], at: number, width: number): number {
  let v = 0;
  for (let i = 0; i < width; i++) v = (v << 1) | (bits[at + i] ? 1 : 0);
  return v;
}

/** The friend code's parts, or null if it isn't WORD-WORD-NN with relay words. Case and separators don't matter. */
export function parseCode(code: string): { a: number; b: number; n: number } | null {
  const m = /^([a-z]+)[^a-z0-9]*([a-z]+)[^a-z0-9]*(\d{2})$/.exec(code.trim().toLowerCase());
  if (!m) return null;
  const a = WORDS.indexOf(m[1]);
  const b = WORDS.indexOf(m[2]);
  const n = Number(m[3]);
  if (a < 0 || b < 0 || n < 10) return null;
  return { a, b, n };
}

/** The 48 bits to draw for a friend code, or null if it can't be drawn. */
export function encodeCode(code: string): boolean[] | null {
  const p = parseCode(code);
  if (!p) return null;
  const data: boolean[] = [];
  put(data, 0, 2);
  put(data, p.a, 9);
  put(data, p.b, 9);
  put(data, p.n - 10, 7);
  put(data, 0, 5);
  put(data, crc16(data), 16);
  return data.map((b, i) => b !== MASK[i]);
}

/** The friend code in 48 drawn bits, or null if they don't check out. */
export function decodeBits(drawn: readonly boolean[]): string | null {
  if (drawn.length !== BITS) return null;
  const bits = drawn.map((b, i) => b !== MASK[i]);
  if (take(bits, DATA, 16) !== crc16(bits.slice(0, DATA))) return null;
  if (take(bits, 0, 2) !== 0 || take(bits, 27, 5) !== 0) return null;
  const a = take(bits, 2, 9);
  const b = take(bits, 11, 9);
  const n = take(bits, 20, 7) + 10;
  if (a >= WORDS.length || b >= WORDS.length || n > 99) return null;
  return `${WORDS[a].toUpperCase()}-${WORDS[b].toUpperCase()}-${n}`;
}

/**
 * Soft decoding: `values` are 0..1 ink levels per bit (0.5 = can't tell). Try the hard reading, then flip the
 * least sure bits in every combination, fewest flips first.
 */
export function decodeSoft(values: readonly number[]): string | null {
  const hard = values.map((v) => v > 0.5);
  const unsure = values
    .map((v, i) => ({ i, d: Math.abs(v - 0.5) }))
    .sort((x, y) => x.d - y.d)
    .slice(0, FLIPPABLE)
    .map((u) => u.i);
  const combos = Array.from({ length: 1 << FLIPPABLE }, (_, m) => m).sort((x, y) => popcount(x) - popcount(y));
  for (const m of combos) {
    const bits = hard.slice();
    unsure.forEach((i, k) => {
      if (m & (1 << k)) bits[i] = !bits[i];
    });
    const code = decodeBits(bits);
    if (code) return code;
  }
  return null;
}

function popcount(x: number): number {
  let c = 0;
  for (; x; x &= x - 1) c++;
  return c;
}
