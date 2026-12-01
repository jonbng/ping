// One talk at a time (Ruling R20). The gate closes at the hold threshold and opens again only once
// that talk's start has settled, the finger is up, and (if it started) its stop has been sent. The
// native stopTransmitting() takes no msgId, so a late stop from an earlier hold must never be able
// to land on a newer one.

export type TalkTicket = {
  /** The finger is up (or left, or the app went to the background). */
  released(): void;
  /** startTransmitting resolved or rejected, or it was never called. */
  settled(o?: { needsStop: boolean }): void;
  /** stopTransmitting finished (either way). */
  stopSent(): void;
};

export type TalkGate = { isOpen(): boolean; enter(): TalkTicket | null };

export function createTalkGate(): TalkGate {
  let owner: object | null = null;
  return {
    isOpen: () => owner === null,
    enter() {
      if (owner) return null;
      const me = {};
      owner = me;
      let released = false;
      let settled = false;
      let needsStop = true;
      let stopped = false;
      const check = () => {
        if (owner === me && released && settled && (!needsStop || stopped)) owner = null;
      };
      return {
        released() {
          released = true;
          check();
        },
        settled(o) {
          if (!settled) needsStop = o?.needsStop ?? true;
          settled = true;
          check();
        },
        stopSent() {
          stopped = true;
          check();
        },
      };
    },
  };
}
