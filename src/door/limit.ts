/** At most `max` hits per key within `windowMs`. Counts the attempt it allows. */
export const LIMIT_MAX_KEYS = 4096;

export function slidingLimit(
  now: () => number,
  max: number,
  windowMs: number,
  maxKeys: number = LIMIT_MAX_KEYS,
): (key: string) => boolean {
  const hits = new Map<string, number[]>();
  return (key) => {
    const t = now();
    if (hits.size > 256) {
      for (const [k, v] of hits) if (v[v.length - 1]! <= t - windowMs) hits.delete(k);
    }
    if (!hits.has(key) && hits.size >= maxKeys) {
      // Inside one window nothing else bounds the number of distinct keys: rate-limit keys are
      // attacker-influenced (request IPs, submitted URLs), so evict the least recently hit key
      // to keep the retained set bounded. Per-key accounting for an evicted key restarts.
      let oldestKey: string | undefined;
      let oldestHit = t + 1;
      for (const [k, v] of hits) {
        const last = v[v.length - 1]!;
        if (last < oldestHit) {
          oldestHit = last;
          oldestKey = k;
        }
      }
      hits.delete(oldestKey!);
    }
    const recent = (hits.get(key) ?? []).filter((x) => x > t - windowMs);
    const ok = recent.length < max;
    if (ok) recent.push(t);
    hits.set(key, recent);
    return ok;
  };
}
