// Telemetry — the singleton Durable Object (workers-relay design §6.3, plan Task 8): MetricsBook +
// playback decisions, batched to R2 on an alarm, /metrics/recent from a storage-backed ring.
// The mark surface is final (UserDO and the router code against it); the bodies are Task 8 stubs.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../index";

export class Telemetry extends DurableObject<Env> {
  /** Relay-side marks (relayStart, pushSent, rxAccepted, steadyFrameAt). Fire-and-forget. */
  async server(msgId: string, patch: Record<string, unknown>): Promise<void> {
    void msgId;
    void patch;
  }

  /** Device reports (POST /metrics). Fire-and-forget. */
  async report(msgId: string, role: "sender" | "receiver", rep: Record<string, unknown>): Promise<void> {
    void msgId;
    void role;
    void rep;
  }

  async fetch(): Promise<Response> {
    return new Response(null, { status: 501 });
  }
}
