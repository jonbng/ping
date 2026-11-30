import * as SecureStore from "expo-secure-store";

const KEY = "talkie.identity";
export type Identity = { id: string; token: string };

export async function loadIdentity(): Promise<Identity | null> {
  try {
    const raw = await SecureStore.getItemAsync(KEY);
    if (!raw) return null;
    const j = JSON.parse(raw);
    return j && typeof j.id === "string" && typeof j.token === "string"
      ? { id: j.id, token: j.token }
      : null;
  } catch {
    return null;
  }
}

export async function saveIdentity(i: Identity): Promise<void> {
  await SecureStore.setItemAsync(KEY, JSON.stringify(i));
}

export async function clearIdentity(): Promise<void> {
  await SecureStore.deleteItemAsync(KEY);
}
