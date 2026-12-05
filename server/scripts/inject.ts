// Fake sender: streams a WAV (PCM16 mono 16 kHz) to the relay in real time, as if a person held the button.
// Usage: bun run inject --to B [--wav scripts/count.wav] [--relay ws://localhost:8787] [--secret dev] [--name Injector]
// count.wav was generated with: espeak-ng -s 140 -w /tmp/c.wav "one, two, three, four, five, six"
//   && ffmpeg -i /tmp/c.wav -ac 1 -ar 16000 -sample_fmt s16 scripts/count.wav
import { parseArgs } from "node:util";
import { encodeFrame } from "../src/protocol";

const { values: a } = parseArgs({
  options: {
    to: { type: "string" },
    wav: { type: "string", default: `${import.meta.dir}/count.wav` },
    relay: { type: "string", default: process.env.RELAY ?? "ws://localhost:8787" },
    secret: { type: "string", default: process.env.TALKIE_SECRET ?? "dev" },
    name: { type: "string", default: "Injector" },
    from: { type: "string", default: "inject" },
  },
});
if (!a.to) {
  console.error("--to <deviceId> is required");
  process.exit(1);
}

/** Returns the PCM16 data chunk of a WAV; exits if it's not PCM16 mono 16 kHz. */
function readPcm16Mono16k(buf: Uint8Array): Uint8Array {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = (o: number) => String.fromCharCode(...buf.subarray(o, o + 4));
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a RIFF/WAVE file");
  let fmt: { format: number; channels: number; rate: number; bits: number } | undefined;
  for (let o = 12; o + 8 <= buf.length; ) {
    const id = tag(o);
    const size = v.getUint32(o + 4, true);
    if (id === "fmt ")
      fmt = {
        format: v.getUint16(o + 8, true),
        channels: v.getUint16(o + 10, true),
        rate: v.getUint32(o + 12, true),
        bits: v.getUint16(o + 22, true),
      };
    if (id === "data") {
      if (!fmt || fmt.format !== 1 || fmt.channels !== 1 || fmt.rate !== 16000 || fmt.bits !== 16)
        throw new Error(`need PCM16 mono 16 kHz, got ${JSON.stringify(fmt)}`);
      return buf.subarray(o + 8, o + 8 + size);
    }
    o += 8 + size + (size % 2);
  }
  throw new Error("no data chunk");
}

let pcm: Uint8Array;
try {
  pcm = readPcm16Mono16k(new Uint8Array(await Bun.file(a.wav!).arrayBuffer()));
} catch (e) {
  console.error(`Bad WAV ${a.wav}: ${(e as Error).message}`);
  process.exit(1);
}

const FRAME_BYTES = 640; // 20 ms @ 16 kHz mono PCM16
const httpBase = a.relay!.replace(/^ws/, "http");
const msgId = crypto.randomUUID();
const ws = new WebSocket(`${a.relay}/tx?deviceId=${encodeURIComponent(a.from!)}&secret=${encodeURIComponent(a.secret!)}`);
await new Promise<void>((res, rej) => {
  ws.onopen = () => res();
  ws.onerror = () => rej(new Error(`cannot connect to ${a.relay}`));
});

// One ping to measure RTT (used to anchor latency marks).
const rttMs = await new Promise<number>((res) => {
  const t = performance.now();
  ws.onmessage = (e) => {
    if (typeof e.data === "string" && JSON.parse(e.data).type === "pong") res(performance.now() - t);
  };
  ws.send(JSON.stringify({ type: "ping", t: Date.now() }));
});

ws.send(
  JSON.stringify({ type: "start", msgId, from: a.from, to: a.to, codec: "pcm16/16000", clientPressAt: Date.now(), senderName: a.name }),
);
console.log(`[inject] ${msgId} → ${a.to} (${(pcm.length / 32000).toFixed(1)} s, rtt ${rttMs.toFixed(0)} ms)`);

const t0 = performance.now();
let seq = 0;
for (let off = 0; off < pcm.length; off += FRAME_BYTES, seq++) {
  const payload = new Uint8Array(FRAME_BYTES);
  payload.set(pcm.subarray(off, off + FRAME_BYTES));
  ws.send(encodeFrame({ seq, captureOffsetMs: seq * 20, payload }));
  const wait = t0 + (seq + 1) * 20 - performance.now(); // real-time pacing
  if (wait > 0) await Bun.sleep(wait);
}
ws.send(JSON.stringify({ type: "end" }));
console.log(`[inject] sent ${seq} frames`);

await fetch(`${httpBase}/metrics`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-talkie-secret": a.secret! },
  body: JSON.stringify({ msgId, role: "sender", rttMs, marks: { press: 0, startSent: 0, mic: 0 } }),
});
await Bun.sleep(100);
ws.close();
