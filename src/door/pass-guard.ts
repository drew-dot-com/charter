/**
 * Wraps a timer pass so a pass still running when the timer fires again is not doubled: the later call
 * starts nothing and returns at once. The guard clears however the pass ends, so the first timer tick
 * after it settles runs a fresh pass. The same busy guard startProbes and startChannelReaper keep inline,
 * shared here because main.ts wires two timers with it and cannot be imported by a test.
 */
export function guardedPass<Args extends unknown[]>(pass: (...args: Args) => Promise<void>): (...args: Args) => Promise<void> {
  let busy = false;
  return async (...args) => {
    if (busy) return;
    busy = true;
    try {
      await pass(...args);
    } finally {
      busy = false;
    }
  };
}
