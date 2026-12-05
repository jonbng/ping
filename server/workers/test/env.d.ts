import type { D1Migration } from "cloudflare:test";

// Test-only bindings on top of the wrangler-generated Cloudflare.Env (worker-configuration.d.ts):
// the secret (not in wrangler.toml, so not generated) and the migration payload from vitest.config.
declare global {
  namespace Cloudflare {
    interface Env {
      PING_SECRET: string;
      MIGRATIONS: D1Migration[];
    }
  }
}

export {};
