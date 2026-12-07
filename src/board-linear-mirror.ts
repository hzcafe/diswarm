import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Store } from './store.js';
import { boundedBody } from './board-dm-upload.js';
import { linearEvent, type LinearEvent, readMirrorEvent } from './board-linear-events.js';
import type { LinearRequest, LinearSource } from './board-linear.js';

export type MirrorBinding = { space: string; grant: string; agent: string; version: number };
type Active = MirrorBinding & { enabled: number; scope: string; enabledAt: number };
type Job = {
  id: number;
  source: string;
  scope: string;
  space: string;
  grant: string;
  agent: string;
  version: number;
  audience: string;
  event: string;
  attempts: number;
};
const sourceId = (s: LinearSource) => JSON.stringify([s.board, s.installation]);
const fingerprint = (s: LinearSource) => JSON.stringify([s.organizationId, s.teamId, s.channel, s.webhookSecretEnv]);
const endpoint = (s: LinearSource) => '/webhooks/linear/' + encodeURIComponent(s.board) + '/' + s.installation;
type Hooks = {
  authorize: (source: LinearSource, binding: MirrorBinding) => Promise<string>;
  known: (source: LinearSource, job: Job, issue: string, comment: string) => boolean;
  apply: (
    source: LinearSource,
    job: Job,
    event: LinearEvent,
    view: NonNullable<Awaited<ReturnType<typeof readMirrorEvent>>>
  ) => Promise<void>;
};
export class LinearMirrors {
  private server?: ReturnType<typeof Bun.serve>;
  private listenerRetry?: ReturnType<typeof setTimeout>;
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private stopped = false;
  private readonly shutdown = new AbortController();
  constructor(
    private store: Store,
    private forum: string,
    private sources: readonly LinearSource[],
    private hooks: Hooks,
    private http?: LinearRequest
  ) {
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS board_linear_mirrors(forum TEXT,source TEXT,scope TEXT NOT NULL,space TEXT NOT NULL,grantId TEXT NOT NULL,agent TEXT NOT NULL,version INTEGER NOT NULL,enabled INTEGER NOT NULL,enabledAt INTEGER NOT NULL,PRIMARY KEY(forum,source));
    CREATE TABLE IF NOT EXISTS board_linear_deliveries(id INTEGER PRIMARY KEY,forum TEXT NOT NULL,source TEXT NOT NULL,scope TEXT NOT NULL,space TEXT NOT NULL,grantId TEXT NOT NULL,agent TEXT NOT NULL,version INTEGER NOT NULL,audience TEXT NOT NULL,delivery TEXT NOT NULL,event TEXT NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,due INTEGER NOT NULL DEFAULT 0,UNIQUE(forum,source,version,delivery));
    CREATE INDEX IF NOT EXISTS board_linear_delivery_id ON board_linear_deliveries(forum,source,delivery);
    CREATE INDEX IF NOT EXISTS board_linear_due ON board_linear_deliveries(forum,state,due);`);
    if (!store.db.query("SELECT 1 FROM pragma_table_info('board_linear_mirrors') WHERE name='enabledAt'").get())
      store.db.exec('ALTER TABLE board_linear_mirrors ADD COLUMN enabledAt INTEGER NOT NULL DEFAULT 0');
  }
  listen(port: number) {
    if (!this.sources.some((s) => s.webhookSecretEnv)) return;
    const bind = () => {
      if (this.stopped) return;
      try {
        this.server = Bun.serve({
          hostname: '127.0.0.1',
          port,
          maxRequestBodySize: 1024 * 1024,
          fetch: (r) => this.receive(r)
        });
      } catch {
        if (!this.listenerRetry)
          console.error('Linear webhook listener unavailable on loopback port ' + port + '. Retrying.');
        this.listenerRetry = setTimeout(bind, 3000);
        this.listenerRetry.unref();
      }
    };
    bind();
    this.wake();
  }
  get port() {
    return this.server?.port;
  }
  private active(s: LinearSource) {
    return this.store.db
      .query<
        Active,
        [string, string]
      >('SELECT scope,space,grantId AS "grant",agent,version,enabled,enabledAt FROM board_linear_mirrors WHERE forum=? AND source=?')
      .get(this.forum, sourceId(s));
  }
  status(s: LinearSource, space: string, grant: string | null) {
    if (!s.webhookSecretEnv) return;
    const v = this.active(s);
    const counts =
      v?.space === space && v.grant === grant
        ? this.store.db
            .query<
              { state: string; n: number },
              [string, string, number]
            >('SELECT state,COUNT(*) AS n FROM board_linear_deliveries WHERE forum=? AND source=? AND version=? GROUP BY state')
            .all(this.forum, sourceId(s), v.version)
        : [];
    return {
      enabled: !!(v?.enabled && v.scope === fingerprint(s) && v.space === space && v.grant === grant),
      version: v?.version ?? 0,
      endpoint: endpoint(s),
      online: !!this.server,
      organizationId: s.organizationId,
      teamId: s.teamId,
      counts: Object.fromEntries(counts.map((r) => [r.state, r.n]))
    };
  }
  change(s: LinearSource, space: string, grant: string, agent: string, expected: number, enable: boolean) {
    const state = this.status(s, space, grant);
    if (!state || state.version !== expected) throw Error('Reopen the Linear mirror settings.');
    if (state.enabled === enable) return state;
    if (enable && (!process.env[s.webhookSecretEnv!]?.trim() || !process.env[s.tokenEnv]?.trim()))
      throw Error('Set the host Linear token and webhook signing secret before starting the mirror.');
    this.store.db
      .transaction(() => {
        this.store.db
          .query(
            "UPDATE board_linear_deliveries SET state='withdrawn' WHERE forum=? AND source=? AND state IN ('pending','failed')"
          )
          .run(this.forum, sourceId(s));
        this.store.db
          .query('INSERT OR REPLACE INTO board_linear_mirrors VALUES(?,?,?,?,?,?,?,?,?)')
          .run(this.forum, sourceId(s), fingerprint(s), space, grant, agent, expected + 1, Number(enable), Date.now());
      })
      .immediate();
    return this.status(s, space, grant)!;
  }
  withdraw(space: string, grant: string) {
    this.store.db
      .transaction(() => {
        this.store.db
          .query(
            "UPDATE board_linear_deliveries SET state='withdrawn' WHERE forum=? AND space=? AND grantId=? AND state IN ('pending','failed')"
          )
          .run(this.forum, space, grant);
        this.store.db
          .query(
            'UPDATE board_linear_mirrors SET enabled=0,version=version+1 WHERE forum=? AND space=? AND grantId=? AND enabled=1'
          )
          .run(this.forum, space, grant);
      })
      .immediate();
  }
  retry(s: LinearSource, space: string, grant: string, version: number) {
    const view = this.status(s, space, grant);
    if (!view?.enabled || view.version !== version) throw Error('Reopen the Linear mirror settings.');
    this.store.db
      .query(
        "UPDATE board_linear_deliveries SET state='pending',attempts=0,due=0 WHERE forum=? AND source=? AND version=? AND state='failed'"
      )
      .run(this.forum, sourceId(s), version);
    this.wake();
  }
  matches(s: LinearSource, job: MirrorBinding) {
    const v = this.active(s);
    return (
      !!v?.enabled &&
      v.scope === fingerprint(s) &&
      v.space === job.space &&
      v.grant === job.grant &&
      v.agent === job.agent &&
      v.version === job.version
    );
  }
  private async receive(req: Request) {
    const path = new URL(req.url).pathname,
      source = this.sources.find((s) => s.webhookSecretEnv && endpoint(s) === path);
    if (req.method !== 'POST' || !source || this.stopped) return new Response(null, { status: 404 });
    const secret = process.env[source.webhookSecretEnv!],
      signature = req.headers.get('linear-signature') ?? '';
    if (!secret || !/^[a-f\d]{64}$/i.test(signature)) return new Response(null, { status: 401 });
    let raw: Buffer;
    try {
      raw = await boundedBody(req, 1024 * 1024);
    } catch {
      return new Response(null, { status: 413 });
    }
    if (!timingSafeEqual(createHmac('sha256', secret).update(raw).digest(), Buffer.from(signature, 'hex')))
      return new Response(null, { status: 401 });
    let event: LinearEvent | undefined, sent: number;
    try {
      const payload = JSON.parse(raw.toString());
      if (!Number.isSafeInteger(payload?.webhookTimestamp) || Math.abs(Date.now() - payload.webhookTimestamp) > 60000)
        return new Response(null, { status: 401 });
      sent = payload.webhookTimestamp;
      event = linearEvent(payload, source);
    } catch {
      return new Response(null, { status: 400 });
    }
    if (!event) return new Response(null, { status: 204 });
    const delivery = req.headers.get('linear-delivery') ?? '';
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(delivery)) return new Response(null, { status: 400 });
    const active = this.active(source);
    if (!active || !this.matches(source, active)) return new Response(null, { status: 404 });
    if (sent < active.enabledAt) return new Response(null, { status: 204 });
    let audience: string;
    try {
      audience = await this.hooks.authorize(source, active);
    } catch {
      return new Response(null, { status: 403 });
    }
    if (this.stopped || !this.matches(source, active)) return new Response(null, { status: 409 });
    const body = JSON.stringify(event),
      digest = createHash('sha256').update(body).digest('hex');
    const prior = this.store.db
      .query<
        { digest: string; version: number },
        [string, string, string]
      >('SELECT digest,version FROM board_linear_deliveries WHERE forum=? AND source=? AND delivery=? ORDER BY id DESC LIMIT 1')
      .get(this.forum, sourceId(source), delivery);
    if (prior)
      return new Response(null, {
        status: prior.digest !== digest ? 409 : prior.version === active.version ? 202 : 204
      });
    this.store.db
      .query(
        `INSERT INTO board_linear_deliveries(forum,source,scope,space,grantId,agent,version,audience,delivery,event,digest,state) VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending')`
      )
      .run(
        this.forum,
        sourceId(source),
        fingerprint(source),
        active.space,
        active.grant,
        active.agent,
        active.version,
        audience,
        delivery,
        body,
        digest
      );
    this.wake();
    return new Response(null, { status: 202 });
  }
  private wake(delay = 0) {
    if (this.stopped || this.running) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.running = this.drain()
        .catch(() => 2000)
        .then((next) => {
          this.running = undefined;
          if (next !== null) this.wake(next);
          else if (this.next() !== null) this.wake();
        });
    }, delay);
    this.timer.unref();
  }
  private next() {
    return (
      this.store.db
        .query<
          { due: number | null },
          [string]
        >("SELECT MIN(due) AS due FROM board_linear_deliveries WHERE forum=? AND state='pending'")
        .get(this.forum)?.due ?? null
    );
  }
  private async drain() {
    for (let n = 0; n < 20 && !this.stopped; n++) {
      const job = this.store.db
        .query<
          Job,
          [string, number]
        >(`SELECT id,source,scope,space,grantId AS "grant",agent,version,audience,event,attempts FROM board_linear_deliveries WHERE forum=? AND state='pending' AND due<=? ORDER BY due,id LIMIT 1`)
        .get(this.forum, Date.now());
      if (!job) {
        const due = this.next();
        return due === null ? null : Math.max(0, due - Date.now());
      }
      const source = this.sources.find((s) => sourceId(s) === job.source);
      let state = 'withdrawn';
      try {
        if (source && this.matches(source, job) && (await this.hooks.authorize(source, job)) === job.audience) {
          const event: LinearEvent = JSON.parse(job.event);
          const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(60000)]);
          const view = await readMirrorEvent(
            source,
            event,
            this.http,
            (id) => this.hooks.known(source, job, event.issue, id),
            signal
          );
          if (this.stopped) return null;
          if (view) await this.hooks.apply(source, job, event, view);
          state = view ? 'imported' : 'ignored';
        }
      } catch {
        if (this.stopped) return null;
        state = !source || !this.matches(source, job) ? 'withdrawn' : job.attempts >= 5 ? 'failed' : 'pending';
      }
      this.store.db
        .query("UPDATE board_linear_deliveries SET state=?,attempts=attempts+1,due=? WHERE id=? AND state='pending'")
        .run(state, Date.now() + Math.min(60000, 1000 * 2 ** job.attempts), job.id);
    }
    return 0;
  }
  async close() {
    this.stopped = true;
    this.shutdown.abort();
    clearTimeout(this.timer);
    clearTimeout(this.listenerRetry);
    await this.server?.stop(true);
    await this.running;
  }
}
