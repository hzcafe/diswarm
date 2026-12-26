import type { Database } from 'bun:sqlite';
import { stat, statfs } from 'node:fs/promises';
import { dirname } from 'node:path';

export class BoardBusy extends Error {
  constructor(public readonly timedOut = false) {
    super(
      timedOut
        ? 'The Board report exceeded its execution time. Try a smaller report.'
        : 'The Board report queue is busy. Retry shortly.'
    );
  }
}

// One expensive report at a time. Expired and cancelled jobs leave the queue immediately.
export class BoardReportQueue {
  private readonly waiting = new Map<() => void, () => void>();
  private running?: Promise<void>;
  private closed = false;
  private completed = 0;
  private slow = 0;
  private shed = 0;
  private timedOut = 0;
  constructor(
    private readonly maximum = 1000,
    private readonly waitMs = 15_000,
    private readonly slowMs = 10_000,
    private readonly executionMs = 120_000
  ) {}
  status() {
    return {
      active: Number(!!this.running),
      queued: this.waiting.size,
      completed: this.completed,
      slow: this.slow,
      shed: this.shed,
      timedOut: this.timedOut,
      executionMs: this.executionMs,
      capacity: this.maximum,
      waitMs: this.waitMs,
      slowMs: this.slowMs
    };
  }
  run<T>(work: (scoped: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new Error('The Board is closing.'));
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.running && this.waiting.size >= this.maximum) {
      this.shed++;
      return Promise.reject(new BoardBusy());
    }
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const release = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        this.waiting.delete(start);
      };
      const abort = () => {
        release();
        reject(signal?.reason);
      };
      const start = () => {
        release();
        const began = performance.now();
        const execution = new AbortController();
        const scoped = signal ? AbortSignal.any([execution.signal, signal]) : execution.signal;
        const deadline = setTimeout(() => {
          this.timedOut++;
          execution.abort(new BoardBusy(true));
        }, this.executionMs);
        const interrupted = () => reject(scoped.reason);
        scoped.addEventListener('abort', interrupted, { once: true });
        this.running = Promise.resolve()
          .then(() => {
            scoped.throwIfAborted();
            return work(scoped);
          })
          .finally(() => {
            clearTimeout(deadline);
            scoped.removeEventListener('abort', interrupted);
            this.completed++;
            if (performance.now() - began >= this.slowMs) this.slow++;
            this.running = undefined;
            this.waiting.keys().next().value?.();
          })
          .then(resolve, reject);
      };
      if (!this.running) {
        start();
        return;
      }
      this.waiting.set(start, () => {
        release();
        reject(new Error('The Board is closing.'));
      });
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => {
        release();
        this.shed++;
        reject(new BoardBusy());
      }, this.waitMs);
    });
  }
  close() {
    this.closed = true;
    for (const cancel of this.waiting.values()) cancel();
    return this.running;
  }
}

export class BoardHealth {
  private readonly started = performance.now();
  private readonly requests = { active: 0, completed: 0, clientErrors: 0, serverErrors: 0 };
  private readonly active = { waits: 0, uploads: 0 };
  async handle(run: () => Promise<Response>) {
    this.requests.active++;
    try {
      const res = await run();
      if (res.status >= 500) this.requests.serverErrors++;
      else if (res.status >= 400) this.requests.clientErrors++;
      return res;
    } catch (error) {
      this.requests.serverErrors++;
      throw error;
    } finally {
      this.requests.active--;
      this.requests.completed++;
    }
  }
  async during<T>(kind: 'waits' | 'uploads', run: () => Promise<T>) {
    this.active[kind]++;
    try {
      return await run();
    } finally {
      this.active[kind]--;
    }
  }
  hostLoad() {
    return { ...this.active, requests: { ...this.requests } };
  }
  async resources(db: Database) {
    let registryReadable = false;
    try {
      registryReadable =
        db
          .query<
            { n: number },
            []
          >("SELECT COUNT(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('meta','board_events','board_tasks')")
          .get()?.n === 3;
    } catch {
      /* An unreadable registry is reported as registryReadable: false. */
    }
    const file = db.filename;
    const memory = !file || file === ':memory:';
    const fileSize = async (path: string, missing: number | null) => {
      try {
        return (await stat(path)).size;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'ENOENT' ? missing : null;
      }
    };
    const [databaseBytes, walBytes, freeBytes] = memory
      ? [null, null, null]
      : await Promise.all([
          fileSize(file, null),
          fileSize(file + '-wal', 0),
          statfs(dirname(file)).then(
            (fs) => fs.bavail * fs.bsize,
            () => null
          )
        ]);
    return {
      measuredAt: Date.now(),
      uptimeSeconds: Math.floor((performance.now() - this.started) / 1000),
      registryReadable,
      storage: { kind: memory ? 'memory' : 'file', databaseBytes, walBytes, freeBytes },
      replication: null
    };
  }
}
