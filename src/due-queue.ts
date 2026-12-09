/** The caller supplies pending rows in deadline order. Rows with the same key share one delivery. */
export class DueQueue<Row extends { due: number }> {
  private active = new Map<string, Promise<void>>();
  private timer?: ReturnType<typeof setTimeout>;
  private readonly now: () => number;
  closed = false;

  constructor(
    private pending: () => Iterable<Row>,
    private deliver: (row: Row) => Promise<void>,
    private options: { key?: (row: Row) => string; now?: () => number; unref?: boolean } = {}
  ) {
    this.now = options.now ?? Date.now;
    this.schedule();
  }

  private key(row: Row) {
    return this.options.key?.(row) ?? '';
  }

  run(row: Row) {
    const key = this.key(row);
    const prior = this.active.get(key);
    if (prior) return prior;
    if (this.closed) return Promise.resolve();
    const work = this.deliver(row).finally(() => {
      this.active.delete(key);
      this.schedule();
    });
    this.active.set(key, work);
    return work;
  }

  private next() {
    for (const row of this.pending()) if (!this.active.has(this.key(row))) return row;
  }

  schedule() {
    clearTimeout(this.timer);
    if (this.closed || (!this.options.key && this.active.size)) return;
    const next = this.next();
    if (!next) return;
    this.timer = setTimeout(() => {
      // Deadlines can change in storage or extend beyond the maximum timer delay.
      const due = this.next();
      if (due && due.due <= this.now()) void this.run(due);
      this.schedule();
    }, Math.min(2_147_483_647, Math.max(0, next.due - this.now())));
    if (this.options.unref) this.timer.unref();
  }

  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    await Promise.allSettled(this.active.values());
  }
}
