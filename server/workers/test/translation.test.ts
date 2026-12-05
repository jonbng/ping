import { env } from "cloudflare:test";
import { expect, test } from "vitest";
import { D1Translations } from "../src/stores/d1Translations";

test("D1 claims one project across worker instances and returns translated output", async () => {
  let creates = 0;
  const provider = {
    create: async () => { creates++; return { projectId: "p", languageIds: ["l"] }; },
    status: async () => ({ status: "completed", audioUrl: "https://storage.googleapis.com/output.flac" }),
  };
  const first = new D1Translations(env.DB, provider);
  const second = new D1Translations(env.DB, provider);
  await Promise.all([first.start("dedup", "da", new Blob(["audio"])), second.start("dedup", "da", new Blob(["audio"]))]);
  expect(creates).toBe(1);
  expect(await second.status("dedup", "da")).toEqual({ status: "ready", audioUrl: "https://storage.googleapis.com/output.flac" });
});
test("ambiguous failures are saved and never automatically rebilled", async () => {
  let creates = 0;
  const jobs = new D1Translations(env.DB, {
    create: async () => { creates++; throw new Error("timeout"); },
    status: async () => ({ status: "failed", audioUrl: undefined }),
  });
  await jobs.start("failure", "da", new Blob(["audio"]));
  await jobs.start("failure", "da", new Blob(["audio"]));
  expect(creates).toBe(1);
  expect(await jobs.status("failure", "da")).toEqual({ status: "failed" });
});

test("edge routing loads R2 audio, submits dubbing, and restricts output to the recipient", async () => {
  const { route } = await import("../src/router");
  const { D1UserStore } = await import("../src/stores/d1Users");
  const { D1MessageLog } = await import("../src/stores/d1Messages");
  const { encodeFrame } = await import("../../src/protocol");
  const users = new D1UserStore(env.DB);
  const profile = { name: "Ada", color: "#ff6b4a", eyes: "dots", shape: "round" };
  const a = await users.create(profile);
  const b = await users.create(profile);
  const messages = new D1MessageLog(env.DB, env.AUDIO);
  await messages.ended({ msgId: "route-dub", from: a.user.id, to: b.user.id, senderName: "Ada", codec: "pcm16/16000", startedAt: 1, endedAt: 21,
    frames: [encodeFrame({ seq: 0, captureOffsetMs: 0, payload: new Uint8Array(640) })] });
  const originalFetch = globalThis.fetch;
  let creates = 0;
  globalThis.fetch = (async (input, init) => {
    expect(String(input).startsWith("https://api.elevenlabs.io/")).toBe(true);
    expect(new Headers(init?.headers).get("xi-api-key")).toBe("test-key");
    if (init?.method === "POST") {
      creates++;
      expect((init.body as FormData).get("file")).toBeInstanceOf(Blob);
      return Response.json({ project_id: "project", language_ids: ["language"] });
    }
    return Response.json({ status: "completed", outputs: { lossless_audio: "https://storage.googleapis.com/audio.flac" } });
  }) as typeof fetch;
  try {
    const bindings = { ...env, ELEVENLABS_API_KEY: "test-key" };
    const url = "https://relay.test/messages/route-dub/translation?language=da";
    const headers = { "x-ping-secret": "test-secret", authorization: `Bearer ${b.token}`, "content-type": "application/json" };
    expect((await route(new Request(url, { method: "POST", headers, body: JSON.stringify({ enabled: true }) }), bindings)).status).toBe(200);
    const ready = await route(new Request(url, { headers }), bindings);
    expect(await ready.json()).toEqual({ status: "ready", audioUrl: "https://storage.googleapis.com/audio.flac" });
    expect((await route(new Request(url, { headers: { ...headers, authorization: `Bearer ${a.token}` } }), bindings)).status).toBe(404);
    expect(creates).toBe(1);
  } finally { globalThis.fetch = originalFetch; }
});
