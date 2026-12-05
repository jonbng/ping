// Photos (photos design §4): a JPEG with a message, or on its own.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db";
import { BunMessageLog } from "../src/history.bun";
import { encodeFrame } from "../src/protocol";
import { startRelay, type Relay } from "../src/server";

const SECRET = "s3cret";
const JPEG: Uint8Array<ArrayBuffer> = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);

let dir: string;
let relay: Relay | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ping-photos-"));
});
afterEach(() => {
  relay?.stop();
  relay = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const frames = (n: number) =>
  Array.from({ length: n }, (_, seq) => encodeFrame({ seq, captureOffsetMs: seq * 20, payload: new Uint8Array(640).fill(1) }));

test("a photo on its own is a finished, unheard message with no audio", async () => {
  const log = new BunMessageLog(openDb(":memory:"), dir);
  const r = await log.attachPhoto("p1", "a", "b", JPEG);
  expect(r).toMatchObject({ created: true });
  expect(await log.get("p1")).toMatchObject({ from: "a", to: "b", photo: true, durationMs: 0, transcriptStatus: "none", heard: false });
  expect((await log.get("p1"))!.endedAt).not.toBeNull();
  expect(await log.unheardFrom("b", "a")).toBe(1);
  expect(await Bun.file((await log.photoPath("p1"))!).bytes()).toEqual(JPEG);
});

test("a photo goes with my voice message; someone else's message id is refused", async () => {
  const log = new BunMessageLog(openDb(":memory:"), dir);
  await log.started({ msgId: "m1", from: "a", to: "b", codec: "pcm16/16000", startedAt: 1000 });
  expect(await log.attachPhoto("m1", "a", "b", JPEG)).toMatchObject({ created: false });
  expect(await log.attachPhoto("m1", "b", "a", JPEG)).toBe("forbidden");
  expect(await log.attachPhoto("m1", "a", "c", JPEG)).toBe("forbidden");
  await log.ended({ msgId: "m1", from: "a", to: "b", senderName: "A", codec: "pcm16/16000", startedAt: 1000, endedAt: 2000, frames: frames(50) });
  expect(await log.get("m1")).toMatchObject({ photo: true, durationMs: 1000, transcriptStatus: "pending" });
});

test("a voice message with no audio but a photo is kept as a photo on its own", async () => {
  const log = new BunMessageLog(openDb(":memory:"), dir);
  await log.started({ msgId: "m2", from: "a", to: "b", codec: "pcm16/16000", startedAt: 1000 });
  await log.attachPhoto("m2", "a", "b", JPEG);
  const m = { msgId: "m2", from: "a", to: "b", senderName: "A", codec: "pcm16/16000" as const, startedAt: 1000, endedAt: 1500, frames: [] };
  expect(await log.ended(m)).toEqual({ kept: true, durationMs: 0 });
  expect(await log.get("m2")).toMatchObject({ photo: true, durationMs: 0, endedAt: 1500, transcriptStatus: "none" });
});

test("PUT/GET /messages/:id/photo: friends only, JPEG only, both sides can see it, events to both", async () => {
  relay = await startRelay({
    port: 0,
    secret: SECRET,
    audioDir: dir,
    log: () => {},
    router: { wake: async () => ({ via: "none", sentAt: Date.now() }), notifyMissed: async () => {}, attachControl: () => () => {} },
  });
  const http = `http://localhost:${relay.port}`;
  const H = { "x-ping-secret": SECRET, "content-type": "application/json" };
  const auth = (t: string) => ({ ...H, authorization: `Bearer ${t}` });
  const mk = async (name: string) =>
    (await (
      await fetch(`${http}/users`, { method: "POST", headers: H, body: JSON.stringify({ name, color: "#ff6b4a", eyes: "dots", shape: "round" }) })
    ).json()) as { id: string; code: string; token: string };
  const a = await mk("A");
  const b = await mk("B");
  const c = await mk("C");
  const put = (token: string, id: string, to: string, body: Uint8Array<ArrayBuffer> = JPEG) =>
    fetch(`${http}/messages/${id}/photo?to=${to}`, { method: "PUT", headers: { ...auth(token), "content-type": "image/jpeg" }, body });

  expect((await put(a.token, "p1", b.id)).status).toBe(403); // not friends yet
  await fetch(`${http}/friends`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ code: b.code }) });

  const got: any[] = [];
  const ws = new WebSocket(`ws://localhost:${relay.port}/events?token=${b.token}&secret=${SECRET}`);
  ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
  await new Promise<void>((res) => (ws.onopen = () => res()));

  expect((await put(a.token, "p1", b.id, new Uint8Array([1, 2, 3, 4]))).status).toBe(415);
  expect((await put(a.token, "p1", b.id)).status).toBe(204);
  expect((await put(b.token, "p1", a.id)).status).toBe(403); // not B's message

  for (const t of [a.token, b.token]) {
    const r = await fetch(`${http}/messages/p1/photo`, { headers: auth(t) });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/jpeg");
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(JPEG);
  }
  expect((await fetch(`${http}/messages/p1/photo`, { headers: auth(c.token) })).status).toBe(404);

  const rows = (await (await fetch(`${http}/messages?with=${a.id}`, { headers: auth(b.token) })).json()) as any[];
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id: "p1", photo: true, durationMs: 0, heard: false });

  await Bun.sleep(50);
  expect(got.find((e) => e.type === "message")).toMatchObject({ phase: "ended", msgId: "p1", durationMs: 0 });
  expect(got.find((e) => e.type === "photo")).toEqual({ type: "photo", msgId: "p1", from: a.id, to: b.id });
  ws.close();
});
