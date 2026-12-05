// Telemetry — the singleton Durable Object (workers-relay design §6.3, plan Task 8).
//
// Collects the relay's marks and both devices' reports per message (MetricsBook — the same class the
// VPS relay uses), prints the [latency] line to Workers Logs, keeps the last 200 completed entries
// in storage so /metrics/recent survives eviction, and batches completed entries + the phones'
// playback decisions to R2 on an alarm (where the VPS appended jsonl files).
import { DurableObject } from "cloudflare:workers";
import { MetricsBook, type MetricsEntry } from "../../../src/metrics";
import type { Env } from "../index";

/** A playback decision record (spec §6.7): the device's fields can't overwrite who/what/when. */
export interface DecisionRecord {
  at: string;
  deviceId: string;
  msgId: string;
  decision: Record<string, unknown>;
}

interface TelemetryState {
  pendingMetrics: MetricsEntry[];
  pendingDecisions: DecisionRecord[];
  batchCounter: number;
}

const RING_KEY = "ring";
const STATE_KEY = "telemetry";

export class Telemetry extends DurableObject<Env> {
  private init?: Promise<void>;
  private book!: MetricsBook;
  private state!: TelemetryState;
  private nextAlarm?: number;

  private ensure(): Promise<void> {
    return (this.init ??= this.initialize());
  }

  private async initialize(): Promise<void> {
    this.state =
      (await this.ctx.storage.get<TelemetryState>(STATE_KEY)) ?? { pendingMetrics: [], pendingDecisions: [], batchCounter: 0 };
    // The ring survives eviction in storage; MetricsBook itself is rebuilt empty and re-seeded.
    const ring = (await this.ctx.storage.get<MetricsEntry[]>(RING_KEY)) ?? [];
    this.book = new MetricsBook(undefined, console.log, Date.now, (entry) => this.onFlushed(entry));
    for (const e of ring.slice(-200)) this.reseed(e);
  }

  /** A completed entry (from a previous life of this DO) re-enters the ring without re-logging. */
  private reseed(entry: MetricsEntry): void {
    // MetricsBook keeps its ring private; recent() is the read side. Re-seeding by replaying into a
    // fresh book would re-log, so the DO tracks the persistent ring itself:
    this.ring.push(entry);
    if (this.ring.length > 200) this.ring.shift();
  }

  private ring: MetricsEntry[] = [];

  private onFlushed(entry: MetricsEntry): void {
    this.state.pendingMetrics.push(entry);
    this.ring.push(entry);
    if (this.ring.length > 200) this.ring.shift();
    void this.ctx.storage.put(RING_KEY, this.ring);
    void this.persist();
    this.arm(Date.now() + 5_000);
  }

  private arm(dueAt: number): void {
    if (this.nextAlarm === undefined || dueAt < this.nextAlarm) {
      this.nextAlarm = dueAt;
      void this.ctx.storage.setAlarm(dueAt).catch(() => {});
    }
  }

  private async persist(): Promise<void> {
    await this.ctx.storage.put(STATE_KEY, this.state);
  }

  async alarm(): Promise<void> {
    await this.ensure();
    this.nextAlarm = undefined;
    const date = new Date().toISOString().slice(0, 10);
    if (this.state.pendingMetrics.length) {
      const body = this.state.pendingMetrics.map((e) => JSON.stringify(e)).join("\n") + "\n";
      this.state.batchCounter += 1;
      await this.env.TELEMETRY.put(`telemetry/metrics/${date}/batch-${this.state.batchCounter}.jsonl`, body);
      this.state.pendingMetrics = [];
    }
    if (this.state.pendingDecisions.length) {
      const body = this.state.pendingDecisions.map((e) => JSON.stringify(e)).join("\n") + "\n";
      this.state.batchCounter += 1;
      await this.env.TELEMETRY.put(`telemetry/decisions/${date}/batch-${this.state.batchCounter}.jsonl`, body);
      this.state.pendingDecisions = [];
    }
    await this.persist();
  }

  // ─── RPC surface (the router, UserDO and PairDO call these) ────────────────────────────────

  /** Relay-side marks (relayStart, pushSent, rxAccepted, steadyFrameAt). */
  async server(msgId: string, patch: Record<string, unknown>): Promise<void> {
    await this.ensure();
    this.book.server(msgId, patch as Parameters<MetricsBook["server"]>[1]);
  }

  /** A device report (POST /metrics). */
  async report(msgId: string, role: "sender" | "receiver", rep: { rttMs: number; marks: Record<string, number> }): Promise<void> {
    await this.ensure();
    this.book.report(msgId, role, { rttMs: rep.rttMs, marks: rep.marks });
  }

  /** The last completed entries, oldest first (the bench script's summary reads this). */
  async recent(n: number): Promise<MetricsEntry[]> {
    await this.ensure();
    return this.ring.slice(-Math.max(0, Math.min(n, 200)));
  }

  /** A validated playback decision (the router checks auth, owner, size and shape). */
  async decision(d: Omit<DecisionRecord, "at">): Promise<void> {
    await this.ensure();
    this.state.pendingDecisions.push({ ...d, at: new Date().toISOString() });
    await this.persist();
    this.arm(Date.now() + 5_000);
  }

  /** Drops old in-flight reports (the VPS relay's 60 s sweep). */
  async sweep(maxAgeMs = 600_000): Promise<void> {
    await this.ensure();
    this.book.sweep(maxAgeMs);
  }

  async fetch(): Promise<Response> {
    return new Response(null, { status: 501 });
  }
}
