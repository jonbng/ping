// Relay entry point. Env: PORT (8787), HOST (all interfaces), PING_SECRET (required), PUBLIC_RELAY_URL,
// FCM_SERVICE_ACCOUNT (path; default ../secrets/fcm-service-account.json; FCM disabled if missing),
// ELEVENLABS_API_KEY (enables transcripts streaming while people talk via scribe_v3_live; "none" without
// it), OPENAI_API_KEY (enables the final pass over the whole recording with gpt-transcribe, which also
// transcribes when a stream fails; without it the streamed text is saved), TRANSCRIBE_LANGUAGES
// (languages to expect, default "da,en"),
// DEEPINFRA_API_KEY (enables summaries of long live stretches; none without it), DEEPINFRA_SUMMARY_MODEL
// (default deepseek-ai/DeepSeek-V4.1-Flash-1017).
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ElevenLabsPhraseTranslator } from "./liveTranslation";
import { createElevenLabs } from "./elevenlabs";
import { ApnsSender } from "./push/apns";
import { FcmSender, parseServiceAccount } from "./push/fcm";
import { PushRouter } from "./push/router";
import { BunRegistry } from "./registry.bun";
import { startRelay } from "./server";
import { DeepInfraSummarizer } from "./summarize";
import { ElevenLabsRealtimeTranscriber } from "./realtime";
import { Translations } from "./translation";
import { OpenAiTranscriber } from "./transcribe";
import { openDb } from "./db";

const port = Number(process.env.PORT ?? 8787);
const secret = process.env.PING_SECRET;
if (!secret) {
  console.error("PING_SECRET is required");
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

// Keep the .p8 signing key on the server, outside the app and source tree.
const apnsKeyPath = process.env.APNS_KEY_PATH;
const apns = apnsKeyPath && process.env.APNS_KEY_ID && process.env.APNS_TEAM_ID
  ? new ApnsSender({ privateKey: readFileSync(apnsKeyPath, "utf8"), keyId: process.env.APNS_KEY_ID,
      teamId: process.env.APNS_TEAM_ID, bundleId: process.env.APNS_BUNDLE_ID ?? "dk.johannes.ping.ios" })
  : undefined;
if (!apns) console.warn("[apns] DISABLED: set APNS_KEY_PATH, APNS_KEY_ID, APNS_TEAM_ID for iOS background voice");

const openAiKey = process.env.OPENAI_API_KEY;
const elevenLabsKey = process.env.ELEVENLABS_API_KEY;
const languages = (process.env.TRANSCRIBE_LANGUAGES ?? "da,en").split(",").map((l) => l.trim()).filter(Boolean);
if (!openAiKey) console.warn("[transcribe] final pass DISABLED: no OPENAI_API_KEY (the streamed text is saved)");
if (!elevenLabsKey) console.warn("[transcribe] live streaming DISABLED: no ELEVENLABS_API_KEY");

const deepInfraKey = process.env.DEEPINFRA_API_KEY;
if (!deepInfraKey) console.warn("[summary] DISABLED: no DEEPINFRA_API_KEY");

mkdirSync(dataDir, { recursive: true });
const registry = new BunRegistry(`${dataDir}/registry.json`);
// Dubbing (the translation feature): same ElevenLabs key as streaming. A second sqlite connection —
// the relay owns its own; WAL allows both.
const translations = elevenLabsKey
  ? new Translations(openDb(`${dataDir}/ping.sqlite`), createElevenLabs(elevenLabsKey))
  : undefined;
if (!translations) console.warn("[translation] DISABLED: no ELEVENLABS_API_KEY");
const relay = await startRelay({
  port,
  hostname: process.env.HOST,
  secret,
  registry,
  router: new PushRouter({ registry, fcm, apns, relayUrl }),
  translations,
  voiceTranslator: elevenLabsKey && deepInfraKey ? new ElevenLabsPhraseTranslator(elevenLabsKey, deepInfraKey, process.env.ELEVENLABS_TRANSLATION_VOICE_ID, process.env.DEEPINFRA_TRANSLATION_MODEL) : undefined,
  metricsFile: `${dataDir}/metrics.jsonl`,
  decisionsFile: `${dataDir}/decisions.jsonl`,
  dbPath: `${dataDir}/ping.sqlite`,
  audioDir: `${dataDir}/audio`,
  transcriber: openAiKey ? new OpenAiTranscriber(openAiKey, { languages }) : undefined,
  streamingTranscriber: elevenLabsKey ? new ElevenLabsRealtimeTranscriber(elevenLabsKey, { languages }) : undefined,
  summarizer: deepInfraKey
    ? new DeepInfraSummarizer(deepInfraKey, process.env.DEEPINFRA_SUMMARY_MODEL || undefined)
    : undefined,
});
console.log(`[relay] listening on :${relay.port} (public ${relayUrl})`);
