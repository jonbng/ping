// Keeps the walkie service's copy of the friends' sound ID recipes (sound IDs spec §7.2) in step with the store,
// so held and missed messages can play a friend's sound with no JS and no network at wake.
import * as Walkie from "../../modules/expo-walkie-service/src";
import { useStore } from "../state/store";
import { createSoundSync, friendSoundMap } from "./syncCore";

let unsubscribe: (() => void) | null = null;

/** Starts syncing (once per app run): now, and whenever the friend list changes. */
export function startSoundSync(): void {
  if (unsubscribe) return;
  const sync = createSoundSync((m) => Walkie.setFriendSounds(m));
  sync(friendSoundMap(useStore.getState().friends));
  unsubscribe = useStore.subscribe((s, prev) => {
    if (s.friends !== prev.friends) sync(friendSoundMap(s.friends));
  });
}
