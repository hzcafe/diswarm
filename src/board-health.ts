import type { Database } from 'bun:sqlite';
import { stat, statfs } from 'node:fs/promises';
import { dirname } from 'node:path';

export class BoardBusy extends Error {
  constructor(readonly timedOut = false) {
    super(
      timedOut
        ? 'The Board report exceeded its execution time. Try a smaller report.'
        : 'The Board report queue is busy. Retry shortly.'
    );
  }
}

type Settle<T> = { resolve: (value: T) => void; reject: (reason: unknown) => void };

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error(String(reason));
}

async function fileSize(path: string, missing: number | null) {
  try {
    return (await stat(path)).size;
  } catch (e) {
    return e instanceof Error && 'code' in e && e.code === 'ENOENT' ? missing : null;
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
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (this.running && this.waiting.size >= this.maximum) {
      this.shed++;
      return Promise.reject(new BoardBusy());
    }
    return new Promise<T>((resolve, reject) => {
      const settle = { resolve, reject };
      if (this.running) this.enqueue(work, settle, signal);
      else this.execute(work, settle, signal);
    });
  }
  private enqueue<T>(work: (scoped: AbortSignal) => Promise<T>, settle: Settle<T>, signal?: AbortSignal) {
    const cleanup: Array<() => void> = [];
    const release = () => {
      for (const step of cleanup) step();
    };
    const start = () => {
      release();
      this.execute(work, settle, signal);
    };
    cleanup.push(() => this.waiting.delete(start));
    this.waiting.set(start, () => {
      release();
      settle.reject(new Error('The Board is closing.'));
    });
    if (signal) {
      const abort = () => {
        release();
        settle.reject(abortReason(signal));
      };
      cleanup.push(() => signal.removeEventListener('abort', abort));
      signal.addEventListener('abort', abort, { once: true });
    }
    const timer = setTimeout(() => {
      release();
      this.shed++;
      settle.reject(new BoardBusy());
    }, this.waitMs);
    cleanup.push(() => clearTimeout(timer));
  }
  private execute<T>(work: (scoped: AbortSignal) => Promise<T>, settle: Settle<T>, signal?: AbortSignal) {
    const began = performance.now();
    const execution = new AbortController();
    const scoped = signal ? AbortSignal.any([execution.signal, signal]) : execution.signal;
    const deadline = setTimeout(() => {
      this.timedOut++;
      execution.abort(new BoardBusy(true));
    }, this.executionMs);
    const interrupted = () => settle.reject(abortReason(scoped));
    scoped.addEventListener('abort', interrupted, { once: true });
    this.running = Promise.resolve()
      .then(() => {
        scoped.throwIfAborted();
        return work(scoped);
      })
      .finally(() => {
        clearTimeout(deadline);
        scoped.removeEventListener('abort', interrupted);
        this.finish(began);
      })
      .then(settle.resolve, settle.reject);
  }
  private finish(began: number) {
    this.completed++;
    if (performance.now() - began >= this.slowMs) this.slow++;
    this.running = undefined;
    this.waiting.keys().next().value?.();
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
