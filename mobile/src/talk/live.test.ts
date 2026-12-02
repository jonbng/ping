import { describe, expect, test } from "bun:test";
import type { MessageRow, Stretch } from "../api/client";
import {
  isLatchSlide,
  lengthLabel,
  mergeStretches,
  stretchBody,
  threadItems,
  upsertStretch,
  upsertUtterance,
} from "./live";

const stretch = (o: Partial<Stretch> = {}): Stretch => ({
  id: "s1",
  a: "me",
  b: "mia",
  startedAt: 0,
  endedAt: 60_000,
  summary: null,
  status: "done",
  utterances: [
    { id: "u1", speaker: "mia", startedAt: 1, endedAt: 2, text: " hey ", status: "done" },
    { id: "u2", speaker: "me", startedAt: 3, endedAt: 4, text: null, status: "failed" },
    { id: "u3", speaker: "me", startedAt: 5, endedAt: 6, text: "hi", status: "done" },
  ],
  ...o,
});

const row = (id: string, startedAt: number): MessageRow => ({
  id,
  from: "mia",
  to: "me",
  startedAt,
  endedAt: startedAt + 1,
  durationMs: 1,
  truncated: false,
  transcript: null,
  transcriptStatus: "done",
  heard: true,
  levels: "",
});

describe("latch slide", () => {
  test("sideways past the threshold, either direction", () => {
    expect(isLatchSlide(60, 10)).toBe(true);
    expect(isLatchSlide(-75, 0)).toBe(true);
    expect(isLatchSlide(59, 0)).toBe(false);
    expect(isLatchSlide(70, 80)).toBe(false); // more down than sideways
  });
});

describe("stretch pill", () => {
  test("length label", () => {
    expect(lengthLabel(14 * 60_000 + 10_000)).toBe("talked live · 14 min");
    expect(lengthLabel(42_000)).toBe("talked live · 0:42");
    expect(lengthLabel(200)).toBe("talked live · 0:01");
  });

  test("while it's going: the lines so far (streamed ones too), … before the first", () => {
    expect(stretchBody(stretch({ status: "open", endedAt: null, utterances: [] }))).toEqual({ kind: "pending" });
    const going = stretch({
      status: "open",
      endedAt: null,
      utterances: [
        { id: "u1", speaker: "mia", startedAt: 1, endedAt: 2, text: "hey", status: "done" },
        { id: "u2", speaker: "me", startedAt: 3, endedAt: 4, text: "so I was", status: "pending" },
        { id: "u3", speaker: "mia", startedAt: 5, endedAt: 6, text: null, status: "pending" },
      ],
    });
    expect(stretchBody(going)).toEqual({ kind: "lines", lines: [{ speaker: "mia", text: "hey" }, { speaker: "me", text: "so I was" }] });
    expect(stretchBody({ ...going, status: "pending" }).kind).toBe("lines");
  });

  test("short: transcript lines (failed ones left out)", () => {
    expect(stretchBody(stretch())).toEqual({
      kind: "lines",
      lines: [
        { speaker: "mia", text: "hey" },
        { speaker: "me", text: "hi" },
      ],
    });
  });

  test("long with a summary shows the summary; without one falls back to lines", () => {
    const long = { endedAt: 3 * 60_000 };
    expect(stretchBody(stretch({ ...long, summary: "They said hi." })).kind).toBe("summary");
    expect(stretchBody(stretch({ ...long })).kind).toBe("lines");
    expect(stretchBody(stretch({ ...long, utterances: [] })).kind).toBe("empty");
  });
});

describe("thread items", () => {
  test("messages and stretches by time, newest first; stretches older than the loaded page wait", () => {
    const items = threadItems(
      [row("m1", 100), row("m2", 300)],
      [stretch({ id: "s1", startedAt: 200 }), stretch({ id: "old", startedAt: 50 })],
    );
    expect(items.map((i) => (i.kind === "msg" ? i.row.id : i.stretch.id))).toEqual(["m2", "s1", "m1"]);
  });

  test("with no messages, every stretch shows", () => {
    expect(threadItems([], [stretch()]).length).toBe(1);
  });

  test("upsert and merge keep the newest status", () => {
    const list = upsertStretch([stretch({ id: "a", startedAt: 1 })], stretch({ id: "b", startedAt: 2 }));
    expect(list.map((s) => s.id)).toEqual(["b", "a"]);
    const done = stretch({ id: "x", status: "done" });
    const merged = mergeStretches([done], [stretch({ id: "x", status: "pending" })]);
    expect(merged[0]!.status).toBe("done");
  });

  test("streamed utterances: upserted in order, never over a final one, kept when the relay's copy lacks them", () => {
    const open = stretch({ status: "open", endedAt: null, utterances: [] });
    const u = (id: string, startedAt: number, text: string | null, status: "pending" | "done") => ({ id, speaker: "me", startedAt, endedAt: startedAt, text, status });
    let s = upsertUtterance(open, u("b", 5, "later", "pending"));
    s = upsertUtterance(s, u("a", 1, "first", "pending"));
    s = upsertUtterance(s, u("a", 1, "first words", "done"));
    s = upsertUtterance(s, u("a", 1, "late piece", "pending"));
    expect(s.utterances.map((x) => [x.id, x.text, x.status])).toEqual([["a", "first words", "done"], ["b", "later", "pending"]]);
    // The relay's open stretch knows "a" as pending without text, and doesn't have "b" yet.
    const relay = { ...open, utterances: [u("a", 1, null, "pending")] };
    const [kept] = upsertStretch([s], relay);
    expect(kept!.utterances.map((x) => [x.id, x.text, x.status])).toEqual([["a", "first words", "done"], ["b", "later", "pending"]]);
    // Once done, the relay's copy is the truth.
    const final = { ...open, status: "done" as const, utterances: [u("a", 1, "first words", "done")] };
    expect(upsertStretch([s], final)[0]!.utterances.map((x) => x.id)).toEqual(["a"]);
  });
});
