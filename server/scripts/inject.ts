// Fake sender: streams a WAV (PCM16 mono 16 kHz) to the relay in real time, as if a person held the button.
// Usage: bun run inject --code <friend code> [--wav scripts/count.wav] [--relay ws://localhost:8787] [--secret dev] [--name Injector]
// Sends as a bot user. First run per relay: POST /users creates it; {id, token} and a {friend code -> user id} map
// are saved in server/.data/inject-bot.json, keyed by http(s) relay URL (local and VPS relays have different users).
// --code is added with POST /friends; the response's id is the `to` target and is cached in the file. On 409
// already_friends the cached id is used (GET /friends has no codes), so a code added outside this script's file
// cannot be resolved: re-run with a fresh code or delete that relay's entry in the file. A 401 on /friends (relay
// data wiped) drops the cached bot and recreates it once. Codes are cached normalized (A-Z0-9).
// count.wav was generated with: espeak-ng -s 140 -w /tmp/c.wav "one, two, three, four, five, six"
//   && ffmpeg -i /tmp/c.wav -ac 1 -ar 16000 -sample_fmt s16 scripts/count.wav
import { parseArgs } from "node:util";
import { mkdirSync } from "node:fs";
import { encodeFrame } from "../src/protocol";

const { values: a } = parseArgs({
  options: {
    code: { type: "string" },
    wav: { type: "string", default: `${import.meta.dir}/count.wav` },
    relay: { type: "string", default: process.env.RELAY ?? "ws://localhost:8787" },
    secret: { type: "string", default: process.env.TALKIE_SECRET ?? "dev" },
    name: { type: "string", default: "Injector" },
  },
});
if (!a.code) {
  console.error("--code <friend code> is required");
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

const die = (msg: string): never => {
  console.error(`[inject] ${msg}`);
  process.exit(1);
};

// Bot identity, per relay URL. A corrupt/unreadable file is treated as empty.
type Bot = { id: string; token: string; friends: Record<string, string> };
const botDir = `${import.meta.dir}/../.data`;
const botFile = `${botDir}/inject-bot.json`;
let bots: Record<string, Bot> = {};
try {
  if (await Bun.file(botFile).exists()) bots = await Bun.file(botFile).json();
  if (!bots || typeof bots !== "object" || Array.isArray(bots)) throw new Error("not an object");
} catch (e) {
  console.warn(`[inject] ignoring unreadable ${botFile}: ${(e as Error).message}`);
  bots = {};
}
const save = async () => {
  mkdirSync(botDir, { recursive: true });
  await Bun.write(botFile, JSON.stringify(bots, null, 2), { mode: 0o600 });
};
const post = async (path: string, body: unknown, token?: string) => {
  try {
    return await fetch(`${httpBase}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-talkie-secret": a.secret!,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
  } catch (e) {
    return die(`cannot reach ${httpBase}${path}: ${(e as Error).message}`);
  }
};

const createBot = async (): Promise<Bot> => {
  const r = await post("/users", { name: a.name, color: "#c9b39a", eyes: "dots", shape: "round" });
  if (r.status !== 201) die(`POST /users failed: ${r.status} ${await r.text()}`);
  const u = (await r.json()) as { id: string; token: string };
  const b: Bot = { id: u.id, token: u.token, friends: {} };
  bots[httpBase] = b;
  await save();
  console.log(`[inject] created bot ${b.id}`);
  return b;
};

// Friend codes are case/punctuation-insensitive; cache by the normalized form.
const codeKey = a.code!.toUpperCase().replace(/[^A-Z0-9]/g, "");
let bot = bots[httpBase] ?? (await createBot());
bot.friends ??= {};

let fr = await post("/friends", { code: a.code }, bot.token);
if (fr.status === 401) {
  console.warn("[inject] cached bot token rejected (relay data wiped?); recreating the bot");
  delete bots[httpBase];
  bot = await createBot();
  fr = await post("/friends", { code: a.code }, bot.token);
}
if (fr.status === 201) {
  bot.friends[codeKey] = ((await fr.json()) as { id: string }).id;
  await save();
} else if (fr.status !== 409) {
  die(`POST /friends failed: ${fr.status} ${await fr.text()}`);
}
const target = bot.friends[codeKey];
if (!target) die(`Already friends with ${a.code}, but its user id is not cached in ${botFile}; use a different code or remove the bot entry.`);

const msgId = crypto.randomUUID();
const ws = new WebSocket(
  `${a.relay}/tx?deviceId=${encodeURIComponent(bot.id)}&secret=${encodeURIComponent(a.secret!)}&token=${encodeURIComponent(bot.token)}`,
);
// One handler set for the socket's whole life: surface error frames, fail on any abnormal close.
let finished = false;
let onPong: (() => void) | undefined;
ws.onmessage = (e) => {
  if (typeof e.data !== "string") return;
  let m: { type?: string; code?: string; message?: string };
  try {
    m = JSON.parse(e.data);
  } catch {
    return;
  }
  if (m.type === "pong") onPong?.();
  else if (m.type === "error") die(`relay error: ${m.code ?? ""} ${m.message ?? ""}`.trim());
};
ws.onclose = (e) => {
  if (finished || e.code === 1000) return;
  die(`connection closed early: code ${e.code}${e.reason ? ` (${e.reason})` : ""}${e.code === 4401 ? " - bad or stale token" : ""}`);
};
await new Promise<void>((res) => {
  ws.onopen = () => res();
  ws.onerror = () => die(`cannot connect to ${a.relay}`);
});

// One ping to measure RTT (used to anchor latency marks).
const rttMs = await new Promise<number>((res) => {
  const t = performance.now();
  onPong = () => res(performance.now() - t);
  ws.send(JSON.stringify({ type: "ping", t: Date.now() }));
});

ws.send(
  JSON.stringify({ type: "start", msgId, from: bot.id, to: target, codec: "pcm16/16000", clientPressAt: Date.now(), senderName: a.name }),
);
console.log(`[inject] ${msgId} → ${target} (${(pcm.length / 32000).toFixed(1)} s, rtt ${rttMs.toFixed(0)} ms)`);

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

finished = true;
await fetch(`${httpBase}/metrics`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-talkie-secret": a.secret! },
  body: JSON.stringify({ msgId, role: "sender", rttMs, marks: { press: 0, startSent: 0, mic: 0 } }),
}).catch((e) => console.warn(`[inject] metrics post failed: ${(e as Error).message}`));
await Bun.sleep(100);
ws.close();
