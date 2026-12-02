// Keeps the walkie service's copy of the friends' sound ID recipes (sound IDs spec §7.2) in step with the store,
// so held and missed messages can play a friend's sound with no JS and no network at wake.
// Pure parts (no native module), so bun can test them.
import type { Friend } from "../api/client";
import { asSound, soundJson } from "./catalog";

/** Recipe JSON by friend id, for friends whose sound this build knows (the others get the knock). */
export function friendSoundMap(friends: Pick<Friend, "id" | "sound">[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of friends) {
    const s = asSound(f.sound);
    if (s) out[f.id] = soundJson(s);
  }
  return out;
}

/**
 * A debounced sender: a burst of friend changes sends one map, and an unchanged map isn't sent again. A failed
 * send is retried on the next change.
 */
export function createSoundSync(
  send: (map: Record<string, string>) => Promise<void>,
  schedule: (fn: () => void) => () => void = (fn) => {
    const t = setTimeout(fn, 300);
    return () => clearTimeout(t);
  },
) {
  let lastSent: string | null = null;
  let cancel: (() => void) | null = null;
  let pending: Record<string, string> | null = null;
  return (map: Record<string, string>) => {
    pending = map;
    cancel?.();
    cancel = schedule(() => {
      cancel = null;
      const m = pending!;
      const key = JSON.stringify(Object.keys(m).sort().map((k) => [k, m[k]]));
      if (key === lastSent) return;
      lastSent = key;
      send(m).catch(() => {
        lastSent = null;
      });
    });
  };
}

