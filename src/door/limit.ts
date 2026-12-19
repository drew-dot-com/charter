/**
 * Most distinct keys one limiter retains at once. The keys are
 * attacker-influenced (source IPs, submitted host URLs), so the map is
 * capped: past this many keys the least-recently-hit ones are forgotten
 * to make room, instead of memory growing with every distinct key seen
 * inside a window.
 */
export const LIMIT_MAX_KEYS = 4096;

/** The expired-entry sweep only runs once the map is bigger than this. */
const SWEEP_ABOVE = 256;

/** At most `max` hits per key within `windowMs`. Counts the attempt it allows. */
export function slidingLimit(now: () => number, max: number, windowMs: number): (key: string) => boolean {
  // Insertion order is least-recently-hit first: every call re-inserts its
  // key at the end, so the front of the map is what eviction forgets.
  const hits = new Map<string, number[]>();
  let lastSweep = -Infinity;
  return (key) => {
    const t = now();
    // Reclaim expired keys at most four times per window, not on every
    // call: with hundreds of active keys a full scan per call is O(N^2)
    // over a burst. Between sweeps the cap below still bounds the map,
    // and eviction forgets the oldest keys first, expired ones included.
    if (hits.size > SWEEP_ABOVE && t - lastSweep >= windowMs / 4) {
      lastSweep = t;
      for (const [k, v] of hits) {
        if (v.length === 0 || v[v.length - 1]! <= t - windowMs) hits.delete(k);
      }
    }
    const recent = (hits.get(key) ?? []).filter((x) => x > t - windowMs);
    const ok = recent.length < max;
    if (ok) recent.push(t);
    if (recent.length === 0) {
      // Nothing to remember (a max of 0 refuses everything): store no
      // entry at all, rather than an empty list no sweep can expire.
      hits.delete(key);
      return ok;
    }
    if (hits.has(key)) {
      hits.delete(key);
    } else {
      while (hits.size >= LIMIT_MAX_KEYS) {
        const oldest = hits.keys().next();
        if (oldest.done) break;
        hits.delete(oldest.value);
      }
    }
    hits.set(key, recent);
    return ok;
  };
}
