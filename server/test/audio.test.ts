// WAV encoding and loudness envelope for stored messages.
import { expect, test } from "bun:test";
import { framesToPcm, levelsEnvelope, pcm16ToWav } from "../src/audio";
import { encodeFrame } from "../src/protocol";

test("framesToPcm orders by seq and drops duplicates", () => {
  const f = (seq: number, b: number) => encodeFrame({ seq, captureOffsetMs: seq * 20, payload: new Uint8Array(4).fill(b) });
  expect([...framesToPcm([f(1, 2), f(0, 1), f(1, 9)])]).toEqual([1, 1, 1, 1, 2, 2, 2, 2]);
});

test("pcm16ToWav header", () => {
  const wav = pcm16ToWav(new Uint8Array(32000));
  expect(String.fromCharCode(...wav.subarray(0, 4))).toBe("RIFF");
  expect(wav.length).toBe(44 + 32000);
  expect(new DataView(wav.buffer).getUint32(24, true)).toBe(16000);
});

test("levelsEnvelope: silence → zeros, loud → high, 20 per second", () => {
  expect([...levelsEnvelope(new Uint8Array(32000))]).toEqual(new Array(20).fill(0));
  const loud = new Int16Array(16000).map((_, i) => (i % 2 ? 20000 : -20000));
  expect(Math.min(...levelsEnvelope(new Uint8Array(loud.buffer)))).toBeGreaterThan(200);
});
