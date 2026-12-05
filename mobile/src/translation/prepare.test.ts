import { expect, test } from "bun:test";
import { prepareTranslation } from "./prepare";
import type { MessageRow } from "../api/client";
const message: MessageRow = { id: "m", from: "friend", to: "me", startedAt: 1, endedAt: 2, durationMs: 1000, truncated: false, transcript: null, transcriptStatus: "none", heard: false, levels: "AA==" };
function setup(enabled = true) {
  const preferences = { enabled, language: "da" as string | null };
  const calls: boolean[] = [];
  const o = {
    load: async () => {}, preferences: () => preferences, meId: () => "me", cancelled: () => false,
    request: async (_id: string, _language: string, start: boolean) => { calls.push(start); return start ? { status: "pending" } : { status: "ready", audioUrl: "https://storage.googleapis.com/output.flac" }; },
    waiting: () => {}, wait: async () => {},
  };
  return { o, calls, preferences };
}
test("off by default and outgoing replay never upload audio", async () => {
  const s = setup(false);
  expect(await prepareTranslation(message, s.o)).toBe(message);
  s.preferences.enabled = true;
  const own = { ...message, from: "me", to: "friend" };
  expect(await prepareTranslation(own, s.o)).toBe(own);
  expect(s.calls).toEqual([]);
});
test("ready dubbing follows the updated GET/POST contract and clears original timing", async () => {
  const s = setup();
  const result = await prepareTranslation(message, s.o);
  expect(s.calls).toEqual([true, false]);
  expect(result.translatedUri).toBe("https://storage.googleapis.com/output.flac");
  expect(result.levels).toBe("");
  expect(result.durationMs).toBeGreaterThan(message.durationMs!);
});
test("cancellation before preparation never submits a job", async () => {
  const s = setup();
  await prepareTranslation(message, { ...s.o, cancelled: () => true });
  expect(s.calls).toEqual([]);
});
test("turning translation off during creation prevents late playback", async () => {
  const s = setup();
  const request = s.o.request;
  s.o.request = async (...args) => { const result = await request(...args); s.preferences.enabled = false; return result; };
  await expect(prepareTranslation(message, s.o)).rejects.toThrow("cancelled");
  expect(s.calls).toEqual([true]);
});
test("failed jobs never fall through to playing original audio", async () => {
  const s = setup();
  s.o.request = async () => ({ status: "failed" });
  await expect(prepareTranslation(message, s.o)).rejects.toThrow("unavailable");
});
