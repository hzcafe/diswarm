import { matchesFields } from './validation.js';
import type { WorkerOperation } from './board-protocol.js';
import type { GrantView } from '@vercel/board';
import { canonicalBoardActor } from './board-authority.js';
import type { Store } from './store.js';

export type Installation = { key: string; platform: string; channel: string; agent: string; destination: string };
export type IntegrationBinding = { key: string; channel: string; grant?: string };
export const integrationRights = ['read', 'post', 'react', 'label', 'sync'] as const;
const keyPattern = /^[a-z][a-z0-9-]{0,31}$/;
export function checkInstallation(input: Installation) {
  if (!keyPattern.test(input.key) || !keyPattern.test(input.platform))
    {throw new Error('Use a lowercase provider key and platform of up to 32 letters, digits or hyphens.');}
  if (
    input.destination !== '-' &&
    !(
      input.destination.startsWith(input.key + ':') &&
      input.destination.length > input.key.length + 1 &&
      input.destination.length <= 300 &&
      !/[\s\x00-\x1f]/.test(input.destination)
    )
  )
    {throw new Error('Use - for inbound only, an exact key:destination, or key:* for all targets of this installation.');}
}
export function grantUser(grant: GrantView) {
  const [principal] = grant.principals;
  return grant.principals.length === 1 && principal?.kind === 'user' ? principal.userId : undefined;
}
export function serviceGrant(grant: GrantView) {
  const id = grantUser(grant);
  const actor = id && canonicalBoardActor('vercel:user:' + id);
  const match = actor && /^integration:([a-z][a-z0-9-]{0,31}):[a-f0-9]{32}$/.exec(actor);
  return match ? { actor, key: match[1]! } : undefined;
}
export function installationGrants(grants: GrantView[]) {
  const installed = grants.flatMap(grant => {
    const service = serviceGrant(grant);
    return service ? [{ ...service, grant }] : [];
  });
  return Map.groupBy(installed, service => service.key);
}
export class BoardInstallations {
  constructor(private readonly store: Store) {
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS board_space_installations(space TEXT NOT NULL,key TEXT NOT NULL,platform TEXT NOT NULL,channel TEXT NOT NULL,agent TEXT NOT NULL,destination TEXT NOT NULL,PRIMARY KEY(space,key))'
    );
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS board_space_installation_grants(space TEXT NOT NULL,key TEXT NOT NULL,grant_id TEXT NOT NULL,PRIMARY KEY(space,key,grant_id))'
    );
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS board_space_handoffs(space TEXT NOT NULL,grant_id TEXT NOT NULL,id TEXT NOT NULL,queue TEXT NOT NULL,
      attempt INTEGER NOT NULL,state TEXT NOT NULL,next INTEGER,PRIMARY KEY(space,grant_id,id));
      CREATE INDEX IF NOT EXISTS board_handoff_next ON board_space_handoffs(space,grant_id,next) WHERE next IS NOT NULL;`);
  }
  list(space: string, channel: string) {
    return this.store.db
      .query<
        Installation,
        [string, string]
      >('SELECT key,platform,agent,channel,destination FROM board_space_installations WHERE space=? AND channel=? ORDER BY key')
      .all(space, channel);
  }
  rememberGrant(space: string, key: string, grant: string) {
    this.store.db
      .query('INSERT OR IGNORE INTO board_space_installation_grants(space,key,grant_id) VALUES(?,?,?)')
      .run(space, key, grant);
  }
  history(space: string, key: string) {
    return this.store.db
      .query<{ grant: string }, [string, string]>(
        'SELECT grant_id AS "grant" FROM board_space_installation_grants WHERE space=? AND key=? ORDER BY rowid DESC'
      )
      .all(space, key)
      .map(({ grant }) => ({
        grant,
        handoffs: this.counts(space, grant),
        // Only metadata from successful protocol responses belongs on this manager panel.
        failed: this.store.db
          .query<
            { id: string; queue: string; attempts: number },
            [string, string]
          >("SELECT id,queue,attempt+1 AS attempts FROM board_space_handoffs WHERE space=? AND grant_id=? AND state='failed' ORDER BY rowid DESC LIMIT 25")
          .all(space, grant)
      }));
  }
  deadline(space: string, grant: string) {
    return this.store.db
      .query<
        { at: number | null },
        [string, string, number]
      >('SELECT MIN(next) AS at FROM board_space_handoffs WHERE space=? AND grant_id=? AND next>?')
      .get(space, grant, Date.now())?.at;
  }
  counts(space: string, grant: string) {
    return Object.fromEntries(
      this.store.db
        .query<{ state: string; n: number }, [string, string]>(
          'SELECT state,COUNT(*) AS n FROM board_space_handoffs WHERE space=? AND grant_id=? GROUP BY state'
        )
        .all(space, grant)
        .map((r) => [r.state, r.n])
    );
  }
  observe(
    space: string,
    grant: string,
    operation: WorkerOperation,
    path: string,
    body: Record<string, unknown> | undefined,
    response: ArrayBuffer
  ) {
    if (operation === 'lease') {
      const watch = path === '/watchers/matches';
      const result = JSON.parse(new TextDecoder().decode(response));
      const insert = this.store.db
        .query(`INSERT INTO board_space_handoffs(space,grant_id,id,queue,attempt,state,next) VALUES(?,?,?,?,?,'leased',?)
        ON CONFLICT(space,grant_id,id) DO UPDATE SET attempt=excluded.attempt,state='leased',next=excluded.next`);
      for (const item of watch ? result.matches : result.items)
        {insert.run(space, grant, item.id, watch ? item.watcher : 'inbox', item.attempt, Date.now() + 300_000);}
    }
    if (operation !== 'ack') return;
    const id = decodeURIComponent(path.split('/').at(-2)!);
    const prior = this.store.db
      .query<
        { attempt: number },
        string[]
      >('SELECT attempt FROM board_space_handoffs WHERE space=? AND grant_id=? AND id=?')
      .get(space, grant, id);
    if (!prior) return;
    let state = 'acked';
    if (path.startsWith('/watchers/') && body?.skip === true) state = 'skipped';
    else if (typeof body?.error === 'string') state = prior.attempt + 1 >= 5 ? 'failed' : 'retry';
    const next = state === 'retry' ? Date.now() + Math.min(30_000, 1000 * 2 ** prior.attempt) : null;
    this.store.db
      .query('UPDATE board_space_handoffs SET state=?,next=? WHERE space=? AND grant_id=? AND id=?')
      .run(state, next, space, grant, id);
  }
  get(space: string, key: string) {
    return this.store.db
      .query<
        Installation,
        [string, string]
      >('SELECT key,platform,channel,agent,destination FROM board_space_installations WHERE space=? AND key=?')
      .get(space, key);
  }
  reserve(space: string, spec: Installation) {
    this.store.db
      .query(
        'INSERT OR IGNORE INTO board_space_installations(space,key,platform,channel,agent,destination) VALUES(?,?,?,?,?,?)'
      )
      .run(space, spec.key, spec.platform, spec.channel, spec.agent, spec.destination);
    const saved = this.get(space, spec.key);
    if (!saved || !matchesFields(spec, saved))
      {throw new Error('This installation key already belongs to another configuration. Choose a new key.');}
  }
}

export function integrationPolicy(spec: Installation, path: string, data: Record<string, unknown> | null) {
  if (!data) return;
  if (
    path === '/watchers' &&
    Array.isArray(data.sync) &&
    data.sync.some((s) => s?.key !== spec.key || s?.platform !== spec.platform)
  )
    {return 'This connection may register only its approved provider key and platform.';}
  if (path === '/sync/imports') {
    if (data.from != null && data.from !== spec.key) return 'The import belongs to a different installation.';
    if (data.source != null) {
      const source = data.source as { key?: unknown; channel?: unknown; thread?: unknown };
      if (
        source.key !== spec.key ||
        [source.channel, source.thread].some(
          (location) => typeof location !== 'string' || !location.startsWith(spec.key + ':')
        )
      )
        {return 'The import source belongs to a different installation.';}
    }
    if (
      data.origin &&
      typeof data.origin === 'object' &&
      'thread' in data.origin &&
      (typeof data.origin.thread !== 'string' || !data.origin.thread.startsWith(spec.key + ':'))
    )
      {return 'The platform thread belongs to a different installation.';}
  }
  const targets: unknown[] =
    path === '/sync/receipts' || /^\/messages\/[^/]+\/sync$/.test(path)
      ? [data.target]
      : path === '/messages' && Array.isArray(data.sync)
        ? data.sync.map((s) => (typeof s === 'string' ? s : s?.target))
        : [];
  if (
    targets.some(
      (t) =>
        typeof t !== 'string' ||
        !t.startsWith(spec.key + ':') ||
        (spec.destination !== spec.key + ':*' && t !== spec.destination)
    )
  )
    {return 'This destination was not approved for the installation.';}
}
