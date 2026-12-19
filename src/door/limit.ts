/**
 * Distinct keys one limiter retains at most. The keys are attacker-influenced (source IPs, submitted
 * host URLs), so retention is bounded no matter how many distinct keys arrive inside one window.
 */
export const MAX_KEYS = 4096;

/** Above this many retained keys, expired ones are swept (at most once per quarter window). */
const SWEEP_ABOVE = 256;

/**
 * At most `max` hits per key within `windowMs`. Counts the attempt it allows.
 *
 * One bounded structure for the whole family: `hits` is kept in least-recently-hit order and never
 * holds more than MAX_KEYS keys or an empty hit list, so neither distinct-key floods nor refused
 * calls grow it without bound, and the expired-key sweep is rate-limited instead of running a full
 * scan on every call once the map is large. When a new key arrives at the cap, the
 * least-recently-hit keys are evicted to make room: a flood churns its own oldest keys rather than
 * denying every new key for the rest of the window, and a key still being hit (allowed or refused)
 * is refreshed to the back and keeps its accounting.
 */
export function slidingLimit(now: () => number, max: number, windowMs: number): (key: string) => boolean {
  const hits = new Map<string, number[]>();
  let lastSweep = Number.NEGATIVE_INFINITY;
  return (key) => {
    const t = now();
    if (hits.size > SWEEP_ABOVE && t - lastSweep >= windowMs / 4) {
      lastSweep = t;
      for (const [k, v] of hits) if (v.length === 0 || v[v.length - 1]! <= t - windowMs) hits.delete(k);
    }
    const recent = (hits.get(key) ?? []).filter((x) => x > t - windowMs);
    const ok = recent.length < max;
    if (ok) recent.push(t);
    if (recent.length === 0) {
      // A refused call with nothing in the window (max <= 0) retains no entry: an empty list has no
      // last hit for the sweep to expire, so storing it would leak one entry per distinct key.
      hits.delete(key);
      return ok;
    }
    if (!hits.has(key)) {
      while (hits.size >= MAX_KEYS) hits.delete(hits.keys().next().value!);
    }
    hits.delete(key);
    hits.set(key, recent);
    return ok;
  };
}
