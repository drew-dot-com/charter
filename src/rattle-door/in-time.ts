// For tests that wait for something a program does by itself, on a machine that may stand still for some seconds.
import { setTimeout as sleep } from 'node:timers/promises';

/** How long something may take that takes a moment. */
const LONG_MS = 10_000;

/** Runs a check again until it passes, and gives what it gives. Once the time is over it fails as the check did last. The check may not change what it looks at. */
export async function inTime<T>(check: () => T | Promise<T>, ms = LONG_MS): Promise<T> {
  for (const until = Date.now() + ms; ; await sleep(100)) {
    try {
      return await check();
    } catch (e) {
      if (Date.now() >= until) throw e;
    }
  }
}

/** Measures up to three times, until it took less than `most`. What is slow by itself is so each time, and a machine that stood still for a moment is not. `once` has to begin anew each time. */
export async function quickly<T extends { ms: number }>(most: number, once: () => Promise<T>): Promise<T> {
  for (let left = 2; ; left--) {
    const it = await once();
    if (it.ms < most || left === 0) return it;
  }
}
