import { describe, expect, test } from "bun:test";
import { MessageStore, type Subscriber } from "../src/messageStore";

const meta = (msgId = "m1") => ({
  msgId,
  from: "A",
  to: "B",
  senderName: "Alice",
  codec: "pcm16/16000" as const,
  startedAt: 0,
});
const f = (n: number) => new Uint8Array([n]);

function recorder() {
  const frames: number[] = [];
  const ends: boolean[] = [];
  const sub: Subscriber = { onFrame: (b) => frames.push(b[0]!), onEnd: (t) => ends.push(t) };
  return { frames, ends, sub };
}

describe("MessageStore", () => {
  test("late subscriber gets buffered frames in order, then live, then end", async () => {
    const s = new MessageStore({});
    s.start(meta());
    s.append("m1", f(0));
    s.append("m1", f(1));
    s.append("m1", f(2));
    const r = recorder();
    await s.subscribe("m1", r.sub);
    expect(r.frames).toEqual([0, 1, 2]);
    s.append("m1", f(3));
    expect(r.frames).toEqual([0, 1, 2, 3]);
    s.end("m1");
    expect(r.ends).toEqual([false]);
  });

  test("subscriber after end gets all frames and end immediately", async () => {
    const s = new MessageStore({});
    s.start(meta());
    s.append("m1", f(7));
    s.end("m1", true);
    const r = recorder();
    await s.subscribe("m1", r.sub);
    expect(r.frames).toEqual([7]);
    expect(r.ends).toEqual([true]);
  });

  test("duplicate start throws", () => {
    const s = new MessageStore({});
    s.start(meta());
    expect(() => s.start(meta())).toThrow();
  });

  test("subscribe before start waits for start", async () => {
    const s = new MessageStore({ waitForStartMs: 500 });
    const r = recorder();
    const p = s.subscribe("m1", r.sub);
    setTimeout(() => {
      s.start(meta());
      s.append("m1", f(1));
    }, 30);
    await p;
    await Bun.sleep(5);
    expect(r.frames).toEqual([1]);
  });

  test("subscribe for a never-started message rejects with unknown_msg", async () => {
    const s = new MessageStore({ waitForStartMs: 40 });
    await expect(s.subscribe("nope", recorder().sub)).rejects.toThrow("unknown_msg");
  });

  test("unsubscribe stops delivery", async () => {
    const s = new MessageStore({});
    s.start(meta());
    const r = recorder();
    const off = await s.subscribe("m1", r.sub);
    off();
    s.append("m1", f(1));
    expect(r.frames).toEqual([]);
  });

  test("sweep drops messages ended more than retentionMs ago", () => {
    let now = 0;
    const s = new MessageStore({ now: () => now, retentionMs: 600_000 });
    s.start(meta("old"));
    s.start(meta("new"));
    s.end("old");
    now = 1;
    s.end("new");
    now = 600_001;
    s.sweep();
    expect(s.get("old")).toBeUndefined();
    expect(s.get("new")).toBeDefined();
  });
});
