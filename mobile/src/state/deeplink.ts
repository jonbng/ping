// The store side of talkie://friend/<id> (see ./pendingFocus): one instance, re-checked on every change.
import { createPendingFocus } from "./pendingFocus";
import { useStore } from "./store";

const pf = createPendingFocus({
  get: () => useStore.getState(),
  focus: (id) => useStore.getState().focus(id),
});
useStore.subscribe(() => pf.check());

/** Open this friend's focus now, or once boot is done and they're in the friends list. */
export const requestFocus = (id: string): void => pf.request(id);
/** Boot settled the mode (index.tsx): pending links may apply. */
export const focusLinksReady = (): void => pf.ready();
export const clearPendingFocus = (): void => pf.clear();

// The held notification's link (talkie://friend/<id>?replay=latest): once that friend's thread has loaded,
// replay their newest unheard message (Thread takes it).
let replayFor: string | null = null;
export const requestReplayLatest = (id: string): void => {
  replayFor = id;
};
/** True once for the friend a replay link asked for. */
export const takeReplayLatest = (id: string): boolean => {
  if (replayFor !== id) return false;
  replayFor = null;
  return true;
};
