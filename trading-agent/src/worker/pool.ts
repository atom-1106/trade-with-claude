/**
 * Bounded concurrency pool — drains an item list with N parallel workers.
 * Failures per item are isolated and reported alongside successes.
 */
export interface PoolResult<T, R> {
  item: T;
  ok: boolean;
  value?: R;
  error?: Error;
}

export async function runPool<T, R>(
  items: T[],
  worker: (item: T) => Promise<R>,
  concurrency: number,
): Promise<PoolResult<T, R>[]> {
  const results: PoolResult<T, R>[] = new Array(items.length);
  let cursor = 0;

  async function drain(): Promise<void> {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      const item = items[i];
      try {
        const value = await worker(item);
        results[i] = { item, ok: true, value };
      } catch (err) {
        results[i] = { item, ok: false, error: err as Error };
      }
    }
  }

  const n = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: n }, () => drain()));
  return results;
}
