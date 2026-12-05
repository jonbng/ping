import { beforeEach, describe, expect, test } from "bun:test";
import { DeliveryQueue } from "../src/deliveryQueue";

// Manual timer stub: advance(ms) fires due timers in order.
function fakeTimers() {
  let now = 0;
  let id = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimer: (fn: () => void, ms: number) => {
      timers.set(++id, { at: now + ms, fn });
      return id;
    },
    clearTimer: (h: unknown) => void timers.delete(h as number),
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = target;
    },
  };
}

describe("DeliveryQueue", () => {
  let delivered: string[];
  let t: ReturnType<typeof fakeTimers>;
  let q: DeliveryQueue;

  beforeEach(() => {
    delivered = [];
    t = fakeTimers();
    q = new DeliveryQueue({
      deliver: (r, m) => delivered.push(`${r}:${m}`),
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
    });
  });

  test("second message waits for the first to be played", () => {
    q.enqueue("B", "m1");
    q.enqueue("B", "m2");
    expect(delivered).toEqual(["B:m1"]);
    q.onRxConnected("B", "m1");
    q.onMessageEnded("m1");
    q.onPlayed("B", "m1");
    expect(delivered).toEqual(["B:m1", "B:m2"]);
    expect(q.current("B")).toBe("m2");
  });

  test("without a played ack, next is delivered 5 s after the end", () => {
    q.enqueue("B", "m1");
    q.enqueue("B", "m2");
    q.onRxConnected("B", "m1");
    q.onMessageEnded("m1");
    t.advance(4_999);
    expect(delivered).toEqual(["B:m1"]);
    t.advance(1);
    expect(delivered).toEqual(["B:m1", "B:m2"]);
  });

  test("messages to a transmitting receiver wait until it stops", () => {
    q.setTransmitting("B", true);
    q.enqueue("B", "m1");
    expect(delivered).toEqual([]);
    expect(q.pending("B")).toEqual(["m1"]);
    q.setTransmitting("B", false);
    expect(delivered).toEqual(["B:m1"]);
  });

  test("receiver that never connects is skipped after 30 s", () => {
    q.enqueue("B", "m1");
    q.enqueue("B", "m2");
    t.advance(29_999);
    expect(delivered).toEqual(["B:m1"]);
    t.advance(1);
    expect(delivered).toEqual(["B:m1", "B:m2"]);
  });

  test("connecting cancels the connect timeout", () => {
    q.enqueue("B", "m1");
    q.enqueue("B", "m2");
    q.onRxConnected("B", "m1");
    t.advance(60_000); // still streaming, no end yet
    expect(delivered).toEqual(["B:m1"]);
  });

  test("end that arrives before the receiver connects still advances after connect timeout or ack", () => {
    q.enqueue("B", "m1");
    q.onMessageEnded("m1"); // short message, ended before rx connected
    q.enqueue("B", "m2");
    q.onRxConnected("B", "m1");
    q.onPlayed("B", "m1");
    expect(delivered).toEqual(["B:m1", "B:m2"]);
  });

  test("stale played ack for a non-current message is ignored", () => {
    q.enqueue("B", "m1");
    q.enqueue("B", "m2");
    q.onPlayed("B", "zzz");
    expect(delivered).toEqual(["B:m1"]);
  });

  test("transmitting is counted per socket: a fast re-press keeps the hold", () => {
    q.setTransmitting("B", true); // first press
    q.setTransmitting("B", true); // second press before the first socket closed
    q.enqueue("B", "m1");
    q.setTransmitting("B", false); // first socket closes
    expect(delivered).toEqual([]);
    q.setTransmitting("B", false);
    expect(delivered).toEqual(["B:m1"]);
  });

  test("an undeliverable wake frees the queue immediately instead of after 30 s", () => {
    q.enqueue("B", "m1");
    q.enqueue("B", "m2");
    q.onUndeliverable("B", "m1");
    expect(delivered).toEqual(["B:m1", "B:m2"]);
  });

  test("an end arriving after the connect timeout gave up is not remembered", () => {
    q.enqueue("B", "m1");
    t.advance(30_000);
    q.onMessageEnded("m1");
    expect(q.trackedMessageCount()).toBe(0);
  });

  test("queues are independent per receiver", () => {
    q.enqueue("B", "m1");
    q.enqueue("C", "m2");
    expect(delivered).toEqual(["B:m1", "C:m2"]);
  });

  test("onFinished reports played / undeliverable / connect_timeout / no_ack", () => {
    const fin: string[] = [];
    const t2 = fakeTimers();
    const q2 = new DeliveryQueue({
      deliver: () => {},
      setTimer: t2.setTimer,
      clearTimer: t2.clearTimer,
      onFinished: (r, m, why) => fin.push(`${r}:${m}:${why}`),
    });
    q2.enqueue("B", "p1");
    q2.onRxConnected("B", "p1");
    q2.onPlayed("B", "p1");
    q2.enqueue("B", "u1");
    q2.onUndeliverable("B", "u1");
    q2.enqueue("B", "c1");
    t2.advance(30_000);
    q2.enqueue("B", "n1");
    q2.onRxConnected("B", "n1");
    q2.onMessageEnded("n1");
    t2.advance(5_000);
    expect(fin).toEqual(["B:p1:played", "B:u1:undeliverable", "B:c1:connect_timeout", "B:n1:no_ack"]);
  });

  test("held frees the queue and wakes the next message", () => {
    const fin: string[] = [];
    const t2 = fakeTimers();
    const got: string[] = [];
    const q2 = new DeliveryQueue({
      deliver: (r, m) => got.push(`${r}:${m}`),
      setTimer: t2.setTimer,
      clearTimer: t2.clearTimer,
      onFinished: (r, m, why) => fin.push(`${r}:${m}:${why}`),
    });
    q2.enqueue("B", "h1");
    q2.enqueue("B", "h2");
    q2.onRxConnected("B", "h1");
    q2.onMessageEnded("h1");
    q2.onHeld("B", "h2"); // not current: ignored
    expect(got).toEqual(["B:h1"]);
    q2.onHeld("B", "h1");
    expect(got).toEqual(["B:h1", "B:h2"]);
    expect(q2.current("B")).toBe("h2");
    expect(fin).toEqual(["B:h1:held"]);
    t2.advance(5_000); // the end-ack fallback of h1 was cancelled
    expect(fin).toEqual(["B:h1:held"]);
  });

  test("an onFinished that throws does not stall the next queued message", () => {
    const got: string[] = [];
    const logs: string[] = [];
    const t2 = fakeTimers();
    const q2 = new DeliveryQueue({
      deliver: (r, m) => got.push(`${r}:${m}`),
      setTimer: t2.setTimer,
      clearTimer: t2.clearTimer,
      log: (l) => logs.push(l),
      onFinished: () => {
        throw new Error("db down");
      },
    });
    q2.enqueue("B", "a");
    q2.enqueue("B", "b");
    q2.onUndeliverable("B", "a");
    expect(got).toEqual(["B:a", "B:b"]);
    expect(logs[0]).toMatch(/\[queue\] onFinished FAILED .*db down/);
  });
});
