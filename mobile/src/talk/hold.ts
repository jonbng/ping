// Tap vs hold on a friend (spec §5.3). Touch-down warms the mic (prepare); a release before the
// threshold is a tap (cancel + tap, nothing is sent); reaching the threshold starts the
// transmission, and release (or the finger leaving) stops it. Timers are injected for tests.

export type HoldOptions = {
  thresholdMs: number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (h: unknown) => void;
  /**
   * Asked at touch-down. "hold" (default): tap or hold. "tap": this press can only be a tap (no
   * prepare, no start; leaving is nothing). "ignore": the whole press is nothing.
   */
  kind?: () => "hold" | "tap" | "ignore";
  onPrepare(): void;
  onStart(): void;
  onStop(): void;
  onCancel(): void;
  onTap(): void;
};

export type Hold = { down(): void; up(): void; leave(): void };

export function createHold(o: HoldOptions): Hold {
  let active = false;
  let tapOnly = false;
  let started = false;
  let timer: unknown = null;

  const end = (tap: boolean) => {
    if (!active) return;
    active = false;
    if (tapOnly) {
      tapOnly = false;
      if (tap) o.onTap();
      return;
    }
    if (started) {
      started = false;
      o.onStop();
      return;
    }
    if (timer !== null) o.clearTimer(timer);
    timer = null;
    o.onCancel();
    if (tap) o.onTap();
  };

  return {
    down() {
      if (active) return;
      const kind = o.kind?.() ?? "hold";
      if (kind === "ignore") return;
      active = true;
      started = false;
      tapOnly = kind === "tap";
      if (tapOnly) return;
      o.onPrepare();
      timer = o.setTimer(() => {
        timer = null;
        if (!active) return;
        started = true;
        o.onStart();
      }, o.thresholdMs);
    },
    up: () => end(true),
    leave: () => end(false),
  };
}
