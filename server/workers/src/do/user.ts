// RelayUser — the per-user Durable Object (workers-relay design §6.1, plan Task 6): /ctl + /events
// hibernating sockets, presence, the delivery queue, wake routing, the /tx socket for a call, stream
// numbers. Name and storage class are reserved here so the binding and migration are stable from day
// one; the body lands with Task 6. `emit` is live from Task 5: the edge router's REST layer pushes
// events here by RPC (the Bun shell's twin is the in-process EventHub).
import { DurableObject } from "cloudflare:workers";
import type { ServerEvent } from "../../../src/events";
import type { Env } from "../index";

export class RelayUser extends DurableObject<Env> {
  /** Router-facing event sink (Task 6 wires it to this user's /events sockets). */
  async emit(e: ServerEvent): Promise<void> {
    void e;
  }

  async fetch(): Promise<Response> {
    return new Response(null, { status: 501 });
  }
}
