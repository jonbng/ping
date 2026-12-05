// Latency bench: runs N inject trials against a receiver and summarizes the relay's breakdowns.
// Usage: bun run bench --to B [--n 20] [--gap 10] [--timeout 20] [--relay wss://…] [--secret …]
//        bun run bench --summary-only [--n 10] …   (summarize the last N messages, e.g. manual sends from the Pixel)
import { parseArgs } from "node:util";
import { formatSummary, summarize } from "../src/benchStats";
import { formatLine, type MetricsEntry } from "../src/metrics";

const { values: a } = parseArgs({
  options: {
    to: { type: "string" },
    n: { type: "string", default: "20" },
    gap: { type: "string", default: "10" },
    timeout: { type: "string", default: "20" },
    relay: { type: "string", default: process.env.RELAY ?? "ws://localhost:8787" },
    secret: { type: "string", default: process.env.TALKIE_SECRET ?? "dev" },
    "summary-only": { type: "boolean", default: false },
  },
});
const n = Number(a.n);
const httpBase = a.relay!.replace(/^ws/, "http");

async function recent(count: number): Promise<MetricsEntry[]> {
  const r = await fetch(`${httpBase}/metrics/recent?n=${count}`, { headers: { "x-talkie-secret": a.secret! } });
  if (!r.ok) throw new Error(`GET /metrics/recent → ${r.status}`);
  return (await r.json()) as MetricsEntry[];
}

function report(entries: MetricsEntry[], missed: number) {
  const played = entries.filter((e) => e.breakdown.seq0Played).length;
  console.log(`\n${formatSummary(summarize(entries), { played, total: entries.length }, missed)}`);
}

if (a["summary-only"]) {
  const entries = await recent(n);
  for (const e of entries) console.log(formatLine(e.msgId, e.breakdown, e.server.pushVia));
  report(entries, 0);
  process.exit(0);
}

if (!a.to) {
  console.error("--to <deviceId> is required (or --summary-only)");
  process.exit(1);
}

const results: MetricsEntry[] = [];
let missed = 0;
for (let i = 1; i <= n; i++) {
  const proc = Bun.spawn(
    ["bun", `${import.meta.dir}/inject.ts`, "--to", a.to, "--relay", a.relay!, "--secret", a.secret!, "--name", "Bench"],
    { stdout: "pipe", stderr: "inherit" },
  );
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  const msgId = out.match(/\[inject\] ([0-9a-f-]{36})/)?.[1];
  if (!msgId) {
    console.log(`#${i} inject failed (exit ${proc.exitCode})`);
    missed++;
  } else {
    const deadline = Date.now() + Number(a.timeout) * 1000;
    let found: MetricsEntry | undefined;
    while (!found && Date.now() < deadline) {
      found = (await recent(50).catch(() => [])).find((e) => e.msgId === msgId);
      if (!found) await Bun.sleep(500);
    }
    if (found) {
      results.push(found);
      console.log(`#${i} ${formatLine(msgId, found.breakdown, found.server.pushVia)}`);
    } else {
      missed++;
      console.log(`#${i} ${msgId} MISSED (no receiver report within ${a.timeout} s)`);
    }
  }
  if (i < n) await Bun.sleep(Number(a.gap) * 1000);
}
report(results, missed);
