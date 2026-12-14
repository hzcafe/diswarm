export class KeyedQueue {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const start = () => work();
    const pending = previous.then(start, start).finally(() => {
      if (this.tails.get(key) === pending) this.tails.delete(key);
    });
    this.tails.set(key, pending);
    return pending;
  }

  busy(key: string) {
    return this.tails.has(key);
  }

  async settled() {
    await Promise.allSettled(this.tails.values());
  }
}

/** Concurrent requests with the same key share the result. A later request starts fresh. */
export function shareInFlight<T>(pending: Map<string, Promise<T>>, key: string, work: () => Promise<T>): Promise<T> {
  const active = pending.get(key);
  if (active) return active;
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  pending.set(key, promise);
  void (async () => {
    try { resolve(await work()); }
    catch (error) { reject(error); }
    finally { pending.delete(key); }
  })();
  return promise;
}

/** A finishing operation hands its slot directly to the oldest waiting caller. */
export function limitConcurrency(capacity: () => number) {
  const waiting: Array<() => void> = [];
  let running = 0;
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (running >= capacity()) await new Promise<void>(resolve => waiting.push(resolve));
    else running++;
    try { return await work(); }
    finally {
      const next = waiting.shift();
      if (next) next(); else running--;
    }
  };
}
