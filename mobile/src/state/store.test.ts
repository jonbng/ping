import { beforeEach, expect, test } from "bun:test";
import type { Friend, MessageRow } from "../api/client";
import { useStore } from "./store";

const ME = "me";
const F = "f";
const G = "g";

function friend(id: string): Friend {
  return { id, name: id, color: "#ff6b4a", eyes: "dots", shape: "round", lastMessageAt: null, unheard: 0 } as Friend;
}

function row(id: string, startedAt: number): MessageRow {
  return {
    id,
    from: F,
    to: ME,
    startedAt,
    endedAt: startedAt + 1000,
    durationMs: 1000,
    truncated: false,
    transcript: "x",
    transcriptStatus: "done",
    heard: true,
    levels: "",
  };
}

beforeEach(() => {
  useStore.getState().setFriends([friend(F), friend(G)]);
  useStore.setState({
    me: { id: ME, name: "me", color: "#000000", eyes: "dots", shape: "round", code: "x" } as never,
    threads: {},
    mode: "focus",
    focusedId: F,
  });
});

const started = (msgId: string, from: string, to: string, at = 5000) =>
  useStore.getState().applyEvent({ type: "message", phase: "started", msgId, from, to, at });

test("started to me from the focused friend: a live '…' row, created even if the thread wasn't loaded", () => {
  started("m1", F, ME);
  const t = useStore.getState().threads[F];
  expect(t.length).toBe(1);
  expect(t[0]).toMatchObject({
    id: "m1",
    from: F,
    to: ME,
    startedAt: 5000,
    endedAt: null,
    durationMs: null,
    transcriptStatus: "pending",
    heard: false,
  });
});

test("started: prepended to a loaded thread, once per msgId", () => {
  useStore.getState().setThread(F, [row("old", 1000)]);
  started("m1", F, ME);
  started("m1", F, ME);
  expect(useStore.getState().threads[F].map((r) => r.id)).toEqual(["m1", "old"]);
});

test("started from someone not focused: only into a thread that's already loaded", () => {
  started("m1", G, ME);
  expect(useStore.getState().threads[G]).toBeUndefined();
  useStore.getState().setThread(G, [row("old", 1000)]);
  started("m2", G, ME);
  expect(useStore.getState().threads[G].map((r) => r.id)).toEqual(["m2", "old"]);
});

test("started from me (the relay's echo): no row (useTalk adds mine after the cue)", () => {
  started("m1", ME, F);
  expect(useStore.getState().threads[F]).toBeUndefined();
});

test("a partial that arrives before the bubble is applied when the bubble is added", () => {
  useStore.getState().applyEvent({ type: "transcript", msgId: "live", status: "partial", text: "so far" });
  expect(useStore.getState().threads[F]).toBeUndefined();
  useStore.getState().setThread(F, [
    {
      id: "live",
      from: ME,
      to: F,
      startedAt: 5,
      endedAt: null,
      durationMs: null,
      truncated: false,
      transcript: null,
      transcriptStatus: "pending",
      heard: true,
      levels: "",
    },
  ]);
  expect(useStore.getState().threads[F][0]).toMatchObject({ transcriptStatus: "partial", transcript: "so far" });
  useStore.getState().applyEvent({ type: "transcript", msgId: "live", status: "partial", text: "so far today" });
  expect(useStore.getState().threads[F][0]!.transcript).toBe("so far today");
  useStore.getState().applyEvent({ type: "transcript", msgId: "live", status: "done", text: "so far today." });
  useStore.getState().applyEvent({ type: "transcript", msgId: "live", status: "partial", text: "late" });
  expect(useStore.getState().threads[F][0]).toMatchObject({ transcriptStatus: "done", transcript: "so far today." });
});

