import type { Database } from 'bun:sqlite';
import type { BoardService } from './board-service.js';
import type { Factory } from './factory.js';
import { triageDigest } from './factory-triage.js';
import { PublicationDenied, PublicationThrottled, type GitHubHTTP } from './github-app.js';
import { inspectPull, type PRObservation } from './github-pr-check.js';
import type { PRCheckDelivery } from './types.js';
import { PRWorkflowRetries } from './pr-ci-retries.js';

type Row = {
  run: string;
  task: string;
  forum: string;
  member: string;
  channel: string;
  number: number;
  scope: string;
  generation: number;
  state: string;
  start: number;
  due: number;
  notBefore: number;
  seq: number;
  last: string | null;
  pending: string | null;
  detail: string;
};
type Pending = { result: PRObservation; state: string; text: string; at: number };
type Source = Awaited<ReturnType<Factory['followAccess']>>;
const controlToken = (member: string, scope: string, generation: number) =>
  triageDigest(member, scope, generation).slice(0, 40);
const hour = 3600000;
const day = 24 * hour;

function notice(s: Source, p: PRObservation, state: string, at: number) {
  const link = 'https://github.com/' + s.target.repository + '/pull/' + s.route.number;
  const title = 'PR check-in · ' + s.target.repository + '#' + s.route.number + ' · ' + p.state;
  const lines = [
    title,
    'Head ' +
      p.head.slice(0, 12) +
      (p.head !== s.route.head ? ' · differs from the independently reviewed patch' : ''),
    'Observed <t:' + Math.floor(at / 1000) + ':R> · ' + link
  ];
  if (p.state === 'open') {
    lines.push('CI · ' + p.failed.length + ' failing · ' + p.pending + ' pending · ' + p.passed + ' passed');
    for (const f of p.failed.slice(0, 2)) lines.push(f.label + ' · ' + f.link);
    lines.push(
      'Reviews on this head · ' + p.changes.length + ' requesting changes · ' + p.approvals + ' approving'
    );
    if (p.changes.length) lines.push(p.changes[0]!.link);
    if (p.earlier) lines.push(p.earlier + ' review decision(s) on an earlier or unspecified commit.');
    if (p.latestComment) lines.push(p.comments + ' discussion item(s) · ' + p.latestComment.link);
    if (state === 'expired')
      lines.push('The scheduled check-ins ended. Open the PR check-in controls to continue following it.');
  }
  return lines.join('\n');
}

