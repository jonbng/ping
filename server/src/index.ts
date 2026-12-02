// Relay entry point. Env: PORT (8787), HOST (all interfaces), TALKIE_SECRET (required), PUBLIC_RELAY_URL,
// FCM_SERVICE_ACCOUNT (path; default ../secrets/fcm-service-account.json; FCM disabled if missing),
// OPENAI_API_KEY (enables transcripts: streamed while people talk via gpt-live-transcribe, then a final pass
// over the whole recording with gpt-transcribe, which also transcribes when a stream fails; "none" without it),
// TRANSCRIBE_LANGUAGES (languages to expect, default "da,en"), TRANSCRIBE_DELAY (streaming latency vs accuracy:
// minimal|low|medium|high|xhigh, default high),
// DEEPINFRA_API_KEY (enables summaries of long live stretches; none without it), DEEPINFRA_SUMMARY_MODEL
// (default deepseek-ai/DeepSeek-V4.1-Flash-1017).
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { FcmSender, parseServiceAccount } from "./push/fcm";
import { PushRouter } from "./push/router";
import { Registry } from "./registry";
import { startRelay } from "./server";
import { DeepInfraSummarizer } from "./summarize";
import { OpenAiRealtimeTranscriber } from "./realtime";
import { OpenAiTranscriber } from "./transcribe";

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

const openAiKey = process.env.OPENAI_API_KEY;
const languages = (process.env.TRANSCRIBE_LANGUAGES ?? "da,en").split(",").map((l) => l.trim()).filter(Boolean);
const DELAYS = ["minimal", "low", "medium", "high", "xhigh"] as const;
const delay = DELAYS.find((d) => d === process.env.TRANSCRIBE_DELAY) ?? "high";
if (!openAiKey) console.warn("[transcribe] DISABLED: no OPENAI_API_KEY");

const deepInfraKey = process.env.DEEPINFRA_API_KEY;
if (!deepInfraKey) console.warn("[summary] DISABLED: no DEEPINFRA_API_KEY");

mkdirSync(dataDir, { recursive: true });
const registry = new Registry(`${dataDir}/registry.json`);
const relay = startRelay({
  port,
  hostname: process.env.HOST,
  secret,
  registry,
  router: new PushRouter({ registry, fcm, relayUrl }),
  metricsFile: `${dataDir}/metrics.jsonl`,
  decisionsFile: `${dataDir}/decisions.jsonl`,
  dbPath: `${dataDir}/talkie.sqlite`,
  audioDir: `${dataDir}/audio`,
  transcriber: openAiKey ? new OpenAiTranscriber(openAiKey, { languages }) : undefined,
  streamingTranscriber: openAiKey ? new OpenAiRealtimeTranscriber(openAiKey, { languages, delay }) : undefined,
  summarizer: deepInfraKey
    ? new DeepInfraSummarizer(deepInfraKey, process.env.DEEPINFRA_SUMMARY_MODEL || undefined)
    : undefined,
});
console.log(`[relay] listening on :${relay.port} (public ${relayUrl})`);
