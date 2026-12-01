// The missed-message deep link (talkie://friend/<id>) asks for a friend's focus. It may arrive before
// boot finished or before that friend is in the list: remember it and apply it once both are true.
// Pure; ./deeplink.ts wires it to the store.
import type { Mode } from "./store";

/** States a link may pull you out of. Onboarding and editing your blob wait until you're done. */
const FROM: readonly Mode[] = ["field", "focus", "me", "add"];

export type PendingFocus = {
  /** Focus this friend as soon as possible (replaces an earlier request). */
  request(id: string): void;
  /** Boot is done (the mode is settled): requests may apply from now on. */
  ready(): void;
  /** Re-check (call on every store change). */
  check(): void;
  clear(): void;
  pending(): string | null;
};

export function createPendingFocus(o: {
  get: () => { mode: Mode; friends: readonly { id: string }[] };
  focus: (id: string) => void;
}): PendingFocus {
  let pending: string | null = null;
  let booted = false;
  const check = () => {
    if (!pending || !booted) return;
    const { mode, friends } = o.get();
    if (!FROM.includes(mode) || !friends.some((f) => f.id === pending)) return;
    const id = pending;
    pending = null;
    o.focus(id);
  };
  return {
    request(id) {
      pending = id;
      check();
    },
    ready() {
      booted = true;
      check();
    },
    check,
    clear() {
      pending = null;
    },
    pending: () => pending,
  };
}
