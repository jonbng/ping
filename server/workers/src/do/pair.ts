// RelayPair — the per-pair Durable Object (workers-relay design §6.2, plan Task 7): message
// buffers + local /rx sockets, live forwarding and streamEnd, latch/live state, the streaming
// transcription session, batch transcription, end-of-message persistence.
//
// The RPC surface below is final (UserDO and the tests code against it); the bodies are Task 7
// stubs that record calls in memory so Task 6's tx-socket mechanics can be asserted before the
// pair logic exists. `calls` dies with the instance — assertions read it right after acting.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../index";

export interface PairStart {
  msgId: string;
  from: string;
  to: string;
  senderName: string;
  codec: string;
  /** "live": latched talk, kept as a transcript only. Default "message". */
  mode?: "message" | "live";
}

export type PairCall =
  | { kind: "start"; m: PairStart }
  | { kind: "append"; msgId: string; bytes: number }
  | { kind: "end"; msgId: string; truncated: boolean }
  | { kind: "latch"; by: string; with: string; on: boolean }
  | { kind: "receiverLeft"; user: string };

export class RelayPair extends DurableObject<Env> {
  /** In-memory, per-instance: what the UserDO has forwarded. Task 7 replaces the bodies. */
  calls: PairCall[] = [];

  async start(m: PairStart): Promise<{ ok: true } | { error: string }> {
    // A beat of delay: the UserDO's frame stash exists for exactly this in-flight window.
    await new Promise((r) => setTimeout(r, 10));
    this.calls.push({ kind: "start", m });
    return { ok: true };
  }

  async append(msgId: string, bytes: Uint8Array): Promise<void> {
    this.calls.push({ kind: "append", msgId, bytes: bytes.byteLength });
  }

  async end(msgId: string, truncated: boolean): Promise<void> {
    this.calls.push({ kind: "end", msgId, truncated });
  }

  /** A latch request; the UserDO has already checked friendship and both sides being here. */
  async latch(by: string, withId: string, on: boolean): Promise<void> {
    this.calls.push({ kind: "latch", by, with: withId, on });
  }

  /** The receiver left (presence lost or here=false) while a live stream was in flight. */
  async receiverLeft(user: string): Promise<void> {
    this.calls.push({ kind: "receiverLeft", user });
  }

  async fetch(): Promise<Response> {
    return new Response(null, { status: 501 });
  }
}
