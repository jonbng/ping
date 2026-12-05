// Playback safety permissions (spec §6.6): location while in use (for home and its Wi-Fi), then nearby
// devices (to tell headphones from speakers). Background location isn't asked for now. Any denial just
// continues: the phone then plays more quietly, never louder. Never throws.
import { PermissionsAndroid, Platform, type Permission } from "react-native";

const P = PermissionsAndroid.PERMISSIONS;

async function ask(p: Permission): Promise<boolean> {
  try {
    if (await PermissionsAndroid.check(p)) return true;
    return (await PermissionsAndroid.request(p)) === PermissionsAndroid.RESULTS.GRANTED;
  } catch (e) {
    console.warn("permission request failed", p, e);
    return false;
  }
}

export type SafetyGrants = { location: boolean; nearby: boolean };

export async function requestSafetyPermissions(): Promise<SafetyGrants> {
  if (Platform.OS !== "android") return { location: false, nearby: false };
  let location = false;
  try {
    if (await PermissionsAndroid.check(P.ACCESS_FINE_LOCATION)) location = true;
    else {
      const r = await PermissionsAndroid.requestMultiple([P.ACCESS_FINE_LOCATION, P.ACCESS_COARSE_LOCATION]);
      location = r[P.ACCESS_FINE_LOCATION] === PermissionsAndroid.RESULTS.GRANTED;
    }
  } catch (e) {
    console.warn("location request failed", e);
  }
  const nearby = Number(Platform.Version) >= 31 ? await ask(P.BLUETOOTH_CONNECT) : true;
  return { location, nearby };
}
