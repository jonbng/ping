import { describe, expect, test } from "bun:test";
import type { MessageRow } from "../api/client";
import {
  canReplay,
  isUnheard,
  createThreadLoader,
  durationLabel,
  fmtDuration,
  expireOrphans,
  isLive,
  justEnded,
  mergeThread,
  ORPHAN_MS,
  PAGE,
  transcriptLabel,
} from "./threadData";

const ME = "me";
const F = "f";

function row(id: string, startedAt: number, over: Partial<MessageRow> = {}): MessageRow {
  return {
    id,
    from: F,
    to: ME,
    startedAt,
    endedAt: startedAt + 2000,
    durationMs: 2000,
    truncated: false,
    transcript: "hi",
    transcriptStatus: "done",
    heard: false,
    levels: "AAAA",
    ...over,
  };
}

test("mergeThread keeps streamed text while the relay still says pending", () => {
  const have = row("a", 0, { transcriptStatus: "partial", transcript: "so far" });
  const [out] = mergeThread([have], [row("a", 0, { transcriptStatus: "pending", transcript: null })]);
  expect([out!.transcriptStatus, out!.transcript]).toEqual(["partial", "so far"]);
  const [done] = mergeThread([have], [row("a", 0, { transcriptStatus: "done", transcript: "final" })]);
  expect([done!.transcriptStatus, done!.transcript]).toEqual(["done", "final"]);
});

test("mergeThread keeps placeholder/live rows the fetch didn't return", () => {
  const placeholder = row("p", 9000, { from: ME, to: F, endedAt: null, durationMs: null, transcriptStatus: "pending", levels: "" });
  const out = mergeThread([placeholder], [row("b", 5000), row("a", 1000)]);
  expect(out.map((r) => r.id)).toEqual(["p", "b", "a"]);
});

test("mergeThread dedupes by id and orders newest first", () => {
  const out = mergeThread([row("b", 5000), row("c", 7000)], [row("c", 7000), row("a", 1000), row("b", 5000)]);
  expect(out.map((r) => r.id)).toEqual(["c", "b", "a"]);
});

test("mergeThread: equal startedAt keeps a stable order by id", () => {
  const out = mergeThread([row("x", 5000)], [row("y", 5000)]);
  expect(out.map((r) => r.id)).toEqual(["y", "x"]);
  expect(mergeThread([row("y", 5000)], [row("x", 5000)]).map((r) => r.id)).toEqual(["y", "x"]);
});

test("mergeThread: the fetched row wins, but never loses what events already told us", () => {
  // A transcript / heard event landed while the page was in flight; the page is older news.
  const store = row("a", 1000, { transcriptStatus: "done", transcript: "hello", heard: true });
  const fetched = row("a", 1000, { transcriptStatus: "pending", transcript: null, heard: false, levels: "BBBB" });
  const [m] = mergeThread([store], [fetched]);
  expect(m.transcriptStatus).toBe("done");
  expect(m.transcript).toBe("hello");
  expect(m.heard).toBe(true);
  expect(m.levels).toBe("BBBB");
});

test("mergeThread: a placeholder reconciled by the fetch takes the relay's fields", () => {
  const placeholder = row("p", 9000, { endedAt: null, durationMs: null, transcriptStatus: "pending", transcript: null, levels: "" });
  const fetched = row("p", 8990, { transcriptStatus: "none", transcript: null });
  const [m] = mergeThread([placeholder], [fetched]);
  expect(m.endedAt).toBe(8990 + 2000);
  expect(m.durationMs).toBe(2000);
  expect(m.transcriptStatus).toBe("none");
  expect(m.levels).toBe("AAAA");
  expect(m.startedAt).toBe(8990);
});

test("mergeThread: an ended event beats a fetch that still saw the message live", () => {
  const ended = row("p", 9000, { endedAt: 11000, durationMs: 2000, levels: "" });
  const fetched = row("p", 9000, { endedAt: null, durationMs: null, levels: "" });
  const [m] = mergeThread([ended], [fetched]);
  expect(m.endedAt).toBe(11000);
  expect(m.durationMs).toBe(2000);
});

test("fmtDuration: m:ss, at least 0:01 for any sound", () => {
  expect(fmtDuration(0)).toBe("0:00");
  expect(fmtDuration(300)).toBe("0:01");
  expect(fmtDuration(2000)).toBe("0:02");
  expect(fmtDuration(2499)).toBe("0:02");
  expect(fmtDuration(59_600)).toBe("1:00");
  expect(fmtDuration(125_000)).toBe("2:05");
  expect(fmtDuration(-5)).toBe("0:00");
});

