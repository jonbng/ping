// Playback safety onboarding, step 1 (spec §6.6): location (for home), then "Allow all the time" (so home
// is known when a message wakes the phone in the background), then nearby devices (to tell headphones from
// speakers). Any denial just continues: the phone then plays more quietly, never louder. Never throws.
import { PermissionsAndroid, Platform, type Permission } from "react-native";
import { hideStatus, showStatus } from "./StatusPill";

const P = PermissionsAndroid.PERMISSIONS;

async function ask(p: Permission, why?: string): Promise<boolean> {
  try {
    if (await PermissionsAndroid.check(p)) return true;
    if (why) showStatus(why, 0);
    const r = await PermissionsAndroid.request(p);
    return r === PermissionsAndroid.RESULTS.GRANTED;
  } catch (e) {
    console.warn("permission request failed", p, e);
    return false;
  } finally {
    if (why) hideStatus();
  }
}

export type SafetyGrants = { location: boolean; always: boolean; nearby: boolean };

export async function requestSafetyPermissions(): Promise<SafetyGrants> {
  if (Platform.OS !== "android") return { location: false, always: false, nearby: false };
  const api = Number(Platform.Version);
  let location = false;
  try {
    const r = await PermissionsAndroid.requestMultiple([P.ACCESS_FINE_LOCATION, P.ACCESS_COARSE_LOCATION]);
    location = r[P.ACCESS_FINE_LOCATION] === PermissionsAndroid.RESULTS.GRANTED;
  } catch (e) {
    console.warn("location request failed", e);
  }
  // Background location needs the foreground grant first. On Android 11+ this opens the settings page.
  const always =
    location && api >= 29
      ? await ask(P.ACCESS_BACKGROUND_LOCATION, api >= 30 ? "pick “Allow all the time”" : undefined)
      : location;
  const nearby = api >= 31 ? await ask(P.BLUETOOTH_CONNECT) : true;
  return { location, always, nearby };
}
