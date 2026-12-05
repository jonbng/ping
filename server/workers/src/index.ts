// Workers entry (workers-relay design §5, plan Task 5): routing lives in router.ts; this file owns
// the Env contract and the Durable Object exports.
//
// This shell imports ONLY the portable core from ../../src — no node:fs, no bun:sqlite, no Buffer —
// which is what the whole async-store refactor bought us. The Bun* classes stay in the VPS shell.
import { route } from "./router";
import type { RelayPair } from "./do/pair";
import type { RelayUser } from "./do/user";
import type { Telemetry } from "./do/telemetry";

export interface Env {
  /** Shared dev secret, same header/query as the VPS relay (x-ping-secret / ?secret=). */
  PING_SECRET: string;
  PUBLIC_RELAY_URL: string;
  TRANSCRIBE_LANGUAGES: string;
  OPENAI_API_KEY?: string;
  ELEVENLABS_API_KEY?: string;
  DEEPINFRA_API_KEY?: string;
  /** The Firebase service-account JSON (the same file the VPS read from disk). */
  FCM_SERVICE_ACCOUNT?: string;
  /** Timer tunables (ms), defaulting in code — ops knobs and test speed-ups, not config. */
  END_ACK_FALLBACK_MS?: string;
  CONNECT_TIMEOUT_MS?: string;
  MISSED_GRACE_MS?: string;
  PRESENCE_TIMEOUT_MS?: string;
  TX_IDLE_MS?: string;
  RX_WAIT_FOR_START_MS?: string;
  LIVE_GRACE_MS?: string;
  DEEPINFRA_SUMMARY_MODEL?: string;
  DB: D1Database;
  AUDIO: R2Bucket;
  TELEMETRY: R2Bucket;
  USER_DO: DurableObjectNamespace<RelayUser>;
  PAIR_DO: DurableObjectNamespace<RelayPair>;
  TELEMETRY_DO: DurableObjectNamespace<Telemetry>;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return route(req, env, ctx);
  },
} satisfies ExportedHandler<Env>;

export { RelayPair } from "./do/pair";
export { RelayUser } from "./do/user";
export { Telemetry } from "./do/telemetry";
