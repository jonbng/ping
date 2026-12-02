import { expect, test } from "bun:test";
import type { MessageRow, Stretch } from "../api/client";
import { callLines, openStretch, useCall } from "./call";

const stretch = (utterances: Stretch["utterances"], status: Stretch["status"] = "open"): Stretch => ({
  id: "s",
  a: "me",
  b: "mia",
  startedAt: 100,
  endedAt: null,
  summary: null,
  status,
  utterances,
});

const row = (id: string, from: string, startedAt: number, transcript: string | null, status: MessageRow["transcriptStatus"]): MessageRow => ({
  id,
  from,
  to: from === "me" ? "mia" : "me",
  startedAt,
  endedAt: null,
  durationMs: null,
  truncated: false,
  transcript,
  transcriptStatus: status,
  heard: true,
  levels: "",
});

test("utterances and held messages since the call, in time order; empty and old ones left out", () => {
  const s = stretch([
    { id: "u1", speaker: "me", startedAt: 200, endedAt: 300, text: "hey", status: "done" },
    { id: "u2", speaker: "me", startedAt: 500, endedAt: 600, text: "so saturday", status: "pending" },
    { id: "u3", speaker: "me", startedAt: 700, endedAt: 800, text: null, status: "pending" },
    { id: "u4", speaker: "me", startedAt: 750, endedAt: 800, text: null, status: "failed" },
  ]);
  const rows = [
    row("m0", "mia", 50, "before the call", "done"),
    row("m1", "mia", 400, "hi!", "done"),
    row("m2", "mia", 650, "yes", "partial"),
    row("m3", "mia", 660, null, "pending"),
  ];
  const lines = callLines(s, rows, 100);
  expect(lines.map((l) => [l.id, l.speaker, l.text, l.live])).toEqual([
    ["u1", "me", "hey", false],
    ["m1", "mia", "hi!", false],
    ["u2", "me", "so saturday", true],
    ["m2", "mia", "yes", true],
  ]);
});

test("keeps only the newest lines", () => {
  const s = stretch(Array.from({ length: 20 }, (_, i) => ({ id: `u${i}`, speaker: "me", startedAt: 200 + i, endedAt: 300, text: `l${i}`, status: "done" as const })));
  const lines = callLines(s, [], 100, 5);
  expect(lines.map((l) => l.text)).toEqual(["l15", "l16", "l17", "l18", "l19"]);
});

test("open stretch and the call state", () => {
  expect(openStretch([stretch([], "done"), stretch([], "open")])?.status).toBe("open");
  expect(openStretch(undefined)).toBeUndefined();
  useCall.getState().wait("mia");
  expect(useCall.getState()).toMatchObject({ phase: "waiting", with: "mia" });
  useCall.getState().enter("mia");
  expect(useCall.getState().phase).toBe("call");
  useCall.getState().clear();
  expect(useCall.getState()).toMatchObject({ phase: "none", with: null });
});

test("invitations: dismissing hides one until they lock in again", () => {
  const c = useCall.getState;
  c().invite("mia");
  expect(c()).toMatchObject({ phase: "invited", with: "mia" });
  c().dismiss();
  expect(c().phase).toBe("none");
  expect(c().dismissed.mia).toBe(true);
  c().forget("mia");
  expect(c().dismissed.mia).toBeUndefined();
});
