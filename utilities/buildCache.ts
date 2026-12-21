import { createHash } from "node:crypto";

export function fingerprint(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

export type BuildCacheStorage = {
  read(): Promise<string | undefined>;
  write(archive: string): Promise<void>;
};

/** One snapshot per build. Storage owns authentication and failure policy. */
export async function createBuildCache<T>(storage: BuildCacheStorage) {
  const archive = await storage.read();
  const previous = new Map<string, string>(
    archive === undefined ? [] : JSON.parse(archive),
  );
  const next = new Map<string, string>();
  let hits = 0;
  let misses = 0;

  function lookup(inputs: readonly string[]) {
    const key = fingerprint(JSON.stringify(inputs));
    const saved = next.get(key) ?? previous.get(key);
    if (saved !== undefined) {
      hits++;
      next.set(key, saved);
    }
    return { key, saved };
  }

  function store(key: string, value: T): T {
    // Callers can decorate the returned object without changing the snapshot.
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new TypeError("Expected a JSON value");
    next.set(key, encoded);
    misses++;
    return value;
  }

  function compute(inputs: readonly string[], build: () => T): T {
    const { key, saved } = lookup(inputs);
    return saved === undefined ? store(key, build()) : JSON.parse(saved);
  }

  async function computeAsync(
    inputs: readonly string[],
    build: () => Promise<T>,
  ): Promise<T> {
    const { key, saved } = lookup(inputs);
    return saved === undefined ? store(key, await build()) : JSON.parse(saved);
  }

  async function finish() {
    if (misses || next.size !== previous.size) {
      await storage.write(JSON.stringify([...next]));
    }
    return { hits, misses };
  }

  return { compute, computeAsync, finish };
}
