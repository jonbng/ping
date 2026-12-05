// Runs inside the worker before each test file: applies the un-applied D1 migrations to the file's
// isolated database. The migrations were read on the Node side (vitest.config) and arrive as the
// MIGRATIONS binding; applyD1Migrations records history in d1_migrations, so re-runs are no-ops.
import { applyD1Migrations, env } from "cloudflare:test";

await applyD1Migrations(env.DB, env.MIGRATIONS);
