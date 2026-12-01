// Live voice levels → blob wobble (Ruling R19). Pure: the SharedValues live in ./values.

/** No onLevel for this long → the level falls to 0 (the receiver meter freezes on an underrun). */
export const LEVEL_STALE_MS = 150;

/** Raw meter 0..1 → displayed wobble: silence is still, any speech wobbles visibly. */
export function displayLevel(raw: number): number {
  if (!(raw > 0.02)) return 0;
  return Math.min(1, 0.3 + 0.9 * raw);
}

export type LevelWatch = {
  /** A raw level for this user arrived: show it mapped, and restart their stale timer. */
  level(userId: string, raw: number): void;
  /** Drop this user to 0 now. */
  reset(userId: string): void;
};

export function createLevelWatch(o: {
  staleMs: number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (h: unknown) => void;
  show: (userId: string, level: number) => void;
}): LevelWatch {
  const timers = new Map<string, unknown>();
  const clear = (id: string) => {
    const t = timers.get(id);
    if (t !== undefined) o.clearTimer(t);
    timers.delete(id);
  };
  return {
    level(id, raw) {
      clear(id);
      const v = displayLevel(raw);
      o.show(id, v);
      if (v > 0) {
        timers.set(
          id,
          o.setTimer(() => {
            timers.delete(id);
            o.show(id, 0);
          }, o.staleMs),
        );
      }
    },
    reset(id) {
      clear(id);
      o.show(id, 0);
    },
  };
}
