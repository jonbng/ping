import type { D1Migration } from "cloudflare:test";

// Test-only bindings on top of the wrangler-generated Cloudflare.Env (worker-configuration.d.ts):
// the secret (not in wrangler.toml, so not generated), the migration payload from vitest.config,
// and the timer tunables the UserDO tests shrink to test speed.
declare global {
  namespace Cloudflare {
    interface Env {
      PING_SECRET: string;
      MIGRATIONS: D1Migration[];
      END_ACK_FALLBACK_MS: string;
      CONNECT_TIMEOUT_MS: string;
      MISSED_GRACE_MS: string;
      PRESENCE_TIMEOUT_MS: string;
      TX_IDLE_MS: string;
      RX_WAIT_FOR_START_MS: string;
      LIVE_GRACE_MS: string;
    }
  }
}

export {};
