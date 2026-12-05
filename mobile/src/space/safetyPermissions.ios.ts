import { requireNativeModule } from "expo";

export type SafetyGrants = { location: boolean; nearby: boolean };
const native = requireNativeModule<{ requestSafetyPermissions(): Promise<SafetyGrants> }>("ExpoWalkieService");
export async function requestSafetyPermissions(): Promise<SafetyGrants> {
  try { return await native.requestSafetyPermissions(); }
  catch { return { location: false, nearby: false }; }
}
