// Workers entry (workers-relay design §5, plan Task 3). Skeleton: the auth gate and JSON errors are
// real; routing (REST → D1/R2, WS upgrades → the DOs) lands with Task 5.
//
// This shell imports ONLY the portable core from ../../src — no node:fs, no bun:sqlite, no Buffer —
// which is what the whole async-store refactor bought us. The Bun* classes stay in the VPS shell.
import { constantTimeEqual } from "../../src/hash";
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
  DB: D1Database;
  AUDIO: R2Bucket;
  TELEMETRY: R2Bucket;
  USER_DO: DurableObjectNamespace<RelayUser>;
  PAIR_DO: DurableObjectNamespace<RelayPair>;
  TELEMETRY_DO: DurableObjectNamespace<Telemetry>;
}

const jerr = (status: number, error: string) => Response.json({ error }, { status });

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/health") return new Response("ok");
    const given = new TextEncoder().encode(req.headers.get("x-ping-secret") ?? url.searchParams.get("secret") ?? "");
    if (!constantTimeEqual(given, new TextEncoder().encode(env.PING_SECRET))) return jerr(401, "unauthorized");
    // Routing lands with Task 5; until then everything past the gate is an honest 404.
    return jerr(404, "not_found");
  },
} satisfies ExportedHandler<Env>;

export { RelayPair } from "./do/pair";
export { RelayUser } from "./do/user";
export { Telemetry } from "./do/telemetry";