test("transcriptLabel: … while pending or live, 'no transcript' for none/failed, else the text", () => {
  expect(transcriptLabel(row("a", 0, { transcriptStatus: "pending", transcript: null }))).toBe("…");
  expect(transcriptLabel(row("a", 0, { transcriptStatus: null, transcript: null }))).toBe("…");
  expect(transcriptLabel(row("a", 0, { transcriptStatus: "none", transcript: null }))).toBe("no transcript");
  expect(transcriptLabel(row("a", 0, { transcriptStatus: "failed", transcript: null }))).toBe("no transcript");
  expect(transcriptLabel(row("a", 0, { transcriptStatus: "done", transcript: "  " }))).toBe("no transcript");
  expect(transcriptLabel(row("a", 0, { transcriptStatus: "done", transcript: " hey there " }))).toBe("hey there");
  expect(transcriptLabel(row("a", 0, { endedAt: null, transcriptStatus: "done", transcript: "x" }))).toBe("…");
  // Streamed text shows as it comes, while it's still being said too.
  expect(transcriptLabel(row("a", 0, { endedAt: null, transcriptStatus: "partial", transcript: " so I was " }))).toBe("so I was");
  expect(transcriptLabel(row("a", 0, { transcriptStatus: "partial", transcript: "" }))).toBe("…");
});

test("durationLabel: finished, live (running), and ' · you' on mine", () => {
  expect(durationLabel(row("a", 0, { durationMs: 4200 }), ME, 0)).toBe("0:04");
  expect(durationLabel(row("a", 1000, { durationMs: null, endedAt: 4000 }), ME, 0)).toBe("0:03");
  expect(durationLabel(row("a", 0, { from: ME, to: F, durationMs: 2000 }), ME, 0)).toBe("0:02 · you");
  const live = row("a", 10_000, { endedAt: null, durationMs: null });
  expect(isLive(live)).toBe(true);
  expect(durationLabel(live, ME, 13_100)).toBe("0:03");
  // Clock skew: never negative.
  expect(durationLabel(live, ME, 9_000)).toBe("0:00");
  expect(durationLabel({ ...live, from: ME, to: F }, ME, 12_000)).toBe("0:02 · you");
});

test("canReplay: only finished messages", () => {
  expect(canReplay(row("a", 0))).toBe(true);
  expect(canReplay(row("a", 0, { endedAt: null }))).toBe(false);
});

