// Telemetry — the singleton Durable Object (workers-relay design §6.3, plan Task 8): MetricsBook +
// playback decisions, batched to R2 on an alarm, /metrics/recent from a storage-backed ring.
// Reserved for Task 8.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../index";

export class Telemetry extends DurableObject<Env> {
  async fetch(): Promise<Response> {
    return new Response(null, { status: 501 });
  }
}
