// Pure helpers for playback safety in the app (spec §6.4–§6.7): onboarding times, the override row,
// the sender's "will hear it later" pill, the debug "why" list and the replay link. Unit-tested under bun.
import type { MessageRow, ServerEvent } from "../api/client";
import type { OverrideKind, SafetyOverride } from "../../modules/expo-walkie-service/src";

const DAY = 24 * 60;
const STEP = 30;

/** The sender's pill when the receiver's phone held the message; null for anyone else. */
export function heldCopy(
  e: Extract<ServerEvent, { type: "held" }>,
  meId: string | null | undefined,
  nameOf: (id: string) => string,
): string | null {
  if (!meId || e.from !== meId) return null;
  const name = nameOf(e.to);
  return name ? `${name} will hear it later` : "they'll hear it later";
}

/** A decision-log record (DecisionLog.kt): decisions have `level`; outcome records don't. */
export type DecisionRecord = Record<string, unknown>;

/** "01:50 BUZZ · ringer · unknown-place", or null for an outcome record. */
export function whyLine(r: DecisionRecord): string | null {
  if (typeof r.level !== "string") return null;
  const caps = Array.isArray(r.caps) ? r.caps.map(String) : [];
  const parts = [r.level, ...caps, typeof r.rule === "string" ? r.rule : "?"];
  const at = typeof r.nowMs === "number" ? new Date(r.nowMs) : null;
  const time = at ? `${fmtTime(at.getHours() * 60 + at.getMinutes())} ` : "";
  return time + parts.join(" · ");
}

/** Minutes since midnight, moved one half-hour step (snapping to the half hour), wrapping at midnight. */
export function stepTime(min: number, dir: 1 | -1): number {
  const snapped = dir > 0 ? Math.floor(min / STEP) * STEP + STEP : Math.ceil(min / STEP) * STEP - STEP;
  return ((snapped % DAY) + DAY) % DAY;
}

export function fmtTime(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/** The You state's override row: auto → loud OK 1 h → quiet 1 h → quiet until home (with a home) → auto. */
export function nextOverride(
  current: SafetyOverride | null,
  hasHome: boolean,
): { kind: OverrideKind; minutes?: number } | null {
  switch (current?.kind) {
    case undefined:
      return { kind: "loud", minutes: 60 };
    case "loud":
      return { kind: "quiet", minutes: 60 };
    case "quiet":
      return hasHome ? { kind: "quietUntilHome" } : null;
    default:
      return null;
  }
}

export function overrideLabel(o: SafetyOverride | null, nowMs: number): string {
  if (!o) return "auto";
  if (o.kind === "quietUntilHome") return "quiet until home";
  const left = o.untilMs === null ? 0 : Math.max(1, Math.ceil((o.untilMs - nowMs) / 60_000));
  return `${o.kind === "loud" ? "loud OK" : "quiet"} · ${left} min`;
}

/** The held notification's link (?replay=latest): their newest finished message you haven't heard. */
export function latestUnheard(rows: readonly MessageRow[], friendId: string): MessageRow | null {
  let best: MessageRow | null = null;
  for (const r of rows) {
    if (r.from !== friendId || r.heard || r.endedAt === null) continue;
    if (!best || r.startedAt > best.startedAt) best = r;
  }
  return best;
}