test("started doesn't count unheard; ended reconciles the placeholder; discarded removes it", () => {
  started("m1", F, ME, 5000);
  expect(useStore.getState().friends.find((f) => f.id === F)!.unheard).toBe(0);
  useStore.getState().applyEvent({ type: "message", phase: "ended", msgId: "m1", from: F, to: ME, at: 7000, durationMs: 2000 });
  const t = useStore.getState().threads[F];
  expect(t.length).toBe(1);
  expect(t[0]).toMatchObject({ id: "m1", startedAt: 5000, endedAt: 7000, durationMs: 2000 });
  expect(useStore.getState().friends.find((f) => f.id === F)!.unheard).toBe(1);

  started("m2", F, ME, 8000);
  useStore.getState().applyEvent({ type: "message", phase: "discarded", msgId: "m2", from: F, to: ME, at: 8100 });
  expect(useStore.getState().threads[F].map((r) => r.id)).toEqual(["m1"]);
});

test("heard before ended (played live): the placeholder keeps heard through ended", () => {
  started("m1", F, ME, 5000);
  useStore.getState().applyEvent({ type: "heard", msgId: "m1", from: F });
  useStore.getState().applyEvent({ type: "message", phase: "ended", msgId: "m1", from: F, to: ME, at: 7000, durationMs: 2000 });
  expect(useStore.getState().threads[F][0].heard).toBe(true);
});

// ---- live talk (spec 2026-12-05 §5) ----
const fr = (id: string) => useStore.getState().friends.find((f) => f.id === id)!;

test("presence and latches land on the friend; leaving clears their latches", () => {
  const s = useStore.getState();
  s.applyEvent({ type: "presence", friendId: F, here: true });
  s.applyEvent({ type: "latch", by: F, with: ME, on: true });
  s.applyLatch(ME, F, true);
  expect(fr(F)).toMatchObject({ here: true, theirLatch: true, myLatch: true });
  s.applyEvent({ type: "latch", by: F, with: G, on: true }); // not about me: ignored
  expect(fr(G).theirLatch).toBeUndefined();
  s.applyEvent({ type: "presence", friendId: F, here: false });
  expect(fr(F)).toMatchObject({ here: false, theirLatch: false, myLatch: false });
});

test("latching to someone else clears my old latch", () => {
  const s = useStore.getState();
  s.applyLatch(ME, F, true);
  s.applyLatch(ME, G, true);
  expect(fr(F).myLatch).toBe(false);
  expect(fr(G).myLatch).toBe(true);
});

test("live events upsert the stretch under the other person and bump them when it opens", () => {
  const s = useStore.getState();
  useStore.setState({ order: [G, F], stretches: {} });
  const stretch = { id: "s", a: ME, b: F, startedAt: 1, endedAt: null, summary: null, status: "open" as const, utterances: [] };
  s.applyEvent({ type: "live", stretch });
  expect(useStore.getState().order[0]).toBe(F);
  s.applyEvent({ type: "live", stretch: { ...stretch, status: "done", endedAt: 2 } });
  expect(useStore.getState().stretches[F]!.map((x) => x.status)).toEqual(["done"]);
});

test("a held event marks that message held", () => {
  useStore.getState().setThread(F, [row("m1", 1000)]);
  useStore.getState().applyEvent({ type: "held", msgId: "m1", from: F, to: ME });
  expect(useStore.getState().threads[F][0].held).toBe(true);
  // unknown msgId: nothing changes
  const before = useStore.getState().threads;
  useStore.getState().applyEvent({ type: "held", msgId: "zz", from: F, to: ME });
  expect(useStore.getState().threads).toBe(before);
});

test("a profile event carries the friend's new sound", () => {
  const sound = { v: 1 as const, voice: "bell" as const, motif: "up" as const, pitch: "low" as const };
  const f = useStore.getState().friends.find((x) => x.id === F)!;
  useStore.getState().applyEvent({ type: "profile", user: { ...f, sound } });
  expect(useStore.getState().friends.find((x) => x.id === F)!.sound).toEqual(sound);
});
