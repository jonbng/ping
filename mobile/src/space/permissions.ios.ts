import { requireNativeModule } from "expo";
import { showStatus } from "./StatusPill";

const native = requireNativeModule<{ requestPermissions(): Promise<boolean> }>("ExpoWalkieService");
let noteTimer: ReturnType<typeof setTimeout> | null = null;

export async function askBasics(): Promise<void> {
  try { await native.requestPermissions(); } catch { showStatus("Ping needs the microphone"); }
}
export async function offerAfterPermissions(opts: { batteryOfferAfterMs?: number } = {}): Promise<void> {
  if (noteTimer) clearTimeout(noteTimer);
  noteTimer = setTimeout(() => {
    noteTimer = null;
    showStatus("what you say is transcribed by OpenAI · long live talks are summarized by DeepInfra", 5000);
  }, opts.batteryOfferAfterMs ?? 0);
}
export async function requestPermissions(opts: { batteryOfferAfterMs?: number } = {}): Promise<void> {
  await askBasics();
  await offerAfterPermissions(opts);
}