export class PRFollowups {
  readonly retries: PRWorkflowRetries;
  private running = new Map<string, Promise<void>>();
  onObservation?: (run: string, task: string) => void;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  constructor(
    private db: Database,
    private board: BoardService,
    private factory: Factory,
    private io?: GitHubHTTP,
    private now = Date.now
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS board_pr_follows(
      run TEXT NOT NULL,task TEXT NOT NULL,forum TEXT NOT NULL,member TEXT NOT NULL,channel TEXT NOT NULL,number INTEGER NOT NULL,
      scope TEXT NOT NULL,generation INTEGER NOT NULL,state TEXT NOT NULL,start INTEGER NOT NULL,due INTEGER NOT NULL,
      notBefore INTEGER NOT NULL DEFAULT 0,seq INTEGER NOT NULL DEFAULT 0,last TEXT,pending TEXT,detail TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(run,task));
      CREATE INDEX IF NOT EXISTS board_pr_follow_due ON board_pr_follows(forum,state,due);`);
    this.retries = new PRWorkflowRetries(db, board, this, io, now);
    this.schedule();
  }
  private row(run: string, task: string) {
    return this.db
      .query<Row, [string, string]>('SELECT * FROM board_pr_follows WHERE run=? AND task=?')
      .get(run, task);
  }
  retryControl(member: string, channel: string, run: string, task: string, head: string) {
    const row = this.row(run,task);
    if (row?.state==='watching' && row.member===member && row.channel===channel && row.last &&
        (JSON.parse(row.last) as PRObservation).head===head) return controlToken(member,row.scope,row.generation);
  }
  async panel(member: string, channel: string, number: number) {
    const source = await this.factory.followAccess(member, channel, number);
    const row = this.row(source.route.run, source.route.task);
    const matches = row?.scope === source.scope;
    return {
      source,
      generation: row?.generation ?? 0,
      token: controlToken(member, source.scope, row?.generation ?? 0),
      state: matches ? row.state : 'off',
      owner: matches ? row.member : undefined,
      last: matches && row.last ? (JSON.parse(row.last) as PRObservation) : undefined,
      due: matches ? row.due : 0,
      detail: matches ? row.detail : ''
    };
  }
  async mayDeliver(member: string, channel: string, task: string, stamp: PRCheckDelivery) {
    try {
      const p = await this.factory.followAccess(member, channel, stamp.number);
      const row = this.row(p.route.run, task);
      return (
        p.route.task === task &&
        p.scope === stamp.scope &&
        row?.scope === stamp.scope &&
        row.generation === stamp.generation &&
        row.member === member &&
        !['revoked', 'stopped'].includes(row.state)
      );
    } catch (error) {
      if (error instanceof PublicationDenied) return false;
      throw error;
    }
  }
  async act(member: string, channel: string, number: number, action: string, token: string) {
    const p = await this.panel(member, channel, number);
    if (this.closed || !this.factory.writable() || p.token !== token)
      throw Error('PR check-in controls changed. Reopen them.');
    const { run, task } = p.source.route;
    if (action === 'start' && ['closed', 'merged'].includes(p.state)) {
      if (p.state === 'merged') return p;
      const verify = async () => {
        const latest = await this.panel(member, channel, number);
        if (this.closed || latest.token !== token || !this.factory.writable())
          throw Error('PR check-in controls changed.');
      };
      const current = await inspectPull(p.source.target, number, p.source.route.pullId!, verify, this.io);
      if (current.state !== 'open') return p;
    }
    this.db
      .transaction(() => {
        const row = this.row(run, task);
        const state = row?.scope === p.source.scope ? row.state : 'off';
        if ((row?.generation ?? 0) !== p.generation || state !== p.state)
          throw Error('PR check-in controls changed.');
        if (action === 'start' && p.state !== 'watching') {
          if (row) this.retries.retire(task, row.generation);
          this.db
            .query(
              `INSERT INTO board_pr_follows(run,task,forum,member,channel,number,scope,generation,state,start,due)
        VALUES(?,?,?,?,?,?,?,?,'watching',?,0) ON CONFLICT(run,task) DO UPDATE SET member=excluded.member,channel=excluded.channel,
        number=excluded.number,scope=excluded.scope,generation=excluded.generation,state='watching',start=excluded.start,
        due=max(excluded.due,board_pr_follows.notBefore),seq=0,last=NULL,pending=NULL,detail=''`
            )
            .run(
              run,
              task,
              this.board.tasks.forum,
              member,
              channel,
              number,
              p.source.scope,
              p.generation + 1,
              this.now()
            );
        } else if (action === 'stop' && p.state === 'watching') {
          this.retries.retire(task, p.generation);
          this.db
            .query(
              "UPDATE board_pr_follows SET state='stopped',generation=generation+1,pending=NULL,detail='',due=0 WHERE run=? AND task=? AND generation=?"
            )
            .run(run, task, p.generation);
        } else if (action === 'check' && p.state === 'watching') {
          this.db
            .query('UPDATE board_pr_follows SET due=notBefore WHERE run=? AND task=? AND generation=?')
            .run(run, task, p.generation);
        } else throw Error('PR check-in controls changed. Reopen them.');
      })
      .immediate();
    const saved = this.row(run, task)!;
    if (saved.state === 'watching' && saved.due <= this.now()) await this.tick(saved);
    this.schedule();
    return this.panel(member, channel, number);
  }
  private tick(row: Row) {
    const key = row.run + '/' + row.task;
    const prior = this.running.get(key);
    if (prior) return prior;
    const work = this.observe(row)
      .catch((error) => {
        if (this.closed) return;
        const denied = error instanceof PublicationDenied;
        const retry = error instanceof PublicationThrottled ? error.retryAt : this.now() + 60000;
        const updated = this.db
          .query(
            `UPDATE board_pr_follows SET state=?,due=?,notBefore=?,detail=?,pending=CASE WHEN ? THEN NULL ELSE pending END
        WHERE run=? AND task=? AND generation=? AND seq=? AND state='watching'`
          )
          .run(
            denied ? 'revoked' : 'watching',
            denied ? 0 : retry,
            error instanceof PublicationThrottled ? retry : 0,
            error instanceof Error ? error.message : 'PR check-in needs another attempt.',
            Number(denied),
            row.run,
            row.task,
            row.generation,
            row.seq
          );
        if (denied && updated.changes) this.retries.retire(row.task, row.generation);
      })
      .finally(() => {
        this.running.delete(key);
        this.schedule();
      });
    this.running.set(key, work);
    return work;
  }
  private async observe(row: Row) {
    const local = () => {
      const current = this.row(row.run, row.task);
      if (
        this.closed ||
        !this.factory.writable() ||
        current?.state !== 'watching' ||
        current.generation !== row.generation
      )
        throw Error('The PR check-in stopped or its task writer is parked.');
    };
    const authorize = async () => {
      local();
      const source = await this.factory.followAccess(row.member, row.channel, row.number);
      local();
      if (source.scope !== row.scope)
        throw new PublicationDenied('The PR check-in origin or publication target changed.');
      return source;
    };
    const source = await authorize();
    let event: Pending;
    if (row.pending) event = JSON.parse(row.pending);
    else {
      const result = await inspectPull(
        source.target,
        row.number,
        source.route.pullId!,
        async () => local(),
        this.io
      );
      await authorize();
      const at = this.now();
      const previous: PRObservation | undefined = row.last ? JSON.parse(row.last) : undefined;
      const state = result.state !== 'open' ? result.state : at - row.start >= 8 * day ? 'expired' : 'watching';
      const changed = previous
        ? previous.fingerprint !== result.fingerprint
        : !!(
            result.failed.length ||
            result.changes.length ||
            result.comments ||
            result.head !== source.route.head
          );
      const text = state !== 'watching' || changed ? notice(source, result, state, at) : '';
      event = { result, state, text, at };
      const saved = this.db
        .query(
          `UPDATE board_pr_follows SET pending=? WHERE run=? AND task=? AND generation=? AND state='watching' AND seq=? AND pending IS NULL`
        )
        .run(JSON.stringify(event), row.run, row.task, row.generation, row.seq);
      if (!saved.changes) return;
    }
    if (event.text) {
      await this.board.postLocal(
        'discord:' + row.member,
        'pr-check-' + triageDigest(row.run, row.task, row.generation, row.seq).slice(0, 40),
        row.task,
        event.text,
        {
          audit: {
            member: row.member,
            recordAfter: source.route.boundary,
            checkIn: { scope: row.scope, generation: row.generation, number: row.number }
          },
          withAccess: async (work) => {
            await authorize();
            return work();
          }
        }
      );
    }
    local();
    const age = event.at - row.start;
    const interval = age < hour ? hour / 6 : age < day ? 4 * hour : day;
    this.db
      .query(
        `UPDATE board_pr_follows SET state=?,last=?,seq=seq+1,pending=NULL,due=?,notBefore=0,detail=''
      WHERE run=? AND task=? AND generation=? AND seq=? AND state='watching' AND pending=?`
      )
      .run(
        event.state,
        JSON.stringify(event.result),
        event.state === 'watching' ? event.at + interval : 0,
        row.run,
        row.task,
        row.generation,
        row.seq,
        JSON.stringify(event)
      );
    this.onObservation?.(row.run, row.task);
    if (event.state === 'watching') await this.retries.observe(row.task, row.generation);
    else this.retries.retire(row.task, row.generation);
  }
  private schedule() {
    clearTimeout(this.timer);
    if (this.closed) return;
    const next = this.db
      .query<Row, [string]>(
        "SELECT * FROM board_pr_follows WHERE forum=? AND state='watching' ORDER BY due,run,task"
      )
      .all(this.board.tasks.forum)
      .find((r) => !this.running.has(r.run + '/' + r.task));
    if (!next) return;
    this.timer = setTimeout(
      () => {
        if (next.due <= this.now()) void this.tick(next);
        this.schedule();
      },
      Math.min(2_147_483_647, Math.max(0, next.due - this.now()))
    );
  }
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    await this.retries.close();
    await Promise.allSettled(this.running.values());
  }
}
