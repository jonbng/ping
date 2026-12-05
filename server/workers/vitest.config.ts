import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the suite inside real workerd with the bindings from wrangler.toml — miniflare provides local
// D1/R2/DO instances. PING_SECRET is a wrangler *secret* in production, so local runs get it as a
// plain binding. remoteBindings:false keeps CI fully offline (no remote proxy session).
export default defineConfig({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: { bindings: { PING_SECRET: "test-secret" } },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
  },
});
