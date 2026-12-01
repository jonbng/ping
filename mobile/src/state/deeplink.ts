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
