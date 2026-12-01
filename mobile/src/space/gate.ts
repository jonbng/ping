// Small async helpers for the space's one-at-a-time requests (pure; unit-tested under bun).

/**
 * One request at a time. `run(fn)` marks the gate busy synchronously (before fn's first await),
 * so a second tap delivered before React re-renders is ignored (resolves undefined, fn not called).
 * `onChange` mirrors the flag into React state for the disabled buttons.
 */
export function createBusyGate(onChange: (busy: boolean) => void = () => {}) {
  let busy = false;
  return {
    isBusy: () => busy,
    async run<T>(fn: () => Promise<T>): Promise<T | undefined> {
      if (busy) return undefined;
      busy = true;
      onChange(true);
      try {
        return await fn();
      } finally {
        busy = false;
        onChange(false);
      }
    },
  };
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Calls `fn`; if it rejects, waits `delayMs` and tries once more. Rejects with the second error. */
export async function retryOnce<T>(fn: () => Promise<T>, delayMs: number, sleep = wait): Promise<T> {
  try {
    return await fn();
  } catch {
    await sleep(delayMs);
    return fn();
  }
}
