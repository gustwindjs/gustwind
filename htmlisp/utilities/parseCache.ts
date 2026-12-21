// Bound both the number of trees and the total UTF-16 source length. A single
// generated document should not evict the entire working set of components.
export function cacheParser<T>(
  parse: (source: string) => T,
  maxEntries: number,
  maxLength: number,
) {
  const entries = new Map<string, T>();
  let length = 0;
  let latest: string | undefined;
  return (source: string): T => {
    if (source.length > maxLength / 4) return parse(source);
    const hit = entries.get(source);
    if (hit !== undefined) {
      if (latest !== source) {
        entries.delete(source);
        entries.set(source, hit);
        latest = source;
      }
      return hit;
    }

    const result = parse(source);
    if (result === undefined) return result;
    if (entries.size >= maxEntries || length + source.length > maxLength) {
      // Amortize iterator creation and scanning of deleted Map slots when
      // many unique templates arrive. Keep small caches exact.
      const target = maxEntries - Math.max(1, Math.floor(maxEntries / 16));
      for (const oldest of entries.keys()) {
        entries.delete(oldest);
        length -= oldest.length;
        if (entries.size <= target && length + source.length <= maxLength) break;
      }
    }
    entries.set(source, result);
    latest = source;
    length += source.length;
    return result;
  };
}
