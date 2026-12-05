// Latency breakdown (spec §7). Device marks are monotonic ms relative to the device's first mark;
// we anchor them to the relay clock using the server-side marks and each socket's measured RTT.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface ServerMarks {
  relayStart: number;
  pushSent: number;
  pushVia: string;
  rxAccepted?: number;
  /** When the steady-delay sample frame (2 s in) arrived at the relay, for the mid-sentence measurement. */
  steadyFrameAt?: number;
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
  /** Steady mouth-to-ear mid-sentence (the sample frame, ~2 s in): network capture→relay, relay→speaker. */
  steadyNet?: number;
  steadyPlay?: number;
  steadyTotal?: number;
}

export function computeBreakdown(s: ServerMarks, sender: DeviceReport, receiver: DeviceReport): Breakdown {
  const sm = sender.marks;
  const rm = receiver.marks;
  const t0 = s.relayStart - sender.rttMs / 2 - ((sm.startSent ?? 0) - (sm.press ?? 0));
  // Device sees its rx socket open ~rtt/2 after the relay accepted it.
  const t3 = (s.rxAccepted ?? s.pushSent) + receiver.rttMs / 2 - ((rm.rxConnected ?? 0) - (rm.woken ?? 0));
  const t6 = t3 + ((rm.firstAudioOut ?? 0) - (rm.woken ?? 0));
  // The steady sample: the receiver watched one frame (~2 s in, its seq recorded with it). It played at
  // t3 + steadyOut (its marks are woken-relative); the sender's marks give the frame's capture time; the
  // relay's steadyFrameAt is its arrival. What a listener experiences once the start is over.
  const steady =
    s.steadyFrameAt !== undefined && rm.steadyOut !== undefined && rm.steadySeq !== undefined
      ? (() => {
          const play = t3 + rm.steadyOut - s.steadyFrameAt;
          // Utterances carry the press's mic marks, so the sender→relay leg is known; without them (no
          // sender report), only the relay→speaker leg is honest.
          const net =
            sm.press !== undefined && sm.mic !== undefined && sm.startSent !== undefined
              ? s.steadyFrameAt - (t0 + (sm.mic - sm.press) + rm.steadySeq * 20)
              : undefined;
          return { play, net, total: net !== undefined ? net + play : undefined };
        })()
      : undefined;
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
    steadyNet: steady?.net,
    steadyPlay: steady?.play,
    steadyTotal: steady?.total,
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
    // The steady state mid-sentence: what a listener actually experiences once the start is over.
    (b.steadyTotal !== undefined
      ? ` | steady ${r(b.steadyTotal)}ms (net ${r(b.steadyNet!)} · play ${r(b.steadyPlay!)})`
      : b.steadyPlay !== undefined
        ? ` | steady play ${r(b.steadyPlay)}ms (net unknown: no sender marks)`
        : "") +
    // A zero RTT means the probe failed, so the device marks are anchored with no network delay at all.
    (b.rttTx <= 0 || b.rttRx <= 0 ? " RTT-MISSING (anchoring unreliable)" : "")
  );
}

export interface MetricsEntry {
  msgId: string;
  at: string;
  createdAt: number;
  server: ServerMarks;
  /** Absent when a live utterance flushed on the receiver's report alone (its breakdown is flagged). */
  sender?: DeviceReport;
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
    /** Called with each completed entry instead of (or alongside) the file append — the
     *  TelemetryDO batches these to R2; the Bun relay writes its jsonl file as before. */
    private readonly sink?: (entry: MetricsEntry) => void,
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
    // Live deliveries (pushVia "live") may be latched utterances, whose sender side posts no report of its
    // own (one report covers the press); the receiver's report alone is worth a line.
    if (e.done || !e.server?.pushSent || !e.receiver) return;
    if (!e.sender && e.server.pushVia !== "live") return;
    e.done = true;
    // A live utterance without its own sender report: anchor what's known (the receiver's marks and the
    // relay's), leave the sender legs as 0 — the line is flagged RTT-MISSING for exactly that reason.
    const b = computeBreakdown(e.server, e.sender ?? { rttMs: 0, marks: {} }, e.receiver);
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
    if (this.sink) this.sink(entry);
    if (this.file) {
      mkdirSync(dirname(this.file), { recursive: true });
      appendFileSync(this.file, JSON.stringify(entry) + "\n");
    }
  }
}
