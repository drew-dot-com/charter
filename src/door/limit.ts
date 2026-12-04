/** At most `max` hits per key within `windowMs`. Counts the attempt it allows. */
export function slidingLimit(now: () => number, max: number, windowMs: number): (key: string) => boolean {
  const hits = new Map<string, number[]>();
  return (key) => {
    if (!(max > 0) || !(windowMs > 0)) return false;
    const t = now();
    if (hits.size > 256) {
      for (const [k, v] of hits) {
        if (v.length === 0 || v[v.length - 1]! <= t - windowMs) hits.delete(k);
      }
    }
    const recent = (hits.get(key) ?? []).filter((x) => x > t - windowMs);
    const ok = recent.length < max;
    if (ok) recent.push(t);
    if (recent.length > 0) hits.set(key, recent);
    else hits.delete(key);
    return ok;
  };
}
