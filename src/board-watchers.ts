import { cursorPage } from './pagination.js';
import { DueQueue } from './due-queue.js';
import { addColumns } from './sqlite-columns.js';
import { randomUUID } from 'node:crypto';
import type { MessageView } from '@vercel/board';
import type { Store } from './store.js';
import {
  managedGeneration, readChain, watcherIdle, watcherProfile,
  type Api, type ManagedWatcher, type WatchEffect, type WatchSpec
} from './board-watchers-spec.js';
import { deliverEffect, remindWatcher, type DeliverHooks, type Reminder } from './board-watchers-effects.js';

export {
  managedGeneration, watcherIdentity, watcherProfile, watchSpec, WatchRequestError,
  type ManagedWatcher, type WatchEffect, type WatchSpec
} from './board-watchers-spec.js';
export type { DeliverHooks, Reminder } from './board-watchers-effects.js';

export type WatcherInstall = {
  space: string;
  channel: string;
  spec: WatchSpec;
  member: string;
  approver: string;
  request: string;
  expected: string;
};
export class BoardWatchers {
  private readonly queue: DueQueue<ManagedWatcher & { due: number }>;
  private readonly retryDelay = new Map<string, number>();
  constructor(
    private readonly store: Store,
    private readonly forum: string,
    private readonly run: (w: ManagedWatcher) => Promise<number>
  ) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_space_watchers(
      gen TEXT PRIMARY KEY,forum TEXT NOT NULL,space TEXT NOT NULL,channel TEXT NOT NULL,name TEXT NOT NULL,spec TEXT NOT NULL,
      member TEXT NOT NULL,approver TEXT NOT NULL,request TEXT NOT NULL,expected TEXT NOT NULL,stopper TEXT,grantId TEXT,state TEXT NOT NULL,due INTEGER NOT NULL,detail TEXT,
      UNIQUE(space,approver,request));
      CREATE UNIQUE INDEX IF NOT EXISTS board_space_watch_active ON board_space_watchers(space,channel,name) WHERE state!='stopped';
      CREATE INDEX IF NOT EXISTS board_space_watch_due ON board_space_watchers(forum,due) WHERE state!='stopped';
      CREATE TABLE IF NOT EXISTS board_space_watch_effects(
       gen TEXT NOT NULL,matchId TEXT NOT NULL,lease TEXT NOT NULL,source TEXT NOT NULL,cursor TEXT NOT NULL,root TEXT NOT NULL,
       origin TEXT NOT NULL,sourceActor TEXT NOT NULL,eventKind TEXT NOT NULL,parent TEXT,chain TEXT NOT NULL,effect TEXT NOT NULL UNIQUE,nativeId TEXT,state TEXT NOT NULL,acked INTEGER NOT NULL DEFAULT 0,reason TEXT,
       PRIMARY KEY(gen,matchId));
      CREATE INDEX IF NOT EXISTS board_space_watch_origin ON board_space_watch_effects(origin,state);
      CREATE INDEX IF NOT EXISTS board_space_watch_output ON board_space_watch_effects(gen,nativeId);
      CREATE TABLE IF NOT EXISTS board_space_watch_reminders(gen TEXT NOT NULL,actor TEXT NOT NULL,request TEXT NOT NULL,digest TEXT NOT NULL,
      marker TEXT NOT NULL UNIQUE,id TEXT,PRIMARY KEY(gen,actor,request));`);
    addColumns(store.db, 'board_space_watch_effects', { reason: 'TEXT' });
    store.db.query("UPDATE board_space_watchers SET due=0 WHERE forum=? AND state!='stopped'").run(forum);
    this.queue = new DueQueue(
      () => this.store.db.query<ManagedWatcher & { due: number }, [string]>(
        "SELECT * FROM board_space_watchers WHERE forum=? AND state!='stopped' ORDER BY due,rowid LIMIT 1"
      ).get(this.forum),
      due => this.tick(due)
    );
  }
  get(gen: string) {
    return this.store.db
      .query<ManagedWatcher, [string, string]>('SELECT * FROM board_space_watchers WHERE forum=? AND gen=?')
      .get(this.forum, gen);
  }
  current(space: string, channel: string, name: string) {
    return this.store.db
      .query<
        ManagedWatcher,
        string[]
      >('SELECT * FROM board_space_watchers WHERE space=? AND channel=? AND name=? ORDER BY rowid DESC LIMIT 1')
      .get(space, channel, name);
  }
  list(space: string, channel: string, before?: string) {
    const position =
      before &&
      this.store.db
        .query<
          { seq: number },
          string[]
        >('SELECT rowid AS seq FROM board_space_watchers WHERE space=? AND channel=? AND gen=?')
        .get(space, channel, before)?.seq;
    if (before && !position) throw new Error('Reopen the watcher list.');
    const rows = this.store.db
      .query<
        ManagedWatcher,
        [string, string, number]
      >('SELECT * FROM board_space_watchers WHERE space=? AND channel=? AND rowid<? ORDER BY rowid DESC LIMIT 11')
      .all(space, channel, position || Number.MAX_SAFE_INTEGER);
    return cursorPage(rows, 10, watcher => watcher.gen);
  }
  effects(gen: string, before?: string) {
    const position =
      before &&
      this.store.db
        .query<
          { seq: number },
          [string, string]
        >('SELECT rowid AS seq FROM board_space_watch_effects WHERE gen=? AND matchId=?')
        .get(gen, before)?.seq;
    if (before && !position) throw new Error('Reopen the watcher history.');
    type Row = Pick<WatchEffect, 'cursor' | 'source' | 'sourceActor' | 'origin' | 'parent' | 'chain' | 'effect' | 'state' | 'reason' | 'acked'>
      & { match: string; event: string; message: string | null };
    const rows = this.store.db.query<Row, [string, number]>(
      `SELECT matchId AS match,cursor,source,sourceActor,eventKind AS event,origin,parent,chain,effect,state,reason,acked,nativeId AS message
       FROM board_space_watch_effects WHERE gen=? AND rowid<? ORDER BY rowid DESC LIMIT 21`
    ).all(gen, position || Number.MAX_SAFE_INTEGER);
    const { items, next } = cursorPage(rows, 20, row => row.match);
    return {
      next,
      effects: items.map(row => ({ ...row, chain: readChain(row.chain), acked: row.acked === 1 }))
    };
  }
  private require(gen: string) {
    const saved = this.get(gen);
    if (!saved) throw new Error('The watcher was not saved.');
    return saved;
  }
  install({ space, channel, spec, member, approver, request, expected }: WatcherInstall) {
    const encoded = JSON.stringify(spec);
    const installed = this.store.db
      .transaction(() => {
        const prior = this.store.db
          .query<
            ManagedWatcher & { expected: string },
            string[]
          >('SELECT * FROM board_space_watchers WHERE space=? AND approver=? AND request=?')
          .get(space, approver, request);
        if (prior) {
          if (prior.spec !== encoded || prior.channel !== channel || prior.expected !== expected)
            {throw new Error('This confirmation was used with different input.');}
          return prior;
        }
        const current = this.current(space, channel, spec.id);
        if ((current?.gen ?? '-') !== expected || (current && current.state !== 'stopped'))
          {throw new Error('Watcher configuration changed. Stop the active version and open a fresh preview.');}
        const gen = randomUUID();
        this.store.db
          .query(
            "INSERT INTO board_space_watchers(gen,forum,space,channel,name,spec,member,approver,request,expected,state,due) VALUES(?,?,?,?,?,?,?,?,?,?,'installing',0)"
          )
          .run(gen, this.forum, space, channel, spec.id, encoded, member, approver, request, expected);
        return this.require(gen);
      })
      .immediate();
    this.queue.schedule();
    return installed;
  }
  stop(gen: string, reason: string, actor?: string) {
    this.store.db
      .query(
        "UPDATE board_space_watchers SET state='stopping',detail=?,stopper=COALESCE(?,stopper),due=0 WHERE gen=? AND state!='stopped'"
      )
      .run(reason, actor ?? null, gen);
    this.queue.schedule();
  }
  setGrant(gen: string, id: string) {
    this.store.db.query('UPDATE board_space_watchers SET grantId=? WHERE gen=?').run(id, gen);
  }
  activate(gen: string) {
    this.store.db
      .query("UPDATE board_space_watchers SET state='active',detail=NULL,due=0 WHERE gen=? AND state='installing'")
      .run(gen);
    this.queue.schedule();
  }
  stopped(gen: string) {
    this.store.db.query("UPDATE board_space_watchers SET state='stopped' WHERE gen=?").run(gen);
  }
  wake(space: string) {
    this.store.db
      .query("UPDATE board_space_watchers SET due=MIN(due,?) WHERE space=? AND state='active' AND detail IS NULL")
      .run(Date.now(), space);
    this.queue.schedule();
  }
  private async tick(w: ManagedWatcher) {
    this.store.db.query('UPDATE board_space_watchers SET due=? WHERE gen=?').run(Date.now() + watcherIdle, w.gen);
    try {
      const delay = await this.run(w);
      this.retryDelay.delete(w.gen);
      this.store.db.query('UPDATE board_space_watchers SET due=MIN(due,?) WHERE gen=?').run(Date.now() + delay, w.gen);
      this.store.db.query("UPDATE board_space_watchers SET detail=NULL WHERE gen=? AND state='active'").run(w.gen);
    } catch {
      const delay = Math.min((this.retryDelay.get(w.gen) ?? 1500) * 2, 60_000);
      this.retryDelay.set(w.gen, delay);
      this.store.db
        .query(
          "UPDATE board_space_watchers SET due=?,detail=CASE WHEN state='stopping' THEN detail ELSE 'Retrying Board or membership lookup' END WHERE gen=?"
        )
        .run(Date.now() + delay, w.gen);
    }
  }
  close() {
    return this.queue.close();
  }
  remind(w: ManagedWatcher, reminder: Reminder, api: Api) {
    return remindWatcher(this.store.db, w, reminder, api);
  }
  deliver(w: ManagedWatcher, hooks: DeliverHooks) {
    return deliverEffect(this.store.db, w, hooks);
  }
  async parent(space: string, m: MessageView, lookup: (w: ManagedWatcher, key: string) => Promise<string | null>) {
    const plus = m.by.actor.indexOf('+');
    if (plus < 0) return null;
    const base = m.by.actor.slice(0, plus);
      const gen = managedGeneration(base);
    if (!gen) return null;
    const owner = this.get(gen);
    if (!owner || owner.space !== space || watcherProfile(owner) !== m.by.actor) return 'unknown' as const;
    const row = this.store.db
      .query<WatchEffect, [string, string]>('SELECT * FROM board_space_watch_effects WHERE gen=? AND nativeId=?')
      .get(gen, m.id);
    if (row) return row;
    // Another watcher may be the first to run after a kill between native commit and local read-back.
    for (const candidate of this.store.db
      .query<
        WatchEffect,
        [string]
      >("SELECT * FROM board_space_watch_effects WHERE gen=? AND nativeId IS NULL AND state='prepared'")
      .all(gen)) {
      if ((await lookup(owner, candidate.effect)) === m.id) {
        this.store.db
          .query("UPDATE board_space_watch_effects SET nativeId=?,state='sent' WHERE effect=?")
          .run(m.id, candidate.effect);
        return candidate;
      }
    }
    return 'unknown' as const;
  }
}
