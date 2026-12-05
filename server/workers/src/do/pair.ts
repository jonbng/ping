// RelayPair — the per-pair Durable Object (workers-relay design §6.2, plan Task 7): message
// buffers + local /rx sockets, live forwarding and streamEnd, latch/live state, the streaming
// transcription session, batch transcription, end-of-message persistence. Reserved for Task 7.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../index";

export class RelayPair extends DurableObject<Env> {
  async fetch(): Promise<Response> {
    return new Response(null, { status: 501 });
  }
}
