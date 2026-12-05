import * as SecureStore from "expo-secure-store";
import { requireNativeModule } from "expo";

const KEY = "ping.identity";
export type Identity = { id: string; token: string };
const native = requireNativeModule<{
  getLegacyIdentity(): Identity | null;
  clearLegacyIdentity(): void;
}>("ExpoWalkieService");

export async function loadIdentity(): Promise<Identity | null> {
  const raw = await SecureStore.getItemAsync(KEY);
  if (raw) {
    try {
      const id: unknown = JSON.parse(raw);
      if (id && typeof id === "object" && "id" in id && typeof id.id === "string" && "token" in id && typeof id.token === "string") return id as Identity;
    } catch { /* A damaged identity is treated as signed out. */ }
  }
  const legacy = native.getLegacyIdentity();
  if (legacy) { await saveIdentity(legacy); native.clearLegacyIdentity(); }
  return legacy;
}
export async function saveIdentity(identity: Identity): Promise<void> {
  await SecureStore.setItemAsync(KEY, JSON.stringify(identity));
}
export async function clearIdentity(): Promise<void> {
  native.clearLegacyIdentity();
  await SecureStore.deleteItemAsync(KEY);
}
