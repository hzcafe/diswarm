export class DueQueue<Row extends { due: number }> {
  private running?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(private readonly next: () => Row | null, private readonly deliver: (row: Row) => Promise<void>) {
    this.schedule();
  }

  schedule() {
    clearTimeout(this.timer);
    if (this.closed || this.running) return;
    const next = this.next();
    if (!next) return;
    this.timer = setTimeout(() => {
      // A persisted deadline can move while this timer is asleep.
      const due = this.next();
      if (!due || due.due > Date.now()) return this.schedule();
      this.running = Promise.resolve().then(() => this.deliver(due)).finally(() => {
        this.running = undefined;
        this.schedule();
      });
    }, Math.min(2_147_483_647, Math.max(0, next.due - Date.now()))).unref();
  }

  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    await Promise.allSettled([this.running]);
  }
}
