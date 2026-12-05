// RelayUser — the per-user Durable Object (workers-relay design §6.1, plan Task 6): /ctl + /events
// hibernating sockets, presence, the delivery queue, wake routing, the /tx socket for a call, stream
// numbers. Name and storage class are reserved here so the binding and migration are stable from day
// one; the body lands with Task 6.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../index";

export class RelayUser extends DurableObject<Env> {
  async fetch(): Promise<Response> {
    return new Response(null, { status: 501 });
  }
}