function fakeStore() {
  const threads: Record<string, MessageRow[]> = {};
  return {
    threads,
    get: (id: string) => threads[id],
    set: (id: string, rows: MessageRow[]) => {
      threads[id] = rows;
    },
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("loader: latest page merges into a thread that only had a placeholder", async () => {
  const s = fakeStore();
  const placeholder = row("p", 9000, { endedAt: null, durationMs: null, levels: "" });
  s.set(F, [placeholder]);
  const calls: (number | undefined)[] = [];
  const loader = createThreadLoader({
    fetch: async (_f, before) => {
      calls.push(before);
      return [row("b", 5000), row("a", 1000)];
    },
    get: s.get,
    set: s.set,
    now: () => 10_000,
  });
  await loader.loadLatest(F);
  expect(calls).toEqual([undefined]);
  expect(s.threads[F].map((r) => r.id)).toEqual(["p", "b", "a"]);
});

test("loader: an event that lands while the page is in flight is kept", async () => {
  const s = fakeStore();
  const d = deferred<MessageRow[]>();
  const loader = createThreadLoader({ fetch: () => d.promise, get: s.get, set: s.set, now: () => 10_000 });
  const p = loader.loadLatest(F);
  s.set(F, [row("live", 9000, { endedAt: null })]);
  d.resolve([row("a", 1000)]);
  await p;
  expect(s.threads[F].map((r) => r.id)).toEqual(["live", "a"]);
});

test("loader: older pages use before = oldest startedAt, one at a time, and stop when exhausted", async () => {
  const s = fakeStore();
  const full = (start: number) => Array.from({ length: PAGE }, (_, i) => row(`m${start - i}`, start - i));
  const pages: Record<string, MessageRow[]> = {
    latest: full(1000),
    "951": [row("old2", 900), row("old1", 800)],
  };
  const calls: (number | undefined)[] = [];
  let gate = deferred<void>();
  const loader = createThreadLoader({
    fetch: async (_f, before) => {
      calls.push(before);
      if (before !== undefined) await gate.promise;
      return pages[before === undefined ? "latest" : String(before)] ?? [];
    },
    get: s.get,
    set: s.set,
  });
  // Older before the latest page loaded: nothing.
  await loader.loadOlder(F);
  expect(calls).toEqual([]);

  await loader.loadLatest(F);
  expect(s.threads[F].length).toBe(PAGE);
  const a = loader.loadOlder(F);
  const b = loader.loadOlder(F); // in flight: ignored
  gate.resolve();
  await Promise.all([a, b]);
  expect(calls).toEqual([undefined, 951]);
  expect(s.threads[F].length).toBe(PAGE + 2);
  expect(s.threads[F].at(-1)!.id).toBe("old1");

  // A short page means no more history.
  gate = deferred<void>();
  gate.resolve();
  await loader.loadOlder(F);
  expect(calls).toEqual([undefined, 951]);
});

test("loader: a refetch of the latest page doesn't reset 'no more history' or duplicate rows", async () => {
  const s = fakeStore();
  const loader = createThreadLoader({ fetch: async () => [row("a", 1000)], get: s.get, set: s.set });
  await loader.loadLatest(F);
  await loader.loadLatest(F);
  expect(s.threads[F].map((r) => r.id)).toEqual(["a"]);
  let called = false;
  const l2 = createThreadLoader({
    fetch: async (_f, before) => {
      if (before !== undefined) called = true;
      return [row("a", 1000)];
    },
    get: s.get,
    set: s.set,
  });
  await l2.loadLatest(F);
  await l2.loadOlder(F);
  expect(called).toBe(false);
});

test("loader: a failed fetch leaves the thread alone and reports it", async () => {
  const s = fakeStore();
  s.set(F, [row("a", 1000)]);
  const errors: unknown[] = [];
  const loader = createThreadLoader({
    fetch: async () => {
      throw new Error("offline");
    },
    get: s.get,
    set: s.set,
    onError: (e) => errors.push(e),
  });
  await loader.loadLatest(F);
  expect(s.threads[F].map((r) => r.id)).toEqual(["a"]);
  expect(errors.length).toBe(1);
});

test("expireOrphans: their live row missing from the page and older than 5 min is dropped", () => {
  const now = 1_000_000;
  const old = row("old", now - ORPHAN_MS - 1, { endedAt: null, durationMs: null });
  const young = row("young", now - ORPHAN_MS + 1000, { endedAt: null, durationMs: null });
  const mineOld = row("mine", now - 10 * ORPHAN_MS, { from: ME, to: F, endedAt: null, durationMs: null });
  const onPage = row("page", now - 10 * ORPHAN_MS, { endedAt: null, durationMs: null });
  const ended = row("ended", now - 10 * ORPHAN_MS);
  const out = expireOrphans([old, young, mineOld, onPage, ended], new Set(["page"]), F, now);
  expect(out.map((r) => r.id)).toEqual(["young", "mine", "page", "ended"]);
  expect(ORPHAN_MS).toBe(5 * 60_000);
});

test("loader: loadLatest drops orphaned live rows from the friend, keeps mine", async () => {
  const s = fakeStore();
  const now = 10 * ORPHAN_MS;
  s.set(F, [
    row("orphan", now - ORPHAN_MS - 1, { endedAt: null, durationMs: null }),
    row("mine", now - ORPHAN_MS - 1, { from: ME, to: F, endedAt: null, durationMs: null }),
  ]);
  const loader = createThreadLoader({ fetch: async () => [row("a", 1000)], get: s.get, set: s.set, now: () => now });
  await loader.loadLatest(F);
  expect(s.threads[F].map((r) => r.id)).toEqual(["mine", "a"]);
});

test("justEnded: a row that ended (or arrived ended without levels) since the last state", () => {
  const live = row("m", 5000, { endedAt: null, durationMs: null, levels: "" });
  const ended = row("m", 5000, { levels: "" });
  expect(justEnded([live], [ended])).toBe(true);
  expect(justEnded(undefined, [ended])).toBe(true);
  expect(justEnded([], [row("n", 1, { levels: "" })])).toBe(true);
  // A fetched row with levels, an unchanged thread, a transcript update: no.
  expect(justEnded([], [row("n", 1)])).toBe(false);
  expect(justEnded([ended], [ended])).toBe(false);
  expect(justEnded([ended], [{ ...ended, transcriptStatus: "done", transcript: "x" }])).toBe(false);
  expect(justEnded([live], [live])).toBe(false);
});

describe("isUnheard", () => {
  const base = { id: "m", from: "f", to: "me", startedAt: 0, endedAt: 1000, durationMs: 1000, truncated: false,
    transcript: null, transcriptStatus: null, heard: false, levels: "" } as const;
  test("their finished, unheard message", () => expect(isUnheard({ ...base }, "me")).toBe(true));
  test("heard, live, or mine are not", () => {
    expect(isUnheard({ ...base, heard: true }, "me")).toBe(false);
    expect(isUnheard({ ...base, endedAt: null }, "me")).toBe(false);
    expect(isUnheard({ ...base, from: "me" }, "me")).toBe(false);
  });
});
