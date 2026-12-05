// Live talk (spec 2026-12-05-live-talk-design.md): pure helpers for the latch gesture and the live stretch
// pill in a thread. The UI is in FriendBlob / Thread / LiveBubble.
import type { MessageRow, Stretch, Utterance } from "../api/client";

/** Sliding this far sideways during a hold latches (spec §5.3). */
export const LATCH_DX = 60;

/** A mostly-sideways slide of at least LATCH_DX. */
export function isLatchSlide(dx: number, dy: number): boolean {
  return Math.abs(dx) >= LATCH_DX && Math.abs(dy) < Math.abs(dx);
}

/** Stretches at least this long show their summary instead of the transcript (spec §5.4). */
export const SUMMARY_MIN_MS = 120_000;

export function stretchMs(s: Stretch, now: number): number {
  return Math.max(0, (s.endedAt ?? now) - s.startedAt);
}

/** "talked live · 14 min", or m:ss under a minute ("talked live · 0:42"). */
export function lengthLabel(ms: number): string {
  if (ms >= 60_000) return `talked live · ${Math.round(ms / 60_000)} min`;
  const s = Math.max(1, Math.round(ms / 1000));
  return `talked live · 0:${String(s).padStart(2, "0")}`;
}

export type StretchLine = { speaker: string; text: string };
export type StretchBody =
  | { kind: "pending" }
  | { kind: "summary"; text: string; lines: StretchLine[] }
  | { kind: "lines"; lines: StretchLine[] }
  | { kind: "empty" };

/**
 * What the pill shows: while it's going, the lines so far as they're transcribed ("…" before the first);
 * once finished, the summary for long ones (tap to expand the lines), else the lines. A long one without a
 * summary (no key, or the model declined) falls back to the lines.
 */
export function stretchBody(s: Stretch): StretchBody {
  if (s.status !== "done") {
    const sofar = s.utterances
      .filter((u) => (u.status === "done" || u.status === "pending") && u.text && u.text.trim())
      .map((u) => ({ speaker: u.speaker, text: u.text!.trim() }));
    return sofar.length ? { kind: "lines", lines: sofar } : { kind: "pending" };
  }
  const lines = s.utterances
    .filter((u) => u.status === "done" && u.text && u.text.trim())
    .map((u) => ({ speaker: u.speaker, text: u.text!.trim() }));
  const long = s.endedAt !== null && s.endedAt - s.startedAt >= SUMMARY_MIN_MS;
  if (long && s.summary) return { kind: "summary", text: s.summary, lines };
  return lines.length ? { kind: "lines", lines } : { kind: "empty" };
}

/** An utterance into its stretch (streamed text so far, or its final state), in time order. */
export function upsertUtterance(s: Stretch, u: Utterance): Stretch {
  const have = s.utterances.find((x) => x.id === u.id);
  // A late streamed piece never replaces the final text.
  if (have && have.status !== "pending" && u.status === "pending") return s;
  const utterances = [...s.utterances.filter((x) => x.id !== u.id), u].sort((a, b) => a.startedAt - b.startedAt);
  return { ...s, utterances };
}

/**
 * The relay's copy of a stretch over ours: its utterances win, except it doesn't know the streamed text of
 * ones still pending, and it may not have an utterance that is still being said.
 */
function keepStreamed(have: Stretch | undefined, got: Stretch): Stretch {
  if (!have) return got;
  const gotIds = new Set(got.utterances.map((u) => u.id));
  const mine = new Map(have.utterances.map((u) => [u.id, u]));
  const utterances = got.utterances.map((u) => {
    const h = mine.get(u.id);
    if (u.status !== "pending" || !h) return u;
    if (h.status !== "pending") return h; // we already have its final text
    return !u.text && h.text ? { ...u, text: h.text } : u;
  });
  if (got.status !== "done") for (const h of have.utterances) if (!gotIds.has(h.id)) utterances.push(h);
  utterances.sort((a, b) => a.startedAt - b.startedAt);
  return { ...got, utterances };
}

/** Newest first, replacing an older copy of the same stretch. */
export function upsertStretch(list: readonly Stretch[], s: Stretch): Stretch[] {
  const merged = keepStreamed(list.find((x) => x.id === s.id), s);
  return [merged, ...list.filter((x) => x.id !== s.id)].sort((a, b) => b.startedAt - a.startedAt);
}

/** A fetched page merged over what's known (events can be newer than the page). */
export function mergeStretches(have: readonly Stretch[], page: readonly Stretch[]): Stretch[] {
  const rank = { open: 0, pending: 1, done: 2 } as const;
  const byId = new Map(have.map((s) => [s.id, s]));
  for (const s of page) {
    const h = byId.get(s.id);
    byId.set(s.id, h && rank[h.status] > rank[s.status] ? h : keepStreamed(h, s));
  }
  return [...byId.values()].sort((a, b) => b.startedAt - a.startedAt);
}

export type ThreadItem = { kind: "msg"; row: MessageRow } | { kind: "live"; stretch: Stretch };

export const itemKey = (i: ThreadItem): string => (i.kind === "msg" ? i.row.id : `live:${i.stretch.id}`);
const itemTime = (i: ThreadItem): number => (i.kind === "msg" ? i.row.startedAt : i.stretch.startedAt);

/**
 * Messages and live stretches in one list, newest first (the thread is an inverted list). Stretches older
 * than the oldest loaded message wait until that page is loaded, so they don't pile up at the top.
 */
export function threadItems(rows: readonly MessageRow[], stretches: readonly Stretch[]): ThreadItem[] {
  const oldest = rows.length ? Math.min(...rows.map((r) => r.startedAt)) : -Infinity;
  const items: ThreadItem[] = [
    ...rows.map((row) => ({ kind: "msg" as const, row })),
    ...stretches.filter((s) => s.startedAt >= oldest).map((stretch) => ({ kind: "live" as const, stretch })),
  ];
  return items.sort((a, b) => itemTime(b) - itemTime(a) || (itemKey(a) < itemKey(b) ? 1 : -1));
}
