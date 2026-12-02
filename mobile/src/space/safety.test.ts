import { expect, test } from "bun:test";
import type { MessageRow } from "../api/client";
import {
  fmtTime,
  heldCopy,
  latestUnheard,
  nextOverride,
  overrideLabel,
  stepTime,
  whyLine,
} from "./safety";

const nameOf = (id: string) => ({ b: "Bo" })[id] ?? "";

test("the sender sees '{name} will hear it later'; the receiver sees nothing", () => {
  const e = { type: "held" as const, msgId: "m", from: "me", to: "b" };
  expect(heldCopy(e, "me", nameOf)).toBe("Bo will hear it later");
  expect(heldCopy(e, "b", nameOf)).toBeNull();
  expect(heldCopy({ ...e, to: "x" }, "me", nameOf)).toBe("they'll hear it later");
});

test("why lines read level · caps · rule, and skip outcome records", () => {
  const at = new Date(2026, 11, 2, 1, 50).getTime();
  expect(whyLine({ msgId: "m", nowMs: at, level: "BUZZ", rule: "unknown-place", caps: ["ringer"] })).toBe(
    "01:50 BUZZ · ringer · unknown-place",
  );
  expect(whyLine({ msgId: "m", outcome: "held", atMs: at })).toBeNull();
  expect(whyLine({ msgId: "m", nowMs: at, level: "LOUD", rule: "home", caps: [] })).toBe("01:50 LOUD · home");
});

test("sleep times step by 30 min and wrap around midnight", () => {
  expect(stepTime(23 * 60 + 30, 1)).toBe(0);
  expect(stepTime(0, -1)).toBe(23 * 60 + 30);
  expect(stepTime(7 * 60 + 15, 1)).toBe(7 * 60 + 30); // snaps to the half hour
  expect(fmtTime(23 * 60 + 30)).toBe("23:30");
  expect(fmtTime(60)).toBe("01:00");
});

test("the override row cycles auto → loud OK 1 h → quiet 1 h → quiet until home (only with a home) → auto", () => {
  expect(nextOverride(null, true)).toEqual({ kind: "loud", minutes: 60 });
  expect(nextOverride({ kind: "loud", untilMs: 1 }, true)).toEqual({ kind: "quiet", minutes: 60 });
  expect(nextOverride({ kind: "quiet", untilMs: 1 }, true)).toEqual({ kind: "quietUntilHome" });
  expect(nextOverride({ kind: "quiet", untilMs: 1 }, false)).toBeNull();
  expect(nextOverride({ kind: "quietUntilHome", untilMs: null }, true)).toBeNull();
});

test("override labels show the time left", () => {
  const now = 1_000_000;
  expect(overrideLabel(null, now)).toBe("auto");
  expect(overrideLabel({ kind: "loud", untilMs: now + 42 * 60_000 }, now)).toBe("loud OK · 42 min");
  expect(overrideLabel({ kind: "quiet", untilMs: now + 60 * 60_000 }, now)).toBe("quiet · 60 min");
  expect(overrideLabel({ kind: "quietUntilHome", untilMs: null }, now)).toBe("quiet until home");
});

function row(id: string, from: string, startedAt: number, heard: boolean, endedAt: number | null = startedAt + 1): MessageRow {
  return {
    id, from, to: "me", startedAt, endedAt, durationMs: 1, truncated: false,
    transcript: null, transcriptStatus: null, heard, levels: "",
  };
}

test("the replay link picks their newest unheard, finished message", () => {
  const rows = [row("a", "b", 1, false), row("c", "b", 3, true), row("d", "me", 4, false), row("e", "b", 5, false, null), row("f", "b", 2, false)];
  expect(latestUnheard(rows, "b")?.id).toBe("f");
  expect(latestUnheard([row("c", "b", 3, true)], "b")).toBeNull();
});
