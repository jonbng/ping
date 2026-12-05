// PCM16 helpers: frame reassembly, WAV container, loudness envelope.
import { decodeFrame } from "./protocol";

/** Decodes wire frames, orders by seq, drops duplicate seqs (first wins) and concatenates payloads. */
export function framesToPcm(frames: Uint8Array[]): Uint8Array {
  const bySeq = new Map<number, Uint8Array>();
  for (const raw of frames) {
    const f = decodeFrame(raw);
    if (!bySeq.has(f.seq)) bySeq.set(f.seq, f.payload);
  }
  const parts = [...bySeq.entries()].sort((a, b) => a[0] - b[0]).map(([, p]) => p);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** 44-byte RIFF/WAVE header (mono, 16-bit) followed by the PCM data. */
export function pcm16ToWav(pcm: Uint8Array, sampleRate = 16000): Uint8Array {
  const wav = new Uint8Array(44 + pcm.length);
  const v = new DataView(wav.buffer);
  const tag = (o: number, s: string) => [...s].forEach((c, i) => (wav[o + i] = c.charCodeAt(0)));
  tag(0, "RIFF");
  v.setUint32(4, 36 + pcm.length, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  tag(36, "data");
  v.setUint32(40, pcm.length, true);
  wav.set(pcm, 44);
  return wav;
}

/** One byte per 1/perSecond s window: RMS mapped to 0–255 with a perceptual curve. */
export function levelsEnvelope(pcm: Uint8Array, sampleRate = 16000, perSecond = 20): Uint8Array {
  const samples = Math.floor(pcm.length / 2);
  const win = Math.round(sampleRate / perSecond);
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const out = new Uint8Array(Math.ceil(samples / win));
  for (let w = 0; w < out.length; w++) {
    const start = w * win;
    const end = Math.min(samples, start + win);
    let sum = 0;
    for (let i = start; i < end; i++) {
      const s = view.getInt16(i * 2, true);
      sum += s * s;
    }
    const rms = Math.sqrt(sum / (end - start));
    out[w] = Math.round(255 * Math.min(1, Math.sqrt(rms / 32768) * 1.6));
  }
  return out;
}
