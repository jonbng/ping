// Right after "that's me" (spec §5.2 state 3): microphone + notifications, then the battery exemption.
// Stays in the same space: the system dialogs sit over the blob, the "why" lines are StatusPills.
import { PermissionsAndroid, Platform, type Permission } from "react-native";
import * as Walkie from "../../modules/expo-walkie-service/src";
import { hideStatus, showStatus } from "./StatusPill";

const WHY = "so your friends can reach you";
const BATTERY = "let Talkie run in the background";

let batteryTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Asks for RECORD_AUDIO and POST_NOTIFICATIONS (API 33+), the same calls the debug screen makes.
 * Then, if the battery is `optimized`, shows a sticky pill offering the exemption (tap opens the
 * system settings). `batteryOfferAfterMs` delays that pill so a pill shown meanwhile (the "your code
 * is …" one) isn't replaced. Never throws.
 */
export async function requestPermissions(opts: { batteryOfferAfterMs?: number } = {}): Promise<void> {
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
  const wait = opts.batteryOfferAfterMs ?? 0;
  if (wait > 0) batteryTimer = setTimeout(offer, wait);
  else offer();
}
