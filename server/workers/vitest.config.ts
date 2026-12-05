import path from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const here = path.dirname(fileURLToPath(import.meta.url));

// Runs the suite inside real workerd with the bindings from wrangler.toml — miniflare provides local
// D1/R2/DO instances. PING_SECRET is a wrangler *secret* in production, so local runs get it as a
// plain binding. The D1 migrations are read here on the Node side (the plugin's pattern) and passed
// in as a binding; test/apply.ts applies them inside the worker, once per isolated test file.
// remoteBindings:false keeps CI fully offline (no remote proxy session).
export default defineConfig({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        bindings: {
          PING_SECRET: "test-secret",
          MIGRATIONS: await readD1Migrations(path.join(here, "migrations")),
          // Timer tunables shrunk to test speed (the UserDO reads these; defaults live in code).
          END_ACK_FALLBACK_MS: "60",
          CONNECT_TIMEOUT_MS: "200",
          MISSED_GRACE_MS: "150",
          PRESENCE_TIMEOUT_MS: "600",
          TX_IDLE_MS: "120",
          RX_WAIT_FOR_START_MS: "1000",
          LIVE_GRACE_MS: "30",
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/apply.ts"],
  },
});
