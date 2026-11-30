// Relay entry point. Env: PORT (8787), HOST (all interfaces), TALKIE_SECRET (required), PUBLIC_RELAY_URL,
// FCM_SERVICE_ACCOUNT (path; default ../secrets/fcm-service-account.json; FCM disabled if missing).
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { FcmSender, parseServiceAccount } from "./push/fcm";
import { PushRouter } from "./push/router";
import { Registry } from "./registry";
import { startRelay } from "./server";

const port = Number(process.env.PORT ?? 8787);
const secret = process.env.TALKIE_SECRET;
if (!secret) {
  console.error("TALKIE_SECRET is required");
  process.exit(1);
}
const relayUrl = process.env.PUBLIC_RELAY_URL ?? `ws://localhost:${port}`;
const dataDir = resolve(import.meta.dir, "../.data");
const saPath = resolve(import.meta.dir, "..", process.env.FCM_SERVICE_ACCOUNT ?? "../secrets/fcm-service-account.json");

let fcm: FcmSender | undefined;
if (existsSync(saPath)) {
  try {
    fcm = new FcmSender({ serviceAccount: parseServiceAccount(readFileSync(saPath, "utf8")) });
    fcm.startKeepWarm();
    console.log(`[fcm] enabled (${saPath})`);
  } catch (e) {
    console.error(`[fcm] DISABLED: ${saPath}: ${(e as Error).message}`);
  }
} else {
  console.warn(`[fcm] DISABLED: no service account at ${saPath}. Only warm-mode (control socket) wakes will work.`);
}

mkdirSync(dataDir, { recursive: true });
const registry = new Registry(`${dataDir}/registry.json`);
const relay = startRelay({
  port,
  hostname: process.env.HOST,
  secret,
  registry,
  router: new PushRouter({ registry, fcm, relayUrl }),
  metricsFile: `${dataDir}/metrics.jsonl`,
  dbPath: `${dataDir}/talkie.sqlite`,
  audioDir: `${dataDir}/audio`,
});
console.log(`[relay] listening on :${relay.port} (public ${relayUrl})`);
