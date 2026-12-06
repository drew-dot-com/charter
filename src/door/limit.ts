/** Retained keys per limiter. Bounds memory: distinct keys inside one window cannot grow the map past this. */
const MAX_KEYS = 256;

/** At most `max` hits per key within `windowMs`. Counts the attempt it allows. */
export function slidingLimit(now: () => number, max: number, windowMs: number): (key: string) => boolean {
  const hits = new Map<string, number[]>();
  return (key) => {
    const t = now();
    if (!hits.has(key) && hits.size >= MAX_KEYS) {
      for (const [k, v] of hits) if ((v[v.length - 1] ?? -Infinity) <= t - windowMs) hits.delete(k);
      // Fail closed: never evict a live key. A saturated key's last hit
      // freezes (rejected attempts do not refresh it), so oldest-key
      // eviction would let a flood of dummy keys reset an exhausted bucket
      // inside its window. New keys are refused while the map is full and
      // admitted again once entries expire and are reclaimed above.
      if (hits.size >= MAX_KEYS) return false;
    }
    const recent = (hits.get(key) ?? []).filter((x) => x > t - windowMs);
    const ok = recent.length < max;
    if (ok) recent.push(t);
    hits.set(key, recent);
    return ok;
  };
}
