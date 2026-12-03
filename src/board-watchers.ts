import { createHash, randomUUID } from 'node:crypto';
import type { MatchView, MessageView } from '@vercel/board';
import { boardPrincipal } from './board-authority.js';
import { labelEdits } from './board-labels.js';
import type { Store } from './store.js';

export type WatchSpec = {
  id: string;
  event: 'message.posted' | 'message.edited' | 'labels.changed';
  label: string;
  reply: string;
};
export function watchSpec(input: unknown): WatchSpec {
  const v = input as Partial<WatchSpec> | null;
  if (
    !v ||
    typeof v !== 'object' ||
    Object.keys(v).some((k) => !['id', 'event', 'label', 'reply'].includes(k)) ||
    typeof v.id !== 'string' ||
    Object.hasOwn(Object.prototype, v.id) ||
    !/^[a-z][a-z0-9-]{0,31}$/.test(v.id)
  )
    throw Error('Use a watcher ID of up to 32 lowercase letters, numbers and hyphens.');
  if (!v.event || !['message.posted', 'message.edited', 'labels.changed'].includes(v.event))
    throw Error('Choose message.posted, message.edited or labels.changed.');
  const label = v.label ?? '';
  // A single literal tail argument, with the same meaning in the native event query and registration.
  if (typeof label !== 'string' || (label && !/^[a-z0-9][a-z0-9_.-]{0,63}=[a-zA-Z0-9_.-]{1,100}$/.test(label)))
    throw Error('Use one label such as stage=ready, or leave it empty.');
  if (label) {
    labelEdits([label]);
    if (label.startsWith('discordex.wake=')) throw Error('The reminder receipt label is reserved.');
  }
  if (typeof v.reply !== 'string' || !v.reply.trim() || v.reply.length > 2000)
    throw Error('Supply a Board-only reply of 1–2000 characters.');
  return { id: v.id, event: v.event, label, reply: v.reply };
}
export type ManagedWatcher = {
  gen: string;
  space: string;
  channel: string;
  name: string;
  member: string;
  approver: string;
  stopper: string | null;
  state: 'installing' | 'active' | 'stopping' | 'stopped';
  grantId: string | null;
  spec: string;
  detail: string | null;
};
export type WatchEffect = {
  gen: string;
  matchId: string;
  lease: string;
  source: string;
  cursor: string;
  root: string;
  origin: string;
  sourceActor: string;
  eventKind: string;
  parent: string | null;
  chain: string;
  effect: string;
  nativeId: string | null;
  state: string;
  acked: number;
  reason: string | null;
};
export const watcherIdentity = (gen: string) => 'watcher:' + gen;
export const watcherProfile = (w: ManagedWatcher) => boardPrincipal(watcherIdentity(w.gen)) + '+' + w.name;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
type Api = <T>(path: string, body?: unknown, profile?: string) => Promise<T>;
export class WatchRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    operation: string,
    readonly reason?: string
  ) {
    super('Board watcher ' + operation + ' failed (' + status + ' ' + code + ').');
  }
}
const idle = 300_000;
const maxDepth = 4;
export class BoardWatchers {
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: Promise<void>;
  private retryDelay = new Map<string, number>();
  private closed = false;
  constructor(
    private store: Store,
    private forum: string,
    private run: (w: ManagedWatcher) => Promise<number>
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
    if (!store.db.query("SELECT 1 FROM pragma_table_info('board_space_watch_effects') WHERE name='reason'").get())
      store.db.exec('ALTER TABLE board_space_watch_effects ADD COLUMN reason TEXT');
    store.db.query("UPDATE board_space_watchers SET due=0 WHERE forum=? AND state!='stopped'").run(forum);
    this.arm();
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
    if (before && !position) throw Error('Reopen the watcher list.');
    const rows = this.store.db
      .query<
        ManagedWatcher,
        [string, string, number]
      >('SELECT * FROM board_space_watchers WHERE space=? AND channel=? AND rowid<? ORDER BY rowid DESC LIMIT 11')
      .all(space, channel, position || Number.MAX_SAFE_INTEGER);
    return { items: rows.slice(0, 10), next: rows.length > 10 ? rows[9]!.gen : null };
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
    if (before && !position) throw Error('Reopen the watcher history.');
    const rows = this.store.db
      .query<
        WatchEffect,
        [string, number]
      >('SELECT * FROM board_space_watch_effects WHERE gen=? AND rowid<? ORDER BY rowid DESC LIMIT 21')
      .all(gen, position || Number.MAX_SAFE_INTEGER);
    return { items: rows.slice(0, 20), next: rows.length > 20 ? rows[19]!.matchId : null };
  }
  install(
    space: string,
    channel: string,
    spec: WatchSpec,
    member: string,
    approver: string,
    request: string,
    expected: string
  ) {
    const encoded = JSON.stringify(spec);
    const watcher = this.store.db
      .transaction(() => {
        const prior = this.store.db
          .query<
            ManagedWatcher & { expected: string },
            string[]
          >('SELECT * FROM board_space_watchers WHERE space=? AND approver=? AND request=?')
          .get(space, approver, request);
        if (prior) {
          if (prior.spec !== encoded || prior.channel !== channel || prior.expected !== expected)
            throw Error('This confirmation was used with different input.');
          return prior;
        }
        const current = this.current(space, channel, spec.id);
        if ((current?.gen ?? '-') !== expected || (current && current.state !== 'stopped'))
          throw Error('Watcher configuration changed. Stop the active version and open a fresh preview.');
        const gen = randomUUID();
        this.store.db
          .query(
            "INSERT INTO board_space_watchers(gen,forum,space,channel,name,spec,member,approver,request,expected,state,due) VALUES(?,?,?,?,?,?,?,?,?,?,'installing',0)"
          )
          .run(gen, this.forum, space, channel, spec.id, encoded, member, approver, request, expected);
        return this.get(gen)!;
      })
      .immediate();
    this.arm();
    return watcher;
  }
  stop(gen: string, reason: string, actor?: string) {
    this.store.db
      .query(
        "UPDATE board_space_watchers SET state='stopping',detail=?,stopper=COALESCE(?,stopper),due=0 WHERE gen=? AND state!='stopped'"
      )
      .run(reason, actor ?? null, gen);
    this.arm();
  }
  setGrant(gen: string, id: string) {
    this.store.db.query('UPDATE board_space_watchers SET grantId=? WHERE gen=?').run(id, gen);
  }
  activate(gen: string) {
    this.store.db
      .query("UPDATE board_space_watchers SET state='active',detail=NULL,due=0 WHERE gen=? AND state='installing'")
      .run(gen);
    this.arm();
  }
  stopped(gen: string) {
    this.store.db.query("UPDATE board_space_watchers SET state='stopped' WHERE gen=?").run(gen);
  }
  wake(space: string) {
    this.store.db
      .query("UPDATE board_space_watchers SET due=MIN(due,?) WHERE space=? AND state='active' AND detail IS NULL")
      .run(Date.now(), space);
    this.arm();
  }
  private arm() {
    if (this.closed || this.pending) return;
    clearTimeout(this.timer);
    const due = this.store.db
      .query<
        { due: number },
        [string]
      >("SELECT due FROM board_space_watchers WHERE forum=? AND state!='stopped' ORDER BY due LIMIT 1")
      .get(this.forum);
    if (!due) return;
    this.timer = setTimeout(
      () => {
        this.pending = this.tick().finally(() => {
          this.pending = undefined;
          this.arm();
        });
      },
      Math.max(0, due.due - Date.now())
    );
    this.timer.unref?.();
  }
  private async tick() {
    const w = this.store.db
      .query<
        ManagedWatcher,
        [string, number]
      >("SELECT * FROM board_space_watchers WHERE forum=? AND state!='stopped' AND due<=? ORDER BY due,rowid LIMIT 1")
      .get(this.forum, Date.now());
    if (!w) return;
    this.store.db.query('UPDATE board_space_watchers SET due=? WHERE gen=?').run(Date.now() + idle, w.gen);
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
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    await this.pending;
  }
  async remind(w: ManagedWatcher, actor: string, request: string, text: string, when: string, api: Api) {
    if (!text.trim() || text.length > 2000 || !/^\d+(?:\.\d+)?[smhd]$/.test(when))
      throw Error('Supply a message and a relative delay such as 30m.');
    const signature = digest(JSON.stringify([when, text]));
    const db = this.store.db;
    db.query(
      'INSERT OR IGNORE INTO board_space_watch_reminders(gen,actor,request,digest,marker) VALUES(?,?,?,?,?)'
    ).run(w.gen, actor, request, signature, randomUUID());
    const saved = db
      .query<
        { marker: string; id: string | null; digest: string },
        string[]
      >('SELECT marker,id,digest FROM board_space_watch_reminders WHERE gen=? AND actor=? AND request=?')
      .get(w.gen, actor, request)!;
    if (saved.digest !== signature) throw Error('This reminder confirmation was used with different input.');
    if (saved.id) return { id: saved.id };
    const schedules = await api<{ schedules: { id: string; labels: Record<string, string>; by: { actor: string } }[] }>(
      '/schedules?all=1&channel=' + encodeURIComponent(w.channel)
    );
    let id = schedules.schedules.find(
      (s) => s.by.actor === watcherProfile(w) && s.labels?.['discordex.wake'] === saved.marker
    )?.id;
    if (!id) {
      const spec: WatchSpec = JSON.parse(w.spec);
      const labels: Record<string, string> = {};
      if (spec.label) {
        const [k, v] = spec.label.split('=');
        labels[k!] = v!;
      }
      labels['discordex.wake'] = saved.marker;
      const result = await api<{ schedule: { id: string } }>(
        '/schedules',
        { channel: w.channel, text, in: when, labels, noSync: true },
        w.name
      );
      id = result.schedule.id;
    }
    db.query('UPDATE board_space_watch_reminders SET id=? WHERE marker=?').run(id, saved.marker);
    return { id };
  }
  // Recover effects before leasing more work. Their client IDs and destinations were reserved before sending.
  async deliver(
    w: ManagedWatcher,
    api: Api,
    changed: () => void,
    resolveParent: (m: MessageView) => Promise<WatchEffect | null | 'unknown'>,
    sourceAvailable: (id: string) => Promise<boolean>
  ) {
    const db = this.store.db;
    const pending = db
      .query<
        WatchEffect,
        [string]
      >('SELECT * FROM board_space_watch_effects WHERE gen=? AND acked=0 ORDER BY rowid LIMIT 1')
      .get(w.gen);
    let job = pending;
    if (!job) {
      const { matches } = await api<{ matches: MatchView[] }>('/watchers/matches?limit=1');
      if (!matches.length) return idle;
      const match = matches[0]!,
        m = match.event.message;
      const spec: WatchSpec = JSON.parse(w.spec);
      let state = 'prepared',
        parent: WatchEffect | null = null;
      if (!m || m.deleted || m.channel !== w.channel || match.event.type !== spec.event || match.watcher !== w.name)
        state = 'filtered';
      else if (match.event.type === 'message.posted' && !m.schedule) {
        const found = await resolveParent(m);
        if (found === 'unknown') state = 'unknown-origin';
        else parent = found;
        if (parent && (JSON.parse(parent.chain) as string[]).includes(w.name)) state = 'cycle';
        else if (parent && (JSON.parse(parent.chain) as string[]).length >= maxDepth) state = 'depth';
      }
      const origin = parent?.origin ?? w.space + '/' + match.event.cursor;
      const chain: string[] = parent ? JSON.parse(parent.chain) : [];
      const key = 'dx-effect-' + digest(JSON.stringify([w.gen, match.id]));
      db.transaction(() => {
        if (state === 'prepared') {
          const used = db
            .query<
              { n: number },
              [string]
            >("SELECT count(*) AS n FROM board_space_watch_effects WHERE origin=? AND state IN ('prepared','sent','unavailable','declined','failed')")
            .get(origin)!.n;
          if (used >= 8) state = 'budget';
        }
        db.query(
          `INSERT INTO board_space_watch_effects(gen,matchId,lease,source,cursor,root,origin,sourceActor,eventKind,parent,chain,effect,state) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(gen,matchId) DO UPDATE SET lease=excluded.lease,acked=0`
        ).run(
          w.gen,
          match.id,
          match.lease,
          m?.id ?? '',
          match.event.cursor,
          m?.re ?? m?.id ?? '',
          origin,
          match.event.actor?.id ?? m?.by.actor ?? '',
          match.event.type,
          parent?.effect ?? null,
          JSON.stringify([...chain, w.name]),
          key,
          state
        );
      }).immediate();
      job = db
        .query<WatchEffect, [string, string]>('SELECT * FROM board_space_watch_effects WHERE gen=? AND matchId=?')
        .get(w.gen, match.id)!;
    }
    if (job.state === 'prepared') {
      try {
        const spec: WatchSpec = JSON.parse(w.spec);
        let message: MessageView | undefined;
        // A native write can have landed just before a kill or before its source disappeared.
        try {
          message = (await api<{ message: MessageView }>('/posts/' + job.effect, undefined, w.name)).message;
        } catch (e) {
          if (!(e instanceof WatchRequestError) || e.status !== 404) throw e;
        }
        if (!message) {
          if (!(await sourceAvailable(job.source))) throw new WatchRequestError(404, 'source_unavailable', 'source');
          message = (
            await api<{ message: MessageView }>(
              '/messages',
              { re: job.source, id: job.effect, text: spec.reply, noSync: true },
              w.name
            )
          ).message;
        }
        if (
          message.channel !== w.channel ||
          message.by.actor !== watcherProfile(w) ||
          message.re !== job.root ||
          !message.noSync
        )
          throw Error('Unexpected watcher receipt.');
        db.query("UPDATE board_space_watch_effects SET nativeId=?,state='sent' WHERE effect=?").run(
          message.id,
          job.effect
        );
        changed();
      } catch (e) {
        if (!(e instanceof WatchRequestError) || ![400, 403, 404, 409, 422].includes(e.status)) throw e;
        db.query('UPDATE board_space_watch_effects SET state=?,reason=? WHERE effect=?').run(
          e.code === 'dropped' ? 'declined' : [403, 404].includes(e.status) ? 'unavailable' : 'failed',
          e.reason || e.code,
          job.effect
        );
      }
    }
    let acked = 1;
    try {
      await api('/watchers/matches/' + encodeURIComponent(job.matchId) + '/ack', { lease: job.lease });
    } catch (e) {
      if (!(e instanceof WatchRequestError) || !['stale_lease', 'no_match'].includes(e.code)) throw e;
      if (e.code === 'stale_lease') acked = -1; // Await the native queue's new lease, retaining the committed output.
    }
    db.query('UPDATE board_space_watch_effects SET acked=? WHERE effect=?').run(acked, job.effect);
    return 0;
  }
  async parent(space: string, m: MessageView, lookup: (w: ManagedWatcher, key: string) => Promise<string | null>) {
    // A user-supplied label or a lookalike display name cannot establish a causal parent.
    const plus = m.by.actor.indexOf('+');
    if (plus < 0) return null;
    const base = m.by.actor.slice(0, plus),
      gen = managedGeneration(base);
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
export function managedGeneration(base: string) {
  const prefix = 'vercel:user:discordex-';
  if (!base.startsWith(prefix)) return;
  const value = Buffer.from(base.slice(prefix.length), 'base64url').toString();
  if (!/^watcher:[0-9a-f-]{36}$/.test(value) || base !== boardPrincipal(value)) return;
  return value.slice(8);
}
