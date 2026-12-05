import * as SecureStore from "expo-secure-store";
import { create } from "zustand";

export const LANGUAGES = [
  { code: "en", name: "English" }, { code: "da", name: "Dansk" },
  { code: "de", name: "Deutsch" }, { code: "es", name: "Español" },
  { code: "fr", name: "Français" }, { code: "sv", name: "Svenska" },
  { code: "no", name: "Norsk" }, { code: "it", name: "Italiano" },
  { code: "pt", name: "Português" }, { code: "nl", name: "Nederlands" },
] as const;
const KEY = "ping.translation.v1";
type Preferences = { enabled: boolean; language: string | null };
type State = Preferences & { ready: boolean; saving: boolean; load(): Promise<void>; save(p: Preferences, sync?: () => Promise<void>): Promise<void> };
let loading: Promise<void> | undefined;
export const useTranslation = create<State>((set, get) => ({
  enabled: false, language: null, ready: false, saving: false,
  load: () => loading ??= (async () => {
    try {
      const raw = await SecureStore.getItemAsync(KEY);
      const p = raw ? JSON.parse(raw) : null;
      const language = LANGUAGES.some((l) => l.code === p?.language) ? p.language as string : null;
      set({ language, enabled: language !== null && p?.enabled === true });
    } catch { /* Missing or unreadable preferences remain off. */ }
    finally { set({ ready: true }); }
  })(),
  save: async (p, sync) => {
    if (!get().ready || get().saving) return;
    if (!LANGUAGES.some((l) => l.code === p.language)) throw new Error("Choose your native language first");
    set({ saving: true });
    try {
      if (sync) await sync();
      await SecureStore.setItemAsync(KEY, JSON.stringify(p));
      set(p);
    } finally { set({ saving: false }); }
  },
}));
