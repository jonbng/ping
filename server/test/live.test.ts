import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db";
import { inPair, isAbandonedStretch, LiveState, transcriptText } from "../src/live";
import { BunLiveLog } from "../src/liveLog.bun";

function state() {
  const events: string[] = [];
  const timers: { fn: () => void; dead: boolean }[] = [];
  let t = 1000;
  let n = 0;
  const s = new LiveState({
    graceMs: 5000,
    now: () => t,
    setTimer: (fn) => {
      const h = { fn, dead: false };
      timers.push(h);
      return h;
    },
    clearTimer: (h) => {
      if (h) (h as { dead: boolean }).dead = true;
    },
    onLatch: (by, w, on) => events.push(`latch ${by}->${w} ${on}`),
    onOpened: (a, b, at) => {
      events.push(`open ${a}${b} @${at}`);
      return `s${++n}`;
    },
    onClosed: (id, a, b, at) => events.push(`close ${id} ${a}${b} @${at}`),
  });
  const fire = () => timers.filter((h) => !h.dead).forEach((h) => ((h.dead = true), h.fn()));
  return { s, events, fire, setNow: (v: number) => (t = v) };
}

describe("LiveState", () => {
  test("first latch opens a stretch; it closes after the grace once nobody is latched", () => {
    const { s, events, fire, setNow } = state();
    s.latch("A", "B", true);
    s.latch("B", "A", true);
    expect(s.stretchBetween("B", "A")).toBe("s1");
    expect(s.inStretch("A")).toBe(true);
    setNow(2000);
    s.latch("A", "B", false);
    fire(); // B is still latched: no close timer was armed
    expect(s.stretchBetween("A", "B")).toBe("s1");
    setNow(3000);
    s.latch("B", "A", false);
    fire();
    expect(s.stretchBetween("A", "B")).toBeUndefined();
    expect(events).toEqual([
      "latch A->B true",
      "open AB @1000",
      "latch B->A true",
      "latch A->B false",
      "latch B->A false",
      "close s1 AB @3000",
    ]);
  });

  test("re-latching within the grace keeps the same stretch", () => {
    const { s, events, fire } = state();
    s.latch("A", "B", true);
    s.latch("A", "B", false);
    s.latch("A", "B", true);
    fire();
    expect(s.stretchBetween("A", "B")).toBe("s1");
    expect(events.filter((e) => e.startsWith("open")).length).toBe(1);
  });

  test("one latch per person: latching to someone else releases the first", () => {
    const { s, events } = state();
    s.latch("A", "B", true);
    s.latch("A", "C", true);
    expect(s.latchedWith("A")).toBe("C");
    expect(events).toContain("latch A->B false");
  });

  test("release drops the person's latch and latches on them", () => {
    const { s, fire } = state();
    s.latch("A", "B", true);
    s.latch("B", "A", true);
    s.release("B");
    expect(s.latchedWith("A")).toBeUndefined();
    expect(s.latchedWith("B")).toBeUndefined();
    fire();
    expect(s.inStretch("A")).toBe(false);
  });

  test("unlatching someone you're not latched to does nothing", () => {
    const { s, events } = state();
    s.latch("A", "B", false);
    expect(events).toEqual([]);
  });

  test("a snapshot restores a latched stretch without emitting, and grace still closes it", () => {
    const a = state();
    a.s.latch("A", "B", true);
    a.s.latch("B", "A", true);
    const live = a.s.snapshot();
    const b = state();
    b.s.hydrate(live);
    expect(b.events).toEqual([]);
    expect(b.s.latchedWith("A")).toBe("B");
    expect(b.s.latchedWith("B")).toBe("A");
    expect(b.s.stretchBetween("A", "B")).toBe("s1");
    b.s.latch("A", "B", false);
    b.s.latch("B", "A", false);
    const grace = b.s.snapshot();
    expect(grace.latches).toEqual([]);
    expect(grace.open[0]?.closeAt).toBe(6000);
    const c = state();
    c.s.hydrate(grace);
    c.s.latch("A", "B", true); // inside the grace: same stretch, no second open
    expect(c.s.stretchBetween("A", "B")).toBe("s1");
    expect(c.events.filter((e) => e.startsWith("open"))).toEqual([]);
    c.s.latch("A", "B", false);
    const again = c.s.snapshot();
    const d = state();
    d.s.hydrate(again);
    d.setNow(6000);
    expect(d.s.sweepGrace()).toBeUndefined();
    expect(d.s.stretchBetween("A", "B")).toBeUndefined();
    expect(d.events).toEqual(["close s1 AB @1000"]);
  });
});

