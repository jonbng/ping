// Right after "that's me" (spec §5.2 state 3): microphone + notifications, a line on who transcribes
// (live talk spec §6.3), then the battery exemption.
// Stays in the same space: the system dialogs sit over the blob, the "why" lines are StatusPills.
import { PermissionsAndroid, Platform, type Permission } from "react-native";
import * as Walkie from "../../modules/expo-walkie-service/src";
import { hideStatus, showStatus } from "./StatusPill";

const WHY = "so your friends can reach you";
const BATTERY = "let Talkie run in the background";
/** Live talk spec §6.3: friends are told once that speech leaves the relay for transcription and summaries. */
const AI_NOTE = "what you say is transcribed by OpenAI · long live talks are summarized by DeepInfra";
const AI_NOTE_MS = 5000;

let batteryTimer: ReturnType<typeof setTimeout> | null = null;
let noteTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Asks for RECORD_AUDIO and POST_NOTIFICATIONS (API 33+), the same calls the debug screen makes.
 * Then, if the battery is `optimized`, shows a sticky pill offering the exemption (tap opens the
 * system settings). `batteryOfferAfterMs` delays that pill so a pill shown meanwhile (the "your code
 * is …" one) isn't replaced. Never throws.
 */
export async function requestPermissions(opts: { batteryOfferAfterMs?: number } = {}): Promise<void> {
  await askBasics();
  await offerAfterPermissions(opts);
}

/** The microphone + notifications dialogs only. */
export async function askBasics(): Promise<void> {
  if (Platform.OS !== "android") return;

  const wanted: Permission[] = [PermissionsAndroid.PERMISSIONS.RECORD_AUDIO];
  if (Number(Platform.Version) >= 33) wanted.push(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
  try {
    const granted = await Promise.all(wanted.map((p) => PermissionsAndroid.check(p)));
    if (granted.some((g) => !g)) {
      showStatus(WHY, 0);
      await PermissionsAndroid.requestMultiple(wanted);
      hideStatus();
    }
  } catch (e) {
    hideStatus();
    console.warn("permission request failed", e);
  }
}

/**
 * The pills that follow the dialogs: who transcribes, then (if the battery is `optimized`) the exemption offer.
 * The playback safety steps run in between (Space), so these wait until they're done.
 */
export async function offerAfterPermissions(opts: { batteryOfferAfterMs?: number } = {}): Promise<void> {
  if (Platform.OS !== "android") return;
  // In the pill sequence: after the ones the caller shows first (batteryOfferAfterMs), before the battery offer.
  const noteAt = opts.batteryOfferAfterMs ?? 0;
  if (noteTimer) clearTimeout(noteTimer);
  noteTimer = setTimeout(() => {
    noteTimer = null;
    showStatus(AI_NOTE, AI_NOTE_MS);
  }, noteAt);

  let status: Walkie.BatteryOptimizationStatus = "unknown";
  try {
    status = await Walkie.getBatteryOptimizationStatus();
  } catch (e) {
    console.warn("battery status failed", e);
  }
  if (status !== "optimized") return;

  const offer = () => {
    batteryTimer = null;
    showStatus(BATTERY, 0, () => {
      hideStatus();
      Walkie.openBatteryOptimizationSettings().catch((e) => console.warn("battery settings failed", e));
    });
  };
  if (batteryTimer) clearTimeout(batteryTimer);
  batteryTimer = setTimeout(offer, noteAt + AI_NOTE_MS + 300);
}
