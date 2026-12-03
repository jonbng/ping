// The focused thread's data (spec §5.1, §5.3). Pure: merge, labels, paging. The list is in Thread.tsx.
import type { MessageRow } from "../api/client";

/** The relay's page size for GET /messages. A shorter page means no older history. */
export const PAGE = 50;

const FINAL = new Set(["done", "failed", "none"]);

/** Newest first; equal start times by id so the order never flickers. */
function newestFirst(a: MessageRow, b: MessageRow): number {
  return b.startedAt - a.startedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

/** A fetched row over what the store already has: the relay wins, but it can't un-know an event. */
function combine(have: MessageRow, got: MessageRow): MessageRow {
  // A page can't un-know a final transcript, nor the streamed text-so-far while the relay still says pending.
  const keepTranscript =
    !FINAL.has(got.transcriptStatus ?? "") &&
    (FINAL.has(have.transcriptStatus ?? "") || (have.transcriptStatus === "partial" && got.transcriptStatus !== "partial"));
  return {
    ...got,
    endedAt: got.endedAt ?? have.endedAt,
    durationMs: got.durationMs ?? have.durationMs,
    transcriptStatus: keepTranscript ? have.transcriptStatus : got.transcriptStatus,
    transcript: keepTranscript ? have.transcript : got.transcript,
    heard: got.heard || have.heard,
    levels: got.levels || have.levels,
    photo: got.photo || have.photo,
  };
}

/**
 * A fetched page into the thread: union by id (placeholders and live rows the page doesn't have stay),
 * newest first.
 */
export function mergeThread(existing: readonly MessageRow[], fetched: readonly MessageRow[]): MessageRow[] {
  const byId = new Map<string, MessageRow>();
  for (const r of existing) byId.set(r.id, r);
  for (const r of fetched) {
    const have = byId.get(r.id);
    byId.set(r.id, have ? combine(have, r) : r);
  }
  return [...byId.values()].sort(newestFirst);
}

export function sortThread(rows: readonly MessageRow[]): MessageRow[] {
  return [...rows].sort(newestFirst);
}

/** Still being said (no end yet): "…", a running duration, not replayable. */
export const isLive = (r: MessageRow): boolean => r.endedAt === null;
/** A photo sent on its own (photos design §4): nothing to play, no transcript. */
export const isPhotoOnly = (r: MessageRow): boolean => r.photo === true && r.endedAt !== null && (r.durationMs ?? 0) === 0;
export const canReplay = (r: MessageRow): boolean => r.endedAt !== null && !isPhotoOnly(r);
/** Their finished message you haven't heard yet (live or replayed): drawn with a deeper tint. */
export const isUnheard = (r: MessageRow, meId: string | null): boolean =>
  r.from !== meId && r.endedAt !== null && !r.heard;

/** m:ss; any sound at all reads at least 0:01. */
export function fmtDuration(ms: number): string {
  const s = ms > 0 ? Math.max(1, Math.round(ms / 1000)) : 0;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function transcriptLabel(r: MessageRow): string {
  // Streamed text shows as it comes, while it's still being said too.
  if (r.transcriptStatus === "partial") return r.transcript?.trim() || "…";
  if (isLive(r)) return "…";
  switch (r.transcriptStatus) {
    case "done":
      return r.transcript?.trim() || "no transcript";
    case "none":
    case "failed":
      return "no transcript";
    default:
      return "…";
  }
}

/** The small grey line: duration (running while live), " · you" on mine. */
export function durationLabel(r: MessageRow, meId: string | null | undefined, now: number): string {
  const ms = isLive(r) ? Math.max(0, now - r.startedAt) : (r.durationMs ?? r.endedAt! - r.startedAt);
  // A live duration counts whole seconds up from 0:00 (no "at least 0:01" while it's running).
  const label = isLive(r) ? fmtDuration(Math.floor(ms / 1000) * 1000) : fmtDuration(ms);
  return r.from === meId ? `${label} · you` : label;
}

/**
 * An incoming live row whose `ended` / `discarded` never reached us (/events dropped in between) would
 * otherwise stay "…" forever. Talks are capped well under this.
 */
export const ORPHAN_MS = 5 * 60_000;

/** Drop the friend's live rows the latest page doesn't have that started over ORPHAN_MS ago. Mine stay. */
export function expireOrphans(
  rows: readonly MessageRow[],
  onPage: ReadonlySet<string>,
  friendId: string,
  now: number,
): MessageRow[] {
  return rows.filter(
    (r) => !(r.from === friendId && isLive(r) && !onPage.has(r.id) && now - r.startedAt > ORPHAN_MS),
  );
}

/**
 * Some row ended since `prev` without its levels envelope (the `ended` event doesn't carry one):
 * refetch the latest page so it replays with a wobble.
 */
export function justEnded(prev: readonly MessageRow[] | undefined, next: readonly MessageRow[]): boolean {
  return next.some((r) => {
    if (isLive(r) || r.levels) return false;
    const before = prev?.find((p) => p.id === r.id);
    return !before || isLive(before);
  });
}

export type ThreadLoader = {
  /** The newest page, merged in. Safe to call on every focus. */
  loadLatest(friendId: string): Promise<void>;
  /** The page before the oldest row (after loadLatest succeeded once); one at a time; stops at the start. */
  loadOlder(friendId: string): Promise<void>;
};

export function createThreadLoader(o: {
  fetch: (friendId: string, before?: number) => Promise<MessageRow[]>;
  get: (friendId: string) => MessageRow[] | undefined;
  set: (friendId: string, rows: MessageRow[]) => void;
  onError?: (e: unknown) => void;
  now?: () => number;
}): ThreadLoader {
  const now = o.now ?? Date.now;
  /** friendId → older history exists (unknown until the first latest page). */
  const more = new Map<string, boolean>();
  const busy = new Set<string>();
  const merge = (id: string, rows: MessageRow[]) => o.set(id, mergeThread(o.get(id) ?? [], rows));

  return {
    async loadLatest(id) {
      try {
        const rows = await o.fetch(id);
        const onPage = new Set(rows.map((r) => r.id));
        o.set(id, mergeThread(expireOrphans(o.get(id) ?? [], onPage, id, now()), rows));
        if (!more.has(id)) more.set(id, rows.length >= PAGE);
      } catch (e) {
        o.onError?.(e);
      }
    },
    async loadOlder(id) {
      if (!more.get(id) || busy.has(id)) return;
      const rows = o.get(id) ?? [];
      if (!rows.length) return;
      const before = Math.min(...rows.map((r) => r.startedAt));
      busy.add(id);
      try {
        const page = await o.fetch(id, before);
        merge(id, page);
        more.set(id, page.length >= PAGE);
      } catch (e) {
        o.onError?.(e);
      } finally {
        busy.delete(id);
      }
    },
  };
}
