// One-shot smoke against a deployed relay (the Workers preview or the VPS): two users, a
// friendship, one cold-path message over /tx → /rx replay → /played → history. Run from server/:
//   bun run smoke-workers --relay wss://ping-relay.<account>.workers.dev --secret "$(cat ../secrets/relay-secret)"
import { encodeFrame } from "../src/protocol";

const relay = (() => {
  const args = process.argv.slice(2);
  const flag = (name: string) => args[args.indexOf(name) + 1];
  const r = flag("--relay") ?? args[0];
  if (!r) throw new Error("usage: bun run smoke-workers --relay wss://… [--secret …]");
  return r;
})();
const args = process.argv.slice(2);
const flag = (name: string) => args[args.indexOf(name) + 1];
const secret = (flag("--secret") ?? "").trim();
const http = relay.replace("wss://", "https://").replace("ws://", "http://");
const H = { "x-ping-secret": secret, "content-type": "application/json" };
const profile = (name: string) => ({ name, color: "#ff6b4a", eyes: "dots", shape: "round" });

const post = async (path: string, token?: string, body?: unknown) => {
  const r = await fetch(`${http}${path}`, {
    method: "POST",
    headers: { ...H, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: r.status === 204 ? undefined : await r.json().catch(() => undefined) };
};

const mk = async (name: string) => {
  const r = await post("/users", undefined, profile(name));
  if (r.status !== 201) throw new Error(`mk ${name}: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json as { id: string; code: string; token: string };
};

const a = await mk("Smoke A");
const b = await mk("Smoke B");
console.log(`[smoke] users ${a.id.slice(0, 8)}… and ${b.id.slice(0, 8)}… created`);
const add = await post("/friends", a.token, { code: b.code });
if (add.status !== 201) throw new Error(`friends: ${add.status}`);
console.log("[smoke] friended");

// A press → one second of frames → end.
const msgId = `smoke-${Date.now()}`;
const tx = new WebSocket(`${relay}/tx?deviceId=${a.id}&token=${a.token}&secret=${secret}`);
tx.binaryType = "arraybuffer";
await new Promise<void>((res, rej) => {
  tx.onopen = () => res();
  tx.onerror = () => rej(new Error("tx open failed"));
});
tx.send(JSON.stringify({ type: "start", msgId, from: a.id, to: b.id, codec: "pcm16/16000", clientPressAt: Date.now() }));
for (let i = 0; i < 50; i++) tx.send(encodeFrame({ seq: i, captureOffsetMs: i * 20, payload: new Uint8Array(640).fill(1) }));
tx.send(JSON.stringify({ type: "end" }));
console.log(`[smoke] sent ${msgId} (50 frames, 1 s)`);
await Bun.sleep(300);
tx.close();

// The receiver wakes (cold: no ctl, no registration → the queue held it 30 s... but /played clears
// it), so instead: the receiver connects /rx and replays, then acks played.
const rx = new WebSocket(`${relay}/rx/${msgId}?deviceId=${b.id}&token=${b.token}&from=${a.id}&secret=${secret}`);
rx.binaryType = "arraybuffer";
let frames = 0;
const done = new Promise<{ truncated: boolean }>((res, rej) => {
  rx.onmessage = (e) => {
    if (typeof e.data === "string") {
      const c = JSON.parse(e.data);
      if (c.type === "end") res({ truncated: !!c.truncated });
      if (c.type === "error") rej(new Error(`rx: ${JSON.stringify(c)}`));
    } else frames++;
  };
  rx.onerror = () => rej(new Error("rx failed"));
});
const end = await done;
console.log(`[smoke] replayed ${frames} frames, end truncated=${end.truncated}`);
rx.close();

const played = await post("/played", b.token, { deviceId: b.id, msgId });
if (played.status !== 204) throw new Error(`played: ${played.status}`);
console.log("[smoke] played acked");

// The end's D1 row (R2 WAV + duration) lands asynchronously after the replay; give it a beat.
await Bun.sleep(1500);

const hist = await fetch(`${http}/messages?with=${a.id}`, { headers: { ...H, authorization: `Bearer ${b.token}` } });
const rows = (await hist.json()) as { id: string; heard: boolean; durationMs: number }[];
const row = rows.find((r) => r.id === msgId);
console.log(`[smoke] history: ${row ? `heard=${row.heard} durationMs=${row.durationMs}` : "MISSING"}`);

const recent = await fetch(`${http}/metrics/recent?n=5`, { headers: H });
const entries = (await recent.json()) as unknown[];
console.log(`[smoke] /metrics/recent: ${entries.length} entr${entries.length === 1 ? "y" : "ies"}`);
if (!row || !row.heard) throw new Error("smoke FAILED");
console.log("[smoke] OK — the cold path works end-to-end on Workers");
