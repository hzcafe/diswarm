import { randomBytes } from 'node:crypto';
import type { Store } from './store.js';

interface Preferences { minutes: number; quietStart: number | null; quietEnd: number | null; blocked: number }
interface Batch { id: number; owner: string; receipt: string; state: string; attempts: number; due: number }
export class InboxDMUnavailable extends Error { }
export type InboxNoticeSender = (owner: string, receipt: string, recover: boolean, allowed: () => Promise<boolean>) => Promise<string | null>;
const defaults: Preferences = { minutes: 0, quietStart: null, quietEnd: null, blocked: 0 };

function afterQuietHours(at: number, p: Preferences) {
  if (p.quietStart === null || p.quietEnd === null) return at;
  const date = new Date(at);
  const hour = date.getUTCHours();
  const quiet = p.quietStart < p.quietEnd ? hour >= p.quietStart && hour < p.quietEnd : hour >= p.quietStart || hour < p.quietEnd;
  if (!quiet) return at;
  if (hour >= p.quietEnd) date.setUTCDate(date.getUTCDate() + 1);
  date.setUTCHours(p.quietEnd, 0, 0, 0);
  return date.getTime();
}

export class BoardNotices {
  private timer?: ReturnType<typeof setTimeout>;
  private deadline?: number;
  private running?: Promise<void>;
  private started = false;
  private readonly now: () => number = Date.now;
  constructor(private readonly store: Store, private readonly forum: string, private readonly eligible: (owner: string, item: number) => Promise<boolean>,
    private readonly send?: InboxNoticeSender) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_notice_preferences(
      forum TEXT NOT NULL,owner TEXT NOT NULL,minutes INTEGER NOT NULL,quietStart INTEGER,quietEnd INTEGER,blocked INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(forum,owner));
      CREATE TABLE IF NOT EXISTS board_notice_batches(id INTEGER PRIMARY KEY,forum TEXT NOT NULL,owner TEXT NOT NULL,receipt TEXT NOT NULL,
        due INTEGER NOT NULL,state TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,message TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS board_notice_pending ON board_notice_batches(forum,owner) WHERE state='pending';
      CREATE INDEX IF NOT EXISTS board_notice_due ON board_notice_batches(forum,state,due);
      CREATE TABLE IF NOT EXISTS board_notice_items(batch INTEGER NOT NULL,item INTEGER NOT NULL,PRIMARY KEY(batch,item));`);
  }
  preferences(owner: string) {
    return this.store.db.query<Preferences, [string, string]>('SELECT minutes,quietStart,quietEnd,blocked FROM board_notice_preferences WHERE forum=? AND owner=?')
      .get(this.forum, owner) ?? defaults;
  }
  configure(owner: string, minutes: number, quietStart: number | null, quietEnd: number | null) {
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440 || (quietStart === null) !== (quietEnd === null) ||
      [quietStart, quietEnd].some(h => h !== null && (!Number.isInteger(h) || h < 0 || h > 23)) || (quietStart !== null && quietStart === quietEnd))
      {throw new Error('Choose a digest interval of 1–1440 minutes or 0 to turn it off. Supply two distinct UTC hours for quiet hours.');}
    const p = { minutes, quietStart, quietEnd, blocked: 0 };
    this.store.db.transaction(() => {
      this.store.db.query(`INSERT INTO board_notice_preferences VALUES (?,?,?,?,?,0) ON CONFLICT(forum,owner)
        DO UPDATE SET minutes=excluded.minutes,quietStart=excluded.quietStart,quietEnd=excluded.quietEnd,blocked=0`).run(this.forum, owner, minutes, quietStart, quietEnd);
      if (!minutes) this.store.db.query("UPDATE board_notice_batches SET state=CASE state WHEN 'sending' THEN 'unconfirmed' ELSE 'canceled' END WHERE forum=? AND owner=? AND state IN ('pending','sending')").run(this.forum, owner);
      else this.store.db.query("UPDATE board_notice_batches SET due=? WHERE forum=? AND owner=? AND state IN ('pending','sending')").run(afterQuietHours(this.now() + minutes * 60_000, p), this.forum, owner);
    }).immediate();
    this.schedule();
    return p;
  }
  changed(owner: string, item: number) {
    const p = this.preferences(owner);
    if (!p.minutes || p.blocked) return;
    this.store.db.query(`INSERT INTO board_notice_batches(forum,owner,receipt,due,state) VALUES (?,?,?,?,'pending')
      ON CONFLICT(forum,owner) WHERE state='pending' DO NOTHING`).run(this.forum, owner, randomBytes(12).toString('hex'), afterQuietHours(this.now() + p.minutes * 60_000, p));
    this.store.db.query(`INSERT OR IGNORE INTO board_notice_items(batch,item)
      SELECT id,? FROM board_notice_batches WHERE forum=? AND owner=? AND state='pending'`).run(item, this.forum, owner);
    this.schedule();
  }
  start() { this.started = true; this.schedule(); }
  async close() {
    this.started = false;
    clearTimeout(this.timer);
    this.deadline = undefined;
    await this.running;
  }
  private schedule() {
    if (!this.started || !this.send || this.running) return;
    const next = this.store.db.query<{ due: number | null }, [string]>("SELECT MIN(due) AS due FROM board_notice_batches WHERE forum=? AND state IN ('pending','sending')").get(this.forum)?.due ?? undefined;
    if (next === this.deadline) return;
    clearTimeout(this.timer);
    this.deadline = next;
    if (next !== undefined) {this.timer = setTimeout(() => {
      this.deadline = undefined;
      void this.drain().catch(error => console.error('Board Inbox notices:', error));
    }, Math.max(0, Math.min(next - this.now(), 2_147_483_647)));}
  }
  drain() {
    if (this.running) return this.running;
    this.running = this.deliverDue().finally(() => { this.running = undefined; this.schedule(); });
    return this.running;
  }
  private async deliverDue() {
    while (this.started && this.send) {
      const batch = this.store.db.query<Batch, [string, number]>(`SELECT id,owner,receipt,state,attempts,due FROM board_notice_batches
        WHERE forum=? AND state IN ('pending','sending') AND due<=? ORDER BY due,id LIMIT 1`).get(this.forum, this.now());
      if (!batch) return;
      const pref = this.preferences(batch.owner);
      const next = afterQuietHours(this.now(), pref);
      if (next > this.now()) {
        this.store.db.query('UPDATE board_notice_batches SET due=? WHERE id=?').run(next, batch.id);
        continue;
      }
      this.store.db.query("UPDATE board_notice_batches SET state='sending' WHERE id=?").run(batch.id);
      await this.deliverBatch(batch, this.send);
    }
  }
  private sending(batch: Batch) {
    return this.started && Boolean(this.store.db.query(`SELECT 1 FROM board_notice_batches b JOIN board_notice_preferences p
      ON p.forum=b.forum AND p.owner=b.owner WHERE b.id=? AND b.state='sending' AND b.due<=? AND p.minutes>0 AND p.blocked=0`).get(batch.id, this.now()));
  }
  private async allowed(batch: Batch) {
    if (!this.sending(batch)) return false;
    const rows = this.store.db.query<{ item: number }, [number]>('SELECT item FROM board_notice_items WHERE batch=?').all(batch.id);
    for (const { item } of rows) if (await this.eligible(batch.owner, item)) return this.sending(batch) && afterQuietHours(this.now(), this.preferences(batch.owner)) <= this.now();
    return false;
  }
  private async deliverBatch(batch: Batch, send: InboxNoticeSender) {
    const allowed = () => this.allowed(batch);
    try {
      const message = await allowed() ? await send(batch.owner, batch.receipt, batch.state === 'sending', allowed) : null;
      if (message) this.store.db.query("UPDATE board_notice_batches SET state='sent',message=? WHERE id=?").run(message, batch.id);
      else if (this.sending(batch)) this.settleUnsent(batch);
    } catch (error) {
      if (error instanceof InboxDMUnavailable && this.sending(batch)) this.block(batch.owner);
      else {this.store.db.query("UPDATE board_notice_batches SET attempts=attempts+1,due=MAX(due,?) WHERE id=? AND state='sending'")
        .run(this.now() + Math.min(300_000, 1000 * 2 ** Math.min(batch.attempts, 9)), batch.id);}
    }
  }
  private settleUnsent(batch: Batch) {
    const due = afterQuietHours(this.now(), this.preferences(batch.owner));
    if (due > this.now()) this.store.db.query('UPDATE board_notice_batches SET due=? WHERE id=?').run(due, batch.id);
    else this.store.db.query("UPDATE board_notice_batches SET state=? WHERE id=?").run(batch.state === 'sending' ? 'unconfirmed' : 'skipped',batch.id);
  }
  private block(owner: string) {
    this.store.db.transaction(() => {
      this.store.db.query('UPDATE board_notice_preferences SET blocked=1 WHERE forum=? AND owner=?').run(this.forum, owner);
      this.store.db.query("UPDATE board_notice_batches SET state='blocked' WHERE forum=? AND owner=? AND state IN ('sending','pending')").run(this.forum, owner);
    }).immediate();
  }
}
