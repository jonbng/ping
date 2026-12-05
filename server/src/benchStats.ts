// Summaries for the latency bench (scripts/bench.ts): median / p90 / max per segment over many trials.
import type { Breakdown, MetricsEntry } from "./metrics";

export interface SummaryRow {
  name: string;
  n: number;
  median: number;
  p90: number;
  max: number;
}

const BREAKDOWN_FIELDS: (keyof Breakdown)[] = [
  "total",
  "pressToRelay",
  "relayToPush",
  "pushToWoken",
  "wokenToRx",
  "rxToAudioActive",
  "audioActiveToFirstOut",
  "senderMicWait",
  // The steady mid-sentence sample is only present when the utterance ran past ~2 s.
  "steadyTotal",
  "steadyNet",
  "steadyPlay",
];
// Durations/counts the receiver stores directly as marks (Marks.set).
const RECEIVER_VALUES = ["dnsMs", "tcpMs", "tlsUpgradeMs", "underruns", "catchUpMs"];
// Sender marks reported relative to the press.
const SENDER_SINCE_PRESS = ["micCreated", "micStarted"];

/** Nearest-rank percentile of an ascending list. */
const pct = (sorted: number[], p: number) => sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;

function row(name: string, values: number[]): SummaryRow | undefined {
  if (!values.length) return undefined;
  const s = [...values].sort((a, b) => a - b);
  return { name, n: s.length, median: pct(s, 50), p90: pct(s, 90), max: s.at(-1)! };
}

const present = (v: number | boolean | undefined): v is number => typeof v === "number" && Number.isFinite(v);

export function summarize(entries: MetricsEntry[]): SummaryRow[] {
  const rows: (SummaryRow | undefined)[] = [
    ...BREAKDOWN_FIELDS.map((f) => row(f, entries.map((e) => e.breakdown[f]).filter(present))),
    ...RECEIVER_VALUES.map((k) => row(k, entries.map((e) => e.receiver.marks[k]).filter(present))),
    ...SENDER_SINCE_PRESS.map((k) =>
      row(
        `press→${k}`,
        entries
          .filter((e) => e.sender && present(e.sender.marks[k]))
          .map((e) => e.sender!.marks[k]! - (e.sender!.marks.press ?? 0)),
      ),
    ),
  ];
  return rows.filter((r): r is SummaryRow => r !== undefined);
}

export function formatSummary(rows: SummaryRow[], seq0: { played: number; total: number }, missed: number): string {
  const w = Math.max(...rows.map((r) => r.name.length), 7);
  const num = (n: number) => String(Math.round(n)).padStart(6);
  const lines = [
    `${"segment".padEnd(w)}      n  median     p90     max`,
    ...rows.map((r) => `${r.name.padEnd(w)} ${String(r.n).padStart(6)}  ${num(r.median)}  ${num(r.p90)}  ${num(r.max)}`),
    `seq0 ${seq0.played}/${seq0.total} · missed ${missed}`,
  ];
  return lines.join("\n");
}
