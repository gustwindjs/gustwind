// Preserve the first rejection, but let siblings finish using shared resources.
async function drainAll<T>(work: Promise<T>[]) {
  try {
    return await Promise.all(work);
  } catch (error) {
    await Promise.allSettled(work);
    throw error;
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
) {
  const workerCount = Math.max(1, Math.min(concurrency, items.length || 1));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  await drainAll(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex++;

        try {
          results[index] = await fn(items[index], index);
        } catch (error) {
          nextIndex = items.length;
          throw error;
        }
      }
    }),
  );

  return results;
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<void>,
) {
  await mapWithConcurrency(items, concurrency, fn);
}

export { drainAll, mapWithConcurrency, runWithConcurrency };
