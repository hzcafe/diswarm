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
