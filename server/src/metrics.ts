// Latency breakdown (spec §7). Device marks are monotonic ms relative to the device's first mark;
// we anchor them to the relay clock using the server-side marks and each socket's measured RTT.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface ServerMarks {
  relayStart: number;
  pushSent: number;
  pushVia: string;
  rxAccepted?: number;
}

export interface DeviceReport {
  rttMs: number;
  marks: Record<string, number>;
}

export interface Breakdown {
  pressToRelay: number;
  relayToPush: number;
  pushToWoken: number;
  wokenToRx: number;
  rxToAudioActive: number;
  audioActiveToFirstOut: number;
  total: number;
  senderMicWait: number;
  seq0Played: boolean;
  rttTx: number;
  rttRx: number;
}

export function computeBreakdown(s: ServerMarks, sender: DeviceReport, receiver: DeviceReport): Breakdown {
  const sm = sender.marks;
  const rm = receiver.marks;
  const t0 = s.relayStart - sender.rttMs / 2 - ((sm.startSent ?? 0) - (sm.press ?? 0));
  // Device sees its rx socket open ~rtt/2 after the relay accepted it.
  const t3 = (s.rxAccepted ?? s.pushSent) + receiver.rttMs / 2 - ((rm.rxConnected ?? 0) - (rm.woken ?? 0));
  const t6 = t3 + ((rm.firstAudioOut ?? 0) - (rm.woken ?? 0));
  return {
    pressToRelay: s.relayStart - t0,
    relayToPush: s.pushSent - s.relayStart,
    pushToWoken: t3 - s.pushSent,
    wokenToRx: (rm.rxConnected ?? 0) - (rm.woken ?? 0),
    rxToAudioActive: (rm.audioActive ?? 0) - (rm.rxConnected ?? 0),
    audioActiveToFirstOut: (rm.firstAudioOut ?? 0) - (rm.audioActive ?? 0),
    total: t6 - t0,
    senderMicWait: (sm.mic ?? 0) - (sm.press ?? 0),
    seq0Played: rm.firstWordSeq0Played === 1,
    rttTx: sender.rttMs,
    rttRx: receiver.rttMs,
  };
}

const r = (n: number) => Math.round(n);
// RTTs on a LAN or adb tunnel are often below 1 ms; show one decimal instead of a misleading 0.
const rtt = (n: number) => (n < 10 ? String(Math.round(n * 10) / 10) : String(Math.round(n)));

export function formatLine(msgId: string, b: Breakdown, via: string): string {
  return (
    `[latency] ${msgId} via=${via} total=${r(b.total)}ms | press→relay ${r(b.pressToRelay)} · relay→push ${r(b.relayToPush)}` +
    ` · push→woken ${r(b.pushToWoken)} · woken→rx ${r(b.wokenToRx)} · rx→audio ${r(b.rxToAudioActive)}` +
    ` · audio→firstOut ${r(b.audioActiveToFirstOut)} | senderMicWait ${r(b.senderMicWait)} | seq0 ${b.seq0Played ? "played" : "MISSED"}` +
    ` | rtt tx=${rtt(b.rttTx)} rx=${rtt(b.rttRx)}` +
    // A zero RTT means the probe failed, so the device marks are anchored with no network delay at all.
    (b.rttTx <= 0 || b.rttRx <= 0 ? " RTT-MISSING (anchoring unreliable)" : "")
  );
}

export interface MetricsEntry {
  msgId: string;
  at: string;
  createdAt: number;
  server: ServerMarks;
  sender: DeviceReport;
  receiver: DeviceReport;
  breakdown: Breakdown;
}

const RECENT_CAP = 200;

/** Collects server marks + both device reports per message; logs once all three are in. */
export class MetricsBook {
  private readonly entries = new Map<
    string,
    { createdAt: number; server?: ServerMarks; sender?: DeviceReport; receiver?: DeviceReport; done?: boolean }
  >();
  private readonly completed: MetricsEntry[] = [];

  constructor(
    private readonly file?: string,
    private readonly log: (line: string) => void = console.log,
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  /** Drops entries older than maxAgeMs, including ones that never got all three reports. */
  sweep(maxAgeMs: number): void {
    const t = this.now();
    for (const [id, e] of this.entries) if (t - e.createdAt > maxAgeMs) this.entries.delete(id);
  }

  /** The last min(n, 200) completed entries, oldest first (read by the bench script). */
  recent(n: number): MetricsEntry[] {
    return this.completed.slice(-Math.max(0, Math.min(n, RECENT_CAP)));
  }

  server(msgId: string, patch: Partial<ServerMarks>) {
    const e = this.entry(msgId);
    e.server = { ...(e.server ?? { relayStart: 0, pushSent: 0, pushVia: "?" }), ...patch };
    this.maybeFlush(msgId);
  }

  report(msgId: string, role: "sender" | "receiver", rep: DeviceReport) {
    this.entry(msgId)[role] = rep;
    this.maybeFlush(msgId);
  }

  private entry(msgId: string) {
    let e = this.entries.get(msgId);
    if (!e) this.entries.set(msgId, (e = { createdAt: this.now() }));
    return e;
  }

  private maybeFlush(msgId: string) {
    const e = this.entries.get(msgId)!;
    if (e.done || !e.server?.pushSent || !e.sender || !e.receiver) return;
    e.done = true;
    const b = computeBreakdown(e.server, e.sender, e.receiver);
    this.log(formatLine(msgId, b, e.server.pushVia));
    const entry: MetricsEntry = {
      msgId,
      at: new Date().toISOString(),
      createdAt: e.createdAt,
      server: e.server,
      sender: e.sender,
      receiver: e.receiver,
      breakdown: b,
    };
    this.completed.push(entry);
    if (this.completed.length > RECENT_CAP) this.completed.shift();
    if (this.file) {
      mkdirSync(dirname(this.file), { recursive: true });
      appendFileSync(this.file, JSON.stringify(entry) + "\n");
    }
  }
}
