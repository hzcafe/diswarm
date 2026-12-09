import { DueQueue } from './due-queue.js';
import type { LocalTimerTask } from '@vercel/board/backend-local';
import type { Store } from './store.js';

type Alarm = { space: string; key: string; due: number; attempts: number; body: string | null };

/** Board owns the schedule journal. The bridge owns delivery of its native timer envelopes. */
export class BoardScheduleTimers {
  private readonly queue: DueQueue<{ due: number }>;
  constructor(
    private store: Store,
    private forum: string,
    private deliver: (space: string, task: LocalTimerTask | null) => Promise<void>
  ) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_space_timers(
      forum TEXT NOT NULL,space TEXT NOT NULL,key TEXT NOT NULL,due INTEGER NOT NULL,body TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(forum,space,key));
      CREATE INDEX IF NOT EXISTS board_space_timers_due ON board_space_timers(forum,due);`);
    // One journal replay per mount at startup also covers a crash between native creation and arming.
    store.db
      .query(
        `INSERT OR IGNORE INTO board_space_timers(forum,space,key,due,body)
      SELECT forum,id,'recover',0,NULL FROM board_spaces WHERE forum=? AND ready=1`
      )
      .run(forum);
    this.queue = new DueQueue(
      () => this.store.db.query<{ due: number }, [string]>(
        'SELECT due FROM board_space_timers WHERE forum=? ORDER BY due LIMIT 1'
      ).iterate(this.forum),
      () => this.dispatch(),
      { unref: true }
    );
  }
  enqueue(space: string, task: LocalTimerTask) {
    if (task.contract !== 'board-schedules') return false;
    const key = JSON.stringify([task.kind, task.id ?? task.sessionId, task.kind === 'drain' ? task.dueAt : null]);
    this.store.db
      .query('INSERT OR IGNORE INTO board_space_timers(forum,space,key,due,body) VALUES(?,?,?,?,?)')
      .run(this.forum, space, key, task.dueAt, JSON.stringify(task));
    this.queue.schedule();
    return true;
  }
  private async dispatch() {
    const alarm = this.store.db
      .query<
        Alarm,
        [string, number]
      >('SELECT space,key,due,body,attempts FROM board_space_timers WHERE forum=? AND due<=? ORDER BY due,rowid LIMIT 1')
      .get(this.forum, Date.now());
    if (!alarm) return;
    try {
      await this.deliver(alarm.space, alarm.body === null ? null : JSON.parse(alarm.body));
      this.store.db
        .query('DELETE FROM board_space_timers WHERE forum=? AND space=? AND key=?')
        .run(this.forum, alarm.space, alarm.key);
    } catch {
      // Temporary Discord or storage failures leave other due deliveries eligible.
      const delay = Math.min(60_000, 1000 * 2 ** Math.min(alarm.attempts, 6));
      this.store.db
        .query('UPDATE board_space_timers SET attempts=attempts+1,due=? WHERE forum=? AND space=? AND key=?')
        .run(Date.now() + delay, this.forum, alarm.space, alarm.key);
    }
  }
  close() {
    return this.queue.close();
  }
}
