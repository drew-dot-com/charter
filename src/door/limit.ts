/** At most `max` hits per key within `windowMs`. Counts the attempt it allows. */
export function slidingLimit(now: () => number, max: number, windowMs: number): (key: string) => boolean {
  const hits = new Map<string, number[]>();
  let lastSweep = Number.NEGATIVE_INFINITY;
  return (key) => {
    const t = now();
    // Sweeping on every call once the map is large is O(N^2) under a
    // distinct-key burst, and nothing expires faster than the window, so
    // a sweep a quarter-window apart evicts just as well. Empty entries
    // (a refused first hit) have no last hit to compare and are dropped too.
    if (hits.size > 256 && t - lastSweep >= windowMs / 4) {
      lastSweep = t;
      for (const [k, v] of hits) if (v.length === 0 || v[v.length - 1]! <= t - windowMs) hits.delete(k);
    }
    const recent = (hits.get(key) ?? []).filter((x) => x > t - windowMs);
    const ok = recent.length < max;
    if (ok) recent.push(t);
    if (recent.length > 0) hits.set(key, recent);
    else hits.delete(key);
    return ok;
  };
}
