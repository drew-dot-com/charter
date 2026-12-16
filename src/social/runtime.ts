import type { StateStore } from './state.js';

/** `base` with a time limit on every call, keeping any signal the caller passed. */
export function timedFetch(ms: number, base: typeof fetch = fetch): typeof fetch {
  return (input, init) => {
    const limit = AbortSignal.timeout(ms);
    // A caller may carry its signal on a Request input instead of in init; spreading init alone
    // would drop it, so only the timeout could ever abort the call.
    const passed = init && 'signal' in init ? init.signal : input instanceof Request ? input.signal : undefined;
    return base(input, { ...init, signal: passed ? AbortSignal.any([passed, limit]) : limit });
  };
}

/** The Gemini call budget: one state update per call, refused once today's count reaches the cap. */
export function geminiAllowance(state: StateStore, cap: number): () => boolean {
  return () => {
    let ok = false;
    state.update((s) => {
      if (s.geminiCallsToday >= cap) return;
      s.geminiCallsToday += 1;
      ok = true;
    });
    return ok;
  };
}

/** Runs `tick` every `everyMs` after each run ends, so a slow tick never overlaps itself. Stops on abort. */
export function schedule(
  name: string,
  everyMs: number,
  firstDelayMs: number,
  tick: () => Promise<void>,
  onError: (name: string, e: unknown) => Promise<void>,
  signal: AbortSignal,
): void {
  let timer: NodeJS.Timeout | undefined;
  const run = async (): Promise<void> => {
    if (signal.aborted) return;
    try {
      await tick();
    } catch (e) {
      await onError(name, e).catch(() => {});
    }
    if (!signal.aborted) timer = setTimeout(run, everyMs);
  };
  timer = setTimeout(run, firstDelayMs);
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
}
