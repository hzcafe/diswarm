import { analyticsCommandWindow, checkAnalyticsWindow } from './board-analytics-window.js';
import type { BoardService } from './board-service.js';
import { recentPollMs, type Listener } from './board-presence.js';
import type { Store } from './store.js';

const minute = 60_000;
const day = 24 * 60 * minute;
type ListenerRow = Omit<Listener, 'scope'> & { scope: string };
const overlaps = 'forum=? AND since<? AND (until IS NULL OR until>?)';
const listenerKey = (row: ListenerRow) => JSON.stringify([row.agent, row.owner, row.scope]);
type Bucket = {
  at: number;
  count: number | null;
  min: number | null;
  max: number | null;
  samples: number;
  expectedSamples: number;
};

export class BoardListenerHistory {
  private timer?: ReturnType<typeof setInterval>;
  private lastCleanupDay?: number;
  constructor(
    private readonly store: Store,
    private readonly board: BoardService,
    private readonly operators: readonly string[]
  ) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_listener_minutes(
      forum TEXT NOT NULL,minute INTEGER NOT NULL,observed INTEGER NOT NULL,PRIMARY KEY(forum,minute));
      CREATE TABLE IF NOT EXISTS board_listener_runs(forum TEXT NOT NULL,agent TEXT NOT NULL,owner TEXT NOT NULL,
      scope TEXT NOT NULL,since INTEGER NOT NULL,until INTEGER,PRIMARY KEY(forum,agent,since));
      CREATE UNIQUE INDEX IF NOT EXISTS board_listener_active ON board_listener_runs(forum,agent) WHERE until IS NULL;
      CREATE INDEX IF NOT EXISTS board_listener_end ON board_listener_runs(forum,until,since);
      CREATE INDEX IF NOT EXISTS board_presence_poll_time ON board_agent_presence(forum,json_extract(observation,'$.poll.polledAt'))`);
  }
  start() {
    if (!this.operators.length || this.timer) return;
    const tick = () => {
      try {
        this.sample();
      } catch (error) {
        console.error('Unable to sample Board listeners:', error);
      }
    };
    tick();
    this.timer = setInterval(tick, minute).unref();
  }
  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  // Capture only observed minutes. Downtime stays a gap in the record.
  sample() {
    if (!this.operators.length) return;
    const now = Date.now();
    this.board.presence.flush();
    const cleanupDay = Math.floor(now / day);
    const sampled = this.store.db
      .transaction(() => this.record(now, this.lastCleanupDay !== cleanupDay))
      .immediate();
    if (sampled) this.lastCleanupDay = cleanupDay;
  }

  private polling(now: number) {
    return this.store.db
      .query<{ agent: string; owner: string; scope: string }, [string, number, number]>(
        `
        SELECT p.agent,a.owner,json_extract(p.observation,'$.poll.scope') AS scope
        FROM board_agent_presence p JOIN board_agents a ON a.forum=p.forum AND a.agent=p.agent
        WHERE p.forum=? AND json_extract(p.observation,'$.poll.polledAt') BETWEEN ? AND ? ORDER BY p.agent
      `
      )
      .all(this.board.tasks.forum, now - recentPollMs, now);
  }

  private record(now: number, cleanup: boolean) {
    const db = this.store.db;
    const forum = this.board.tasks.forum;
    const at = Math.floor(now / minute) * minute;
    const last = db
      .query<{ at: number | null }, [string]>('SELECT max(minute) AS at FROM board_listener_minutes WHERE forum=?')
      .get(forum)?.at;
    if (last != null && at <= last) return false;
    // At a restart after downtime, the previous run ends with the last minute actually observed.
    this.updateRuns(now, at, last == null ? at : last + minute);
    db.query('INSERT INTO board_listener_minutes VALUES(?,?,?)').run(forum, at, now);
    if (cleanup) {
      db.query('DELETE FROM board_listener_minutes WHERE forum=? AND minute<?').run(forum, at - 365 * day);
      db.query('DELETE FROM board_listener_runs WHERE forum=? AND until<=?').run(forum, at - 365 * day);
    }
    return true;
  }

  private updateRuns(now: number, at: number, endPrevious: number) {
    const db = this.store.db;
    const forum = this.board.tasks.forum;
    const active = new Map(
      db
        .query<ListenerRow, [string]>(
          'SELECT agent,owner,scope FROM board_listener_runs WHERE forum=? AND until IS NULL'
        )
        .all(forum)
        .map((row) => [row.agent, row])
    );
    const close = db.query('UPDATE board_listener_runs SET until=? WHERE forum=? AND agent=? AND until IS NULL');
    const open = db.query('INSERT INTO board_listener_runs(forum,agent,owner,scope,since) VALUES(?,?,?,?,?)');
    for (const row of this.polling(now)) {
      const scope = storedScope(row.scope);
      const previous = active.get(row.agent);
      active.delete(row.agent);
      if (previous?.owner === row.owner && previous.scope === scope) continue;
      if (previous) close.run(endPrevious, forum, row.agent);
      open.run(forum, row.agent, row.owner, scope, at);
    }
    for (const agent of active.keys()) close.run(endPrevious, forum, agent);
  }

  command(args: string[]) {
    const {member,from,to}=analyticsCommandWindow(args,1);
    return this.report(member,from,to);
  }

  private async visibleKeys(member: string, window: { first: number; end: number }) {
    const { first, end } = window;
    const listeners = end > first ? this.store.db.query<ListenerRow, [string, number, number]>(
      'SELECT DISTINCT agent,owner,scope FROM board_listener_runs WHERE ' + overlaps
    ).all(this.board.tasks.forum, end, first) : [];
    const scopes = listeners.map<Listener & { key: string }>(row => ({
      agent: row.agent, owner: row.owner, key: listenerKey(row), scope: JSON.parse(row.scope)
    }));
    return new Set((await this.board.presence.visibleScopes(member, scopes)).map(scope => scope.key));
  }

  // Apply two deltas per visible interval. Continuous listeners cost one interval even when peers join or leave.
  private deltas(visible: Set<string>, { first, end }: { first: number; end: number }) {
    const size = Math.ceil((end - first) / minute);
    const deltas = new Int32Array(size + 1);
    if (!visible.size) return deltas;
    for (const run of this.store.db
      .query<
        ListenerRow & { since: number; until: number | null },
        [string, number, number]
      >('SELECT agent,owner,scope,since,until FROM board_listener_runs WHERE ' + overlaps)
      .iterate(this.board.tasks.forum, end, first)) {
      if (!visible.has(listenerKey(run))) continue;
      bump(deltas, Math.max(0, (run.since - first) / minute), 1);
      bump(deltas, run.until === null ? size : Math.min(size, (run.until - first) / minute), -1);
    }
    return deltas;
  }

  private fill(series: Bucket[], deltas: Int32Array, window: Record<'from' | 'to' | 'first' | 'end' | 'start' | 'width', number>) {
    const { from, to, first, end, start, width } = window;
    let index = 0;
    let count = 0;
    const minutes = this.store.db.query<{ minute: number }, [string, number, number, number, number]>(`
      SELECT minute FROM board_listener_minutes WHERE forum=? AND minute>=? AND minute<? AND observed>=? AND observed<? ORDER BY minute`);
    for (const sample of minutes.iterate(this.board.tasks.forum, first, end, from, to)) {
      const position = (sample.minute - first) / minute;
      while (index <= position) count += deltas[index++] ?? 0;
      const bucket = series[Math.floor((sample.minute - start) / width)];
      if (bucket) addSample(bucket, count);
    }
    for (const bucket of series) if (bucket.count !== null) bucket.count /= bucket.samples;
  }

  async report(member: string, from: number, to: number) {
    const db = this.store.db;
    const forum = this.board.tasks.forum;
    if (!this.operators.includes(member) || !(await this.board.postAccess(member, forum, 'read')))
      {throw new Error('Listener history is available to a configured operator with Board access.');}
    checkAnalyticsWindow(from,to);
    this.board.checkOpen();
    const width = Math.max(1, Math.ceil((to - from) / 1500 / minute)) * minute;
    const first = Math.floor(from / minute) * minute;
    const last = db
      .query<
        { at: number | null },
        [string, number, number]
      >('SELECT max(minute) AS at FROM board_listener_minutes WHERE forum=? AND minute>=? AND minute<?')
      .get(forum, first, to)?.at;
    const end = last == null ? first : Math.min(to, last + minute);
    const deltas = this.deltas(await this.visibleKeys(member, { first, end }), { first, end });
    const start = Math.floor(from / width) * width;
    const series = emptySeries({ from, to, start, width });
    this.fill(series, deltas, { from, to, first, end, start, width });
    return { from, to, sampleMs: minute, bucketMs: width, series };
  }
}

function storedScope(raw: string) {
  const value: Listener['scope'] = JSON.parse(raw);
  return JSON.stringify(
    value.kind === 'chat'
      ? { kind: 'chat', generation: value.generation }
      : { kind: 'activity', task: value.task, audience: value.audience }
  );
}

function bump(deltas: Int32Array, index: number, by: number) {
  deltas[index] = (deltas[index] ?? 0) + by;
}

function emptySeries({ from, to, start, width }: { from: number; to: number; start: number; width: number }) {
  const series: Bucket[] = [];
  for (let at = start; at < to; at += width) {
    const expectedSamples = Math.ceil(Math.min(to, at + width) / minute) - Math.floor(Math.max(from, at) / minute);
    series.push({ at, count: null, min: null, max: null, samples: 0, expectedSamples });
  }
  return series;
}

function addSample(bucket: Bucket, count: number) {
  bucket.samples++;
  bucket.count = (bucket.count ?? 0) + count;
  bucket.min = Math.min(bucket.min ?? count, count);
  bucket.max = Math.max(bucket.max ?? count, count);
}