test("isAbandonedStretch skips a kept id and other pairs", () => {
  expect(isAbandonedStretch({ id: "s", a: "A", b: "B" })).toBe(true);
  expect(isAbandonedStretch({ id: "s", a: "A", b: "B" }, { keep: new Set(["s"]) })).toBe(false);
  expect(isAbandonedStretch({ id: "s", a: "A", b: "B" }, { a: "C", b: "D" })).toBe(false);
  expect(isAbandonedStretch({ id: "s", a: "B", b: "A" }, { a: "A", b: "B" })).toBe(true);
});

describe("LiveLog", () => {
  const pcm = new Uint8Array(3200); // 100 ms

  test("utterances keep text only; the stretch is ready once nothing is pending", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-"));
    const log = new BunLiveLog(openDb(":memory:"), dir);
    const id = log.open("A", "B", 100);
    await log.addUtterance({ id: "u1", stretchId: id, speaker: "A", startedAt: 200, endedAt: 300, pcm });
    await log.addUtterance({ id: "u2", stretchId: id, speaker: "B", startedAt: 150, endedAt: 400, pcm });
    const path = (await log.utterancePath("u1"))!;
    expect(await Bun.file(path).exists()).toBe(true);
    await log.close(id, 500);
    expect(await log.readyToFinish(id)).toBe(false);
    expect(await log.setUtterance("u1", "done", "hi")).toBe(id);
    expect(await Bun.file(path).exists()).toBe(false);
    await log.setUtterance("u2", "done", "hey");
    expect(await log.readyToFinish(id)).toBe(true);
    await log.finish(id, null);
    const s = (await log.get(id))!;
    expect(s.status).toBe("done");
    expect(s.utterances.map((u) => u.id)).toEqual(["u2", "u1"]); // by start time
    expect(transcriptText(s, (x) => x.toLowerCase())).toBe("b: hey\na: hi");
    expect((await log.page("B", "A")).map((x) => x.id)).toEqual([id]);
    expect(await log.page("A", "C")).toEqual([]);
  });

  test("startup: open stretches close at their last utterance; pending ones without audio fail", async () => {
    const dir = mkdtempSync(join(tmpdir(), "live-"));
    const log = new BunLiveLog(openDb(":memory:"), dir);
    const id = log.open("A", "B", 100);
    await log.addUtterance({ id: "u1", stretchId: id, speaker: "A", startedAt: 200, endedAt: 900, pcm });
    await Bun.file((await log.utterancePath("u1"))!).delete();
    const other = log.open("C", "D", 50);
    expect(await log.closeAbandoned({ a: "C", b: "D" })).toEqual([other]);
    expect((await log.get(id))!.status).toBe("open");
    expect(await log.closeAbandoned({ keep: new Set([id]) })).toEqual([]);
    expect(await log.closeAbandoned()).toEqual([id]);
    expect((await log.get(id))!.endedAt).toBe(900);
    expect(await log.pendingUtterances()).toEqual([]);
    expect((await log.get(id))!.utterances[0]!.status).toBe("failed");
    expect(await log.readyToFinish(id)).toBe(true);
    // A scoped sweep fails only that pair. The other pair's missing audio stays pending.
    const keep = log.open("C", "D", 50);
    await log.addUtterance({ id: "u9", stretchId: keep, speaker: "C", startedAt: 200, endedAt: 300, pcm });
    await Bun.file((await log.utterancePath("u9"))!).delete();
    expect(inPair("C", "D", { a: "D", b: "C" })).toBe(true);
    expect(await log.pendingUtterances({ a: "A", b: "B" })).toEqual([]);
    expect((await log.get(keep))!.utterances[0]!.status).toBe("pending");
    expect(await log.pendingUtterances({ a: "C", b: "D" })).toEqual([]);
    expect((await log.get(keep))!.utterances[0]!.status).toBe("failed");
    expect(await log.pendingStretches({ a: "Z", b: "Y" })).toEqual([]);
  });
});
