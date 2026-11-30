import { describe, expect, test } from "bun:test";
import { formatSummary, summarize } from "../src/benchStats";
import { computeBreakdown, type MetricsEntry } from "../src/metrics";

function entry(total: number, receiverExtra: Record<string, number> = {}, senderExtra: Record<string, number> = {}): MetricsEntry {
  const server = { relayStart: 10_000, pushSent: 10_000, pushVia: "fcm", rxAccepted: 10_000 };
  const sender = { rttMs: 0, marks: { press: 0, startSent: 0, mic: 0, ...senderExtra } };
  // With zero RTTs and rxConnected = woken, total = firstAudioOut - woken.
  const receiver = { rttMs: 0, marks: { woken: 0, rxConnected: 0, firstAudioOut: total, firstWordSeq0Played: 1, ...receiverExtra } };
  return {
    msgId: `m${total}`,
    at: "",
    createdAt: 0,
    server,
    sender,
    receiver,
    breakdown: computeBreakdown(server, sender, receiver),
  };
}

describe("summarize", () => {
  test("median, p90 and max per breakdown field (nearest rank)", () => {
    const rows = summarize([100, 200, 300, 400, 500].map((t) => entry(t)));
    expect(rows.find((r) => r.name === "total")).toEqual({ name: "total", n: 5, median: 300, p90: 500, max: 500 });
    expect(rows.find((r) => r.name === "rttTx")).toBeUndefined();
  });

  test("device marks appear only when present", () => {
    expect(summarize([entry(100)]).find((r) => r.name === "dnsMs")).toBeUndefined();
    const rows = summarize([entry(100, { dnsMs: 12, underruns: 0 }, { micCreated: 30, micStarted: 90 })]);
    expect(rows.find((r) => r.name === "dnsMs")?.median).toBe(12);
    expect(rows.find((r) => r.name === "underruns")?.median).toBe(0);
    expect(rows.find((r) => r.name === "press→micStarted")?.median).toBe(90);
  });
});

describe("formatSummary", () => {
  test("reports seq0 and missed counts", () => {
    const s = formatSummary(summarize([entry(100)]), { played: 5, total: 5 }, 0);
    expect(s).toContain("seq0 5/5");
    expect(s).toContain("missed 0");
    expect(s).toContain("total");
  });
});
