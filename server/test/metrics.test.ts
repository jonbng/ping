import { describe, expect, test } from "bun:test";
import { computeBreakdown, formatLine, MetricsBook } from "../src/metrics";

describe("computeBreakdown", () => {
  const server = { relayStart: 10_000, pushSent: 10_050, pushVia: "fcm", rxAccepted: 10_600 };
  const sender = { rttMs: 40, marks: { press: 0, startSent: 5, mic: 180 } };
  const receiver = {
    rttMs: 60,
    marks: { woken: 0, rxConnected: 200, audioActive: 380, firstAudioOut: 450, firstWordSeq0Played: 1 },
  };

  test("anchors device marks to the relay clock", () => {
    const b = computeBreakdown(server, sender, receiver);
    // T0 = 10000 - 20 - 5 = 9975; T3 = 10600 + 30 - 200 = 10430; T6 = 10430 + 450 = 10880
    expect(b.total).toBe(905);
    expect(b.pressToRelay).toBe(25);
    expect(b.relayToPush).toBe(50);
    expect(b.pushToWoken).toBe(380);
    expect(b.wokenToRx).toBe(200);
    expect(b.rxToAudioActive).toBe(180);
    expect(b.audioActiveToFirstOut).toBe(70);
    expect(b.senderMicWait).toBe(180);
    expect(b.seq0Played).toBe(true);
  });

  test("formatLine includes msgId, via and total", () => {
    const line = formatLine("m1", computeBreakdown(server, sender, receiver), "fcm");
    expect(line).toContain("m1");
    expect(line).toContain("via=fcm");
    expect(line).toContain("total=905ms");
    expect(line).toContain("rtt tx=40 rx=60");
    expect(line).not.toContain("RTT-MISSING");
  });

  test("formatLine flags a missing RTT, which makes the anchoring unreliable", () => {
    const b = computeBreakdown(server, sender, { ...receiver, rttMs: 0 });
    expect(formatLine("m1", b, "fcm")).toContain("RTT-MISSING");
  });

  test("formatLine shows sub-millisecond RTTs instead of rounding them to 0", () => {
    const b = computeBreakdown(server, { ...sender, rttMs: 0.6 }, receiver);
    expect(formatLine("m1", b, "fcm")).toContain("rtt tx=0.6 rx=60");
  });
});

describe("computeBreakdown steady sample (mid-sentence)", () => {
  // A live utterance over /ctl: no rxAccepted (t3 anchors at pushSent), steady frame 100 (~2 s in).
  const server = { relayStart: 10_000, pushSent: 10_050, pushVia: "live", steadyFrameAt: 12_200 };
  const sender = { rttMs: 40, marks: { press: 0, startSent: 5, mic: 180 } };
  const receiver = { rttMs: 60, marks: { woken: 0, steadyOut: 2_500, steadySeq: 100 } };

  test("steady = capture→relay (net) + relay→speaker (play)", () => {
    const b = computeBreakdown(server, sender, receiver);
    // T0 = 9975, T3 = 10_050 + 30 = 10_080; played = 12_580; captured = 9975 + 180 + 2000 = 12_155.
    expect(b.steadyPlay).toBe(380);
    expect(b.steadyNet).toBe(45);
    expect(b.steadyTotal).toBe(425);
    expect(formatLine("u1", b, "live")).toContain("steady 425ms (net 45 · play 380)");
  });

  test("without sender marks only the relay→speaker leg is honest", () => {
    const b = computeBreakdown(server, { rttMs: 40, marks: {} }, receiver);
    expect(b.steadyPlay).toBe(380);
    expect(b.steadyNet).toBeUndefined();
    expect(b.steadyTotal).toBeUndefined();
    expect(formatLine("u1", b, "live")).toContain("steady play 380ms");
    expect(formatLine("u1", b, "live")).not.toContain("steady 380ms");
  });

  test("no sample (a short utterance, or the frame never played) leaves steady out entirely", () => {
    const b = computeBreakdown(server, sender, { rttMs: 60, marks: { woken: 0 } });
    expect(b.steadyPlay).toBeUndefined();
    expect(formatLine("u1", b, "live")).not.toContain("steady");
  });
});

describe("MetricsBook", () => {
  test("sweep drops entries older than maxAgeMs, including never-completed ones", () => {
    let now = 0;
    const book = new MetricsBook(undefined, () => {}, () => now);
    book.server("old", { relayStart: 1 });
    now = 1_000;
    book.server("new", { relayStart: 2 });
    now = 600_500;
    book.sweep(600_000);
    expect(book.size).toBe(1);
  });

  test("recent returns completed entries oldest first, capped", () => {
    const book = new MetricsBook(undefined, () => {});
    const complete = (id: string) => {
      book.server(id, { relayStart: 10_000, pushSent: 10_050, pushVia: "fcm", rxAccepted: 10_600 });
      book.report(id, "sender", { rttMs: 40, marks: { press: 0, startSent: 5, mic: 180 } });
      book.report(id, "receiver", { rttMs: 60, marks: { woken: 0, rxConnected: 200, firstAudioOut: 450 } });
    };
    complete("a");
    complete("b");
    book.server("incomplete", { relayStart: 1, pushSent: 2, pushVia: "fcm" });
    complete("c");
    expect(book.recent(10).map((e) => e.msgId)).toEqual(["a", "b", "c"]);
    expect(book.recent(2).map((e) => e.msgId)).toEqual(["b", "c"]);
    for (const e of book.recent(10)) expect(typeof e.breakdown.total).toBe("number");
  });

  test("a live delivery logs without a sender report (latched utterances post none of their own)", () => {
    const book = new MetricsBook(undefined, () => {});
    book.server("u1", { relayStart: 1, pushSent: 2, pushVia: "live" });
    book.report("u1", "receiver", { rttMs: 60, marks: { woken: 0, firstAudioOut: 300 } });
    book.server("cold", { relayStart: 1, pushSent: 2, pushVia: "fcm" });
    book.report("cold", "receiver", { rttMs: 60, marks: { woken: 0, firstAudioOut: 300 } });
    expect(book.recent(10).map((e) => e.msgId)).toEqual(["u1"]);
  });
});
