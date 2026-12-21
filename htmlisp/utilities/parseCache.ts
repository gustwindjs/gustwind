// Bound both the number of trees and the total UTF-16 source length. A single
// generated document should not evict the entire working set of components.
export function cacheParser<T>(
  parse: (source: string) => T,
  maxEntries: number,
  maxLength: number,
) {
  const entries = new Map<string, T>();
  let length = 0;
  return (source: string): T => {
    if (source.length > maxLength / 4) return parse(source);
    const hit = entries.get(source);
    if (hit !== undefined) {
      entries.delete(source);
      entries.set(source, hit);
      return hit;
    }

    const result = parse(source);
    if (result === undefined) return result;
    while (entries.size >= maxEntries || length + source.length > maxLength) {
      const oldest = entries.keys().next().value!;
      entries.delete(oldest);
      length -= oldest.length;
    }
    entries.set(source, result);
    length += source.length;
    return result;
  };
}
