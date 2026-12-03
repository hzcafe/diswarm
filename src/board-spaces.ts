import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { ChannelView, GrantView, MessageView, ScheduleView, SchemaView } from '@vercel/board';
import { openBoardAuthority, boardPrincipal, principalPrefix } from './board-authority.js';
import type { BoardService } from './board-service.js';
import {
  BoardInstallations,
  checkInstallation,
  integrationPolicy,
  integrationRights,
  serviceGrant,
  type IntegrationBinding,
  type Installation
} from './board-installations.js';
import type { Store } from './store.js';
import type { ScheduleDraft } from './board-schedule-form.js';
import {
  BoardWatchers,
  managedGeneration,
  watcherIdentity,
  watchSpec,
  WatchRequestError,
  type ManagedWatcher,
  type WatchSpec
} from './board-watchers.js';
import { BoardScheduleTimers } from './board-schedule-timers.js';
import { BoardPostingRules, evaluateRules, postingRule, ruleSource } from './board-posting-rules.js';

type Authority = Awaited<ReturnType<typeof openBoardAuthority>>;
export type SpaceReader = { member: string; credential?: never } | { credential: string; member?: never };
type Space = { id: string; name: string; owner: string; ready: number };
type Who = { actor: string; member: string };
type Mode = 'read' | 'write';
type Rights = 'read' | 'post' | 'react' | 'label' | 'manage' | 'sync';
type Explain = { channel: string; pattern: string | null; can: Rights[] };
type Me = { actor: string; can: Record<string, Rights[]> };
type NativeRequest = <T>(path: string, body?: unknown) => Promise<T>;
type Scoped = {
  authority: Authority;
  space: Space;
  who: Who;
  me: Me;
  api: NativeRequest;
  installation?: Installation;
  grant?: string;
};
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export class SpaceUnavailable extends Error {
  constructor() {
    super('This Board or channel is unavailable.');
  }
}
const denied = () => new SpaceUnavailable();
const subject = (actor: string) => boardPrincipal(actor).slice('vercel:user:'.length);
const user = (actor: string) => ({ kind: 'user' as const, userId: subject(actor) });
const permissions: Rights[] = ['read', 'post', 'react', 'label', 'manage', 'sync'];
const presets: Record<string, Rights[]> = {
  reader: ['read'],
  writer: ['read', 'post', 'react', 'label'],
  manager: ['read', 'post', 'react', 'label', 'manage']
};
const scheduleList = async (api: NativeRequest, channel: string, re?: string, all = false) => {
  if (re) await exactMessage(api, channel, re);
  const query = new URLSearchParams({ channel, ...(re ? { re } : {}), ...(all ? { all: '1' } : {}) });
  return (await api<{ schedules: ScheduleView[] }>('/schedules?' + query)).schedules;
};
async function recoverSchedule(api: NativeRequest, actor: string, channel: string, after: string) {
  const authored = (await scheduleList(api, channel, undefined, true)).filter(
    (s) => s.by.actor === boardPrincipal(actor) && Number(s.id.slice(1)) > Number(after)
  );
  if (authored.length > 1) throw Error('The pending schedule could not be uniquely identified.');
  return authored[0] && { id: authored[0].id };
}
function boardName(value: string) {
  const name = value.trim().normalize('NFC').toLowerCase().normalize('NFC');
  if (!name || name.length > 64 || name.includes('/') || name.includes('\0'))
    throw new Error('Use a Board name of 1–64 characters without a slash.');
  return name;
}
function exact(path: string) {
  if (!/^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/.test(path) || path.length > 2048)
    throw new Error('Use a logical channel path such as work/checkout.');
  return path;
}
function permissionList(input: string) {
  const rights = Object.hasOwn(presets, input) ? presets[input]! : input.split(',').map((r) => r.trim());
  if (!rights.length || rights.some((r) => !permissions.includes(r as Rights)))
    throw new Error('Use reader, writer, manager or a comma-separated permission list.');
  return permissions.filter((r) => rights.includes(r));
}
function display(author: string) {
  return author.startsWith(principalPrefix)
    ? Buffer.from(author.slice(principalPrefix.length), 'base64url').toString()
    : author;
}
function digestRequest(request: string) {
  if (!request || request.length > 200) throw new Error('Supply a request ID of up to 200 characters.');
  return hash(request);
}
async function native<T>(mount: Authority, actor: string, path: string, body?: unknown): Promise<T> {
  const response = await mount.request(
    actor,
    path,
    body === undefined
      ? {}
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
  );
  const result = await response.json();
  if (!response.ok) {
    if ([401, 403, 404].includes(response.status)) throw denied();
    if (response.status === 422 && result.error?.code === 'dropped') throw Error(result.error.message);
    throw new Error('Board rejected the request (' + (result.error?.code ?? response.status) + ').');
  }
  return result as T;
}
const nativeGrants = (api: Scoped['api']) => api<{ grants: GrantView[] }>('/grants').then((r) => r.grants);
function sameGrant(grant: GrantView, actor: string, pattern: string, can: Rights[] | 'all') {
  const principal = grant.principals[0];
  if (
    grant.principals.length !== 1 ||
    principal?.kind !== 'user' ||
    principal.userId !== subject(actor) ||
    Object.keys(grant.can).length !== 1
  )
    return false;
  const saved = grant.can[pattern];
  return can === 'all'
    ? saved === 'all'
    : Array.isArray(saved) && saved.length === can.length && can.every((r) => saved.includes(r));
}
function foundingGrant(g: GrantView, space: Space) {
  return (
    g.principals.length === 2 &&
    g.can['*'] === 'all' &&
    [space.owner, 'space:' + space.id].every((a) =>
      g.principals.some((p) => p.kind === 'user' && p.userId === subject(a))
    )
  );
}
async function requireRead(api: Scoped['api'], path: string) {
  const rights = await api<Explain>('/grants/explain?' + new URLSearchParams({ channel: exact(path) }));
  if (!rights.can.includes('read')) throw denied();
  return { channel: rights.channel, pattern: rights.pattern, can: rights.can };
}
// The local authority uses decimal log positions. Its thread endpoint returns the root even when given a reply.
async function exactMessage(api: NativeRequest, path: string, id: string) {
  await requireRead(api, path);
  if (!/^[1-9][0-9]{0,14}$/.test(id)) throw denied();
  // A direct native read catches the projection up to this ID on a newly reopened store.
  const thread = await api<{ message: MessageView; replies: MessageView[] }>('/messages/' + id + '?limit=1');
  if (thread.message.channel !== path) throw denied();
  let message = [thread.message, ...thread.replies].find((m) => m.id === id);
  if (!message) {
    const query = new URLSearchParams({ channel: path, after: String(Number(id) - 1), limit: '1' });
    message = (await api<{ messages: MessageView[] }>('/messages?' + query)).messages[0];
  }
  if (message?.id !== id || message.channel !== path || message.deleted) throw denied();
  return message;
}
async function occupied(api: NativeRequest, path: string, descendants = false) {
  const query = new URLSearchParams({ prefix: path.slice(0, 501), limit: '64' });
  for (;;) {
    const page = await api<{ channels: ChannelView[]; next: string | null }>('/channels?' + query);
    if (page.channels.some((c) => c.path === path || (descendants && c.path.startsWith(path + '/')))) return true;
    if (!page.next) return false;
    query.set('after', page.next);
  }
}
export class BoardSpaces {
  private readonly forum: string;
  private readonly installations: BoardInstallations;
  private readonly timers: BoardScheduleTimers;
  private readonly watchers: BoardWatchers;
  private readonly postingRules: BoardPostingRules;
  private queues = new Map<string, Promise<void>>();
  private closed = false;
  private policyEpoch = new Map<string, number>();
  constructor(
    private store: Store,
    private board: BoardService,
    private dir: string,
    private operators: readonly string[]
  ) {
    this.forum = board.tasks.forum;
    this.installations = new BoardInstallations(store);
    this.postingRules = new BoardPostingRules(store);
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS board_spaces(forum TEXT NOT NULL,name TEXT NOT NULL,id TEXT NOT NULL UNIQUE,owner TEXT NOT NULL,
      ready INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(forum,name));
    CREATE TABLE IF NOT EXISTS board_space_requests(space TEXT,actor TEXT,request TEXT,digest TEXT NOT NULL,phase TEXT NOT NULL DEFAULT 'new',result TEXT,
      PRIMARY KEY(space,actor,request));
    CREATE TABLE IF NOT EXISTS board_space_uploads(space TEXT NOT NULL,id TEXT NOT NULL,channel TEXT NOT NULL,PRIMARY KEY(space,id));
    CREATE INDEX IF NOT EXISTS board_space_unfinished ON board_space_requests(space) WHERE result IS NULL AND phase NOT IN ('new','superseded');`);
    this.watchers = new BoardWatchers(store, this.forum, async (w) => {
      const space = store.db
        .query<Space, [string, string]>('SELECT id,name,owner,ready FROM board_spaces WHERE forum=? AND id=?')
        .get(this.forum, w.space);
      if (!space?.ready) throw Error('Watcher Board unavailable.');
      return this.serial(space.name, async () => {
        const current = this.watchers.get(w.gen);
        if (!current || current.state === 'stopped') return 300000;
        return this.mount(space, async (authority) => {
          await this.sealed(space, authority);
          return this.runWatcher(space, authority, current, true);
        });
      });
    });
    this.timers = new BoardScheduleTimers(store, this.forum, async (id, task) => {
      const space = store.db
        .query<
          Space,
          [string, string]
        >('SELECT id,name,owner,ready FROM board_spaces WHERE forum=? AND id=? AND ready=1')
        .get(this.forum, id);
      if (!space) return;
      await this.serial(space.name, () =>
        this.mount(
          space,
          async (authority) => {
            await this.sealed(space, authority);
            if (task) await authority.deliverTask(task);
          },
          task === null
        )
      );
      this.board.spaceChanged(id);
    });
  }
  private who(reader: SpaceReader): Who {
    if (this.closed) throw denied();
    if (reader.member) return { actor: 'discord:' + reader.member, member: reader.member };
    let agent: string;
    try {
      agent = this.board.decisions.agentIdentity(reader.credential!);
    } catch {
      throw denied();
    }
    const pair = this.store.db
      .query<{ owner: string }, [string, string]>('SELECT owner FROM board_agents WHERE forum=? AND agent=?')
      .get(this.forum, agent);
    if (!pair) throw denied();
    return { actor: 'agent:' + agent, member: pair.owner };
  }
  private async check(reader: SpaceReader, mode: Mode) {
    const before = this.who(reader);
    if (!(await this.board.postAccess(before.member, this.forum, mode))) throw denied();
    const after = this.who(reader);
    if (after.actor !== before.actor || after.member !== before.member) throw denied();
    return after;
  }
  private row(name: string) {
    return this.store.db
      .query<Space, [string, string]>('SELECT id,name,owner,ready FROM board_spaces WHERE forum=? AND name=?')
      .get(this.forum, name);
  }
  matches(name: string, id: string) {
    return this.row(boardName(name))?.id === id;
  }
  private async serial<T>(name: string, work: () => Promise<T>): Promise<T> {
    if (this.closed) throw denied();
    const running = (this.queues.get(name) ?? Promise.resolve()).then(work);
    const tail = running.then(
      () => {},
      () => {}
    );
    this.queues.set(name, tail);
    try {
      return await running;
    } finally {
      if (this.queues.get(name) === tail) this.queues.delete(name);
    }
  }
  private async mount<T>(space: Space, work: (authority: Authority) => Promise<T>, recoverSchedules = false) {
    const authority: Authority = await openBoardAuthority(
      join(this.dir, 'board', 'spaces', this.forum, space.id),
      {
        recoverSchedules,
        enqueueTask: (task) => this.timers.enqueue(space.id, task),
        canAct: async (principal) => {
          const actor = display(principal);
          if (actor === 'space:' + space.id) return true;
          const gen = managedGeneration(principal);
          if (gen) {
            const w = this.watchers.get(gen);
            return (
              !!w &&
              w.space === space.id &&
              (w.state === 'active' || w.state === 'installing') &&
              (await this.managerPresent(authority, w))
            );
          }
          let member: string | undefined;
          if (actor.startsWith('discord:')) member = actor.slice(8);
          else {
            const agent = actor.startsWith('agent:')
              ? actor.slice(6)
              : actor.startsWith('integration:')
                ? this.installations.get(space.id, actor.split(':')[1]!)?.agent
                : undefined;
            if (agent)
              member = this.store.db
                .query<{ owner: string }, [string, string]>('SELECT owner FROM board_agents WHERE forum=? AND agent=?')
                .get(this.forum, agent)?.owner;
          }
          return !!member && !!(await this.board.postAccess(member, this.forum, 'write'));
        }
      },
      this.postingRules.middleware(space.id)
    );
    try {
      return await work(authority);
    } finally {
      await authority.close();
    }
  }
  private async sealed(space: Space, authority: Authority) {
    const { grants } = await native<{ grants: GrantView[] }>(authority, space.owner, '/grants');
    if (grants.some((g) => ['g1', 'g2', 'g3'].includes(g.id)) || !grants.some((g) => foundingGrant(g, space)))
      throw new Error('The named Board authority failed its grant check. Restore its original storage.');
  }
  async create(reader: SpaceReader, input: string) {
    const name = boardName(input);
    if (!reader.member || !this.operators.includes(reader.member)) throw denied();
    return this.serial(name, async () => {
      const who = await this.check(reader, 'write');
      this.store.db
        .query('INSERT OR IGNORE INTO board_spaces(forum,name,id,owner) VALUES(?,?,?,?)')
        .run(this.forum, name, randomUUID(), who.actor);
      const space = this.row(name)!;
      if (space.owner !== who.actor) throw denied();
      await this.mount(space, async (authority) => {
        if (!space.ready) {
          const grants = (await native<{ grants: GrantView[] }>(authority, who.actor, '/grants')).grants;
          if (!grants.some((g) => foundingGrant(g, space))) {
            const empty = await native<{ channels: ChannelView[] }>(authority, who.actor, '/channels?limit=1');
            if (
              empty.channels.length ||
              grants.length !== 3 ||
              !['g1', 'g2', 'g3'].every((id) => grants.some((g) => g.id === id))
            )
              throw new Error('The existing authority does not match this Board registration.');
            await native(authority, who.actor, '/grants', {
              principals: [user(who.actor), user('space:' + space.id)],
              can: { '*': 'all' }
            });
          }
          for (const id of ['g1', 'g2', 'g3'])
            if (grants.some((g) => g.id === id)) await native(authority, who.actor, '/grants/' + id + '/revoke', {});
        }
        await this.sealed(space, authority);
        await this.check(reader, 'write');
        this.store.db.query('UPDATE board_spaces SET ready=1 WHERE id=?').run(space.id);
      });
      return { id: space.id, name };
    });
  }
  private async resolveIntegration(authority: Authority, space: Space, who: Who, binding: IntegrationBinding) {
    const spec = this.installations.get(space.id, binding.key);
    if (!spec || spec.channel !== binding.channel || who.actor !== 'agent:' + spec.agent) throw denied();
    const { grants } = await native<{ grants: GrantView[] }>(authority, 'space:' + space.id, '/grants');
    const matching = grants.filter((g) => serviceGrant(g)?.key === spec.key);
    const g = matching[0],
      actor = g && serviceGrant(g)?.actor;
    if (
      matching.length !== 1 ||
      !g ||
      !actor ||
      (binding.grant !== undefined && binding.grant !== g.id) ||
      !sameGrant(g, actor, spec.channel, [...integrationRights])
    )
      throw denied();
    return { actor, installation: spec, grant: g.id };
  }
  private use<T>(
    reader: SpaceReader,
    input: string,
    mode: Mode,
    work: (scope: Scoped) => Promise<T>,
    binding?: IntegrationBinding
  ) {
    const name = boardName(input);
    return this.serial(name, async () => {
      const who = await this.check(reader, mode),
        space = this.row(name);
      if (!space?.ready) throw denied();
      const result = await this.mount(space, async (authority) => {
        try {
          await this.sealed(space, authority);
        } catch {
          if (who.actor === space.owner)
            throw new Error('The named Board authority failed its grant check. Restore its original storage.');
          throw denied();
        }
        const service = binding && (await this.resolveIntegration(authority, space, who, binding));
        const actor = service?.actor ?? who.actor;
        const api = async <R>(path: string, body?: unknown) => {
          if (body !== undefined) await this.check(reader, 'write');
          else this.who(reader);
          try {
            return await native<R>(authority, actor, path, body);
          } finally {
            if (body !== undefined) this.board.spaceChanged(space.id);
          }
        };
        const me = await api<Me>('/me');
        if (!Object.values(me.can).some((perms) => perms.includes('read'))) throw denied();
        return work({
          space,
          who: { ...who, actor },
          api,
          me,
          authority,
          installation: service?.installation,
          grant: service?.grant
        });
      });
      await this.check(reader, 'read');
      return result;
    });
  }
  integrationDeadline(id: string, grant: string) {
    return this.installations.deadline(id, grant);
  }
  async protocol(
    reader: SpaceReader,
    id: string,
    channel: string,
    path: string,
    init: RequestInit,
    files: string[],
    binding?: IntegrationBinding,
    data?: Record<string, unknown>
  ) {
    const row = this.store.db
      .query<{ name: string }, [string, string]>('SELECT name FROM board_spaces WHERE forum=? AND id=? AND ready=1')
      .get(this.forum, id);
    if (!row) throw denied();
    const route = path.split('?')[0]!;
    const write = init.method === 'POST' || route === '/watchers/matches' || /^\/inbox\/[^/]+\/next$/.test(route);
    return this.use(
      reader,
      row.name,
      write ? 'write' : 'read',
      async (scope) => {
        if (scope.space.id !== id) throw denied();
        await requireRead(scope.api, channel);
        if (route === '/schedules') {
          const query = new URL(path, 'http://board.local').searchParams;
          if (query.has('channel') && query.get('channel') !== channel) throw denied();
          if (data?.channel !== undefined && data.channel !== channel) throw denied();
          const re = data?.re ?? query.get('re');
          if (typeof re === 'string' && re) await exactMessage(scope.api, channel, re);
          if (init.method === 'GET') {
            query.set('channel', channel);
            path = route + '?' + query;
          }
        }
        if (/^\/schedules\/[^/]+\/cancel$/.test(route)) {
          const scheduleId = route.split('/')[2];
          if (!(await scheduleList(scope.api, channel, undefined, true)).some((s) => s.id === scheduleId))
            throw denied();
        }
        if (scope.installation) {
          const denial = integrationPolicy(scope.installation, route, data ?? null);
          if (denial) return Response.json({ error: { code: 'forbidden', message: denial } }, { status: 403 });
        }
        const staged = this.store.db.query('SELECT 1 FROM board_space_uploads WHERE space=? AND channel=? AND id=?');
        for (const file of files) if (!staged.get(id, channel, file)) throw denied();
        if (write) {
          await this.settle(scope, '');
          await this.check(reader, 'write');
        }
        init.signal?.throwIfAborted();
        const response = await scope.authority.request(scope.who.actor, path, init);
        // Materialize bytes while the authority is open. use() rechecks the member and key before release.
        const bytes = await response.arrayBuffer();
        if (scope.grant && response.ok) this.installations.observe(id, scope.grant, init.method!, route, data, bytes);
        if (
          init.method === 'POST' &&
          response.ok &&
          (path !== '/tasks/claim' || JSON.parse(new TextDecoder().decode(bytes)).task)
        )
          this.board.spaceChanged(id);
        if (write && path === '/attachments' && response.ok) {
          const file = JSON.parse(new TextDecoder().decode(bytes)).attachment.id;
          this.store.db.query('INSERT INTO board_space_uploads(space,id,channel) VALUES(?,?,?)').run(id, file, channel);
        }
        const headers = new Headers(response.headers);
        headers.set('cache-control', 'private, no-store');
        return new Response(bytes, { status: response.status, headers });
      },
      binding
    );
  }
  // Filter by the caller's actual native grants, including callers with only a subtree grant.
  async list(reader: SpaceReader, after = '') {
    const who = await this.check(reader, 'read');
    let cursor = after ? boardName(after) : '';
    const found: { name: string; id: string; epoch: number }[] = [],
      unavailableOwned: string[] = [];
    // A single discovery operation checks the Discord audience at its boundaries. Each native Board
    // still verifies its own identity and grants. A policy change invalidates the captured result.
    while (found.length < 13) {
      const rows = this.store.db
        .query<
          Space,
          [string, string]
        >('SELECT id,name,owner,ready FROM board_spaces WHERE forum=? AND name>? AND ready=1 ORDER BY name LIMIT 32')
        .all(this.forum, cursor);
      for (const space of rows) {
        await this.serial(space.name, async () => {
          const visible = await this.mount(space, async (authority) => {
            await this.sealed(space, authority);
            const me = await native<Me>(authority, who.actor, '/me');
            return Object.values(me.can).some((p) => p.includes('read'));
          }).catch(() => {
            if (who.actor === space.owner && unavailableOwned.length < 12) unavailableOwned.push(space.name);
            return false;
          });
          if (visible) found.push({ name: space.name, id: space.id, epoch: this.policyEpoch.get(space.id) ?? 0 });
        });
        if (found.length === 13) break;
      }
      if (rows.length < 32) break;
      cursor = rows.at(-1)!.name;
    }
    await this.check(reader, 'read');
    if (found.some((s) => s.epoch !== (this.policyEpoch.get(s.id) ?? 0)))
      throw new Error('Board access changed during discovery. Refresh the list.');
    return {
      items: found.slice(0, 12).map(({ name, id }) => ({ name, id })),
      next: found.length > 12 ? found[11]!.name : null,
      unavailableOwned
    };
  }
  info(reader: SpaceReader, name: string) {
    return this.use(reader, name, 'read', async ({ space, me, who }) => ({
      name: space.name,
      id: space.id,
      actor: who.actor,
      can: Object.fromEntries(Object.entries(me.can).filter(([, rights]) => rights.includes('read'))),
      authority: '@vercel/board@0.57.0'
    }));
  }
  channels(reader: SpaceReader, name: string, prefix = '', after = '') {
    if (prefix.length > 501) throw new Error('Use a channel prefix of up to 501 characters.');
    if (prefix) exact(prefix.replace(/\/$/, ''));
    const query = new URLSearchParams({ limit: '12', ...(prefix ? { prefix } : {}), ...(after ? { after } : {}) });
    return this.use(reader, name, 'read', async ({ api }) => {
      const page = await api<{ channels: ChannelView[]; next: string | null }>('/channels?' + query);
      return { items: page.channels.map((c) => c.path), next: page.next };
    });
  }
  history(reader: SpaceReader, name: string, path: string, after = '') {
    return this.use(reader, name, 'read', async ({ api }) => {
      await requireRead(api, path);
      const query = new URLSearchParams({ channel: path, limit: '3', ...(after ? { after } : {}) });
      const page = await api<{ messages: MessageView[]; cursor: string }>('/messages?' + query);
      const items = page.messages.map((m) => ({
        id: m.id,
        author: display(m.by.actor),
        text: m.text,
        channel: m.channel,
        replyTo: m.replyTo
      }));
      let next: string | null = null;
      if (items.length === 3) {
        query.set('after', page.cursor);
        query.set('limit', '1');
        if ((await api<{ messages: MessageView[] }>('/messages?' + query)).messages.length) next = page.cursor;
      }
      return { items, next, checkpoint: page.cursor };
    });
  }
  message(reader: SpaceReader, name: string, path: string, id: string) {
    return this.use(reader, name, 'read', async ({ api }) => {
      const message = await exactMessage(api, path, id);
      return {
        id,
        channel: path,
        author: display(message.by.actor),
        text: message.text,
        attachments: message.attachments ?? [],
        schedule: message.schedule,
        blocks: message.blocks ?? []
      };
    });
  }
  download(reader: SpaceReader, name: string, path: string, messageId: string, fileId: string, post?: string) {
    return this.use(reader, name, 'read', async ({ api, authority, who }) => {
      const message = await exactMessage(api, path, messageId);
      const file = message.attachments?.find((f) => f.id === fileId);
      if (!file) throw denied();
      const response = await authority.request(who.actor, '/attachments/' + encodeURIComponent(file.id), {
        headers: { 'x-board-can': path + '=read' }
      });
      if (!response.ok) throw denied();
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length !== file.size) throw new Error('The stored file size differs from its message.');
      if (post && post !== this.forum && !(await this.board.postAccess(who.member, post, 'read'))) throw denied();
      return { name: file.name, bytes };
    });
  }
  explain(reader: SpaceReader, name: string, path: string) {
    return this.use(reader, name, 'read', async ({ api, space }) => ({
      ...(await requireRead(api, path)),
      boardId: space.id
    }));
  }
  // Observe earlier accepted administrative writes before a later operation can erase their evidence.
  // Native posts have a stable client ID; native grants are assigned an ID only after creation.
  private async settle(scope: Scoped, request: string) {
    const pending = this.store.db
      .query<{ actor: string; request: string; phase: string }, string[]>(
        `SELECT actor,request,phase FROM board_space_requests
      WHERE space=? AND (actor!=? OR request!=?) AND result IS NULL AND phase NOT IN ('new','superseded')
      AND phase NOT LIKE '["post",%'`
      )
      .all(scope.space.id, scope.who.actor, request);
    if (!pending.length) return;
    const system = 'space:' + scope.space.id;
    const { grants } = await native<{ grants: GrantView[] }>(scope.authority, system, '/grants');
    for (const previous of pending) {
      const [verb, path, target, ...rights] = JSON.parse(previous.phase) as string[];
      let outcome: unknown;
      if (verb === 'grant') {
        const found = grants.find((g) => sameGrant(g, target!, path!, rights as Rights[]));
        if (found) outcome = { id: found.id, target, pattern: path, can: rights };
      } else if (verb === 'schedule' && path && target) {
        outcome = await recoverSchedule(
          (url, body) => native(scope.authority, system, url, body),
          previous.actor,
          path,
          target
        );
      } else if (verb === 'revoke') {
        if (!grants.some((g) => g.id === path)) outcome = { revoked: path };
      } else if (verb === 'channel' && path) {
        const pattern = path + '/';
        const locked = grants.some(
          (g) =>
            g.principals.length === 1 &&
            g.principals[0]?.kind === 'everyone' &&
            Array.isArray(g.can[pattern]) &&
            !g.can[pattern]!.length
        );
        if (locked && grants.some((g) => sameGrant(g, previous.actor, pattern, 'all'))) {
          const api: NativeRequest = (url, body) => native(scope.authority, previous.actor, url, body);
          if (await occupied(api, path)) outcome = { channel: path, private: true };
          else if (
            previous.actor.startsWith('discord:') &&
            (await this.board.postAccess(previous.actor.slice(8), this.forum, 'write'))
          ) {
            // Finish the already-closed empty channel with the original, still-authorized creator.
            await api('/channels', { path });
            outcome = { channel: path, private: true };
          }
        }
      }
      this.store.db
        .query('UPDATE board_space_requests SET phase=?,result=? WHERE space=? AND actor=? AND request=?')
        .run(
          verb === 'schedule' && outcome === undefined ? 'new' : 'superseded',
          outcome === undefined ? null : JSON.stringify(outcome),
          scope.space.id,
          previous.actor,
          previous.request
        );
    }
  }
  private async mutation<T>(
    scope: Scoped,
    request: string,
    args: string[],
    apply: (phase: string, prepared: (recovery?: string[]) => void, recovery: string[]) => Promise<T>
  ): Promise<T> {
    const keys: [string, string, string] = [scope.space.id, scope.who.actor, digestRequest(request)],
      digest = hash(JSON.stringify(args));
    if (args[0] === 'grant' || args[0] === 'revoke' || (args[0] === 'channel' && args[2] === 'true'))
      this.policyEpoch.set(scope.space.id, (this.policyEpoch.get(scope.space.id) ?? 0) + 1);
    await this.settle(scope, keys[2]);
    const initialPhase = args[0] === 'post' ? JSON.stringify(['post', 'dx-' + randomUUID()]) : 'new';
    this.store.db
      .query('INSERT OR IGNORE INTO board_space_requests(space,actor,request,digest,phase) VALUES(?,?,?,?,?)')
      .run(...keys, digest, initialPhase);
    const prev = this.store.db
      .query<
        { digest: string; phase: string; result: string | null },
        string[]
      >('SELECT digest,phase,result FROM board_space_requests WHERE space=? AND actor=? AND request=?')
      .get(...keys)!;
    if (prev.digest !== digest) throw new Error('This request ID was already used with different input.');
    if (prev.result !== null) return JSON.parse(prev.result) as T;
    if (prev.phase === 'superseded')
      throw new Error(
        'Another operation followed an interrupted request. Inspect the current channel and grants before trying again with a new request ID.'
      );
    const prepare = (recovery = args) =>
      this.store.db
        .query('UPDATE board_space_requests SET phase=? WHERE space=? AND actor=? AND request=?')
        .run(JSON.stringify(recovery), ...keys);
    const result = await apply(
      prev.phase === 'new' ? 'new' : 'prepared',
      prepare,
      prev.phase === 'new' ? [] : JSON.parse(prev.phase)
    );
    this.store.db
      .query('UPDATE board_space_requests SET result=? WHERE space=? AND actor=? AND request=?')
      .run(JSON.stringify(result), ...keys);
    return result;
  }
  post(reader: SpaceReader, name: string, path: string, text: string, request: string) {
    if (!text.trim() || text.length > 4000) throw new Error('Send 1–4000 characters.');
    return this.use(reader, name, 'write', async (scope) => {
      const rights = await requireRead(scope.api, path);
      if (!rights.can.includes('post')) throw denied();
      return this.mutation(scope, request, ['post', path, text], async (phase, prepare, recovery) => {
        let id = recovery[1],
          previous: MessageView | undefined;
        if (phase === 'new') {
          // Pre-rule versions used a predictable client ID and left the phase at 'new'.
          const legacyId = 'dx-' + hash(JSON.stringify([scope.space.id, scope.who.actor, request]));
          const found = await scope.authority.request(scope.who.actor, '/posts/' + legacyId);
          if (found.ok) {
            previous = (await found.json()).message as MessageView;
            if (previous.text !== text) throw Error('The original post differs from this request.');
          } else if (found.status === 404) {
            id = 'dx-' + randomUUID();
            prepare(['post', id]);
          } else throw Error('The original post could not be checked.');
        }
        const message =
          previous ??
          (await scope.api<{ message: MessageView }>('/messages', { channel: path, text, noSync: true, id })).message;
        // The persisted private ID identifies normalized posts on retry, even after a rule change.
        if (
          !message.noSync ||
          message.re !== null ||
          message.channel !== path ||
          message.by.actor !== boardPrincipal(scope.who.actor)
        )
          throw new Error('The original post differs from this request.');
        return { id: message.id, author: scope.who.actor, channel: path };
      });
    });
  }
  async channel(reader: SpaceReader, name: string, path: string, privateChannel: boolean, request: string) {
    exact(path);
    return this.use(reader, name, 'write', async (scope) => {
      const { api, who } = scope;
      const rights = await requireRead(api, path);
      if (!rights.can.includes('post')) throw denied();
      if (privateChannel && !scope.me.can['*']?.includes('manage')) throw denied();
      return this.mutation(scope, request, ['channel', path, String(privateChannel)], async (phase, prepare) => {
        if (privateChannel) {
          const pattern = path + '/';
          const grants = (await nativeGrants(api)).filter((g) =>
            Object.keys(g.can).some((p) => p === path || p.startsWith(pattern))
          );
          const owned = grants.some((g) => sameGrant(g, who.actor, pattern, 'all'));
          const lock = grants.some(
            (g) =>
              g.principals.length === 1 &&
              g.principals[0]?.kind === 'everyone' &&
              Array.isArray(g.can[pattern]) &&
              !g.can[pattern]!.length
          );
          if (phase === 'new') {
            if (grants.length || (await occupied(api, path, true)))
              throw new Error(
                'A channel or grant already occupies this path. Choose a fresh path for a private channel.'
              );
            prepare();
          } else if (grants.length && !(owned && lock && grants.length === 2))
            throw new Error('The private channel grants changed before creation finished.');
          if (!grants.length)
            await api('/grants/batch', {
              grants: [
                { principals: [user(who.actor)], can: { [pattern]: 'all' } },
                { principals: [{ kind: 'everyone' }], can: { [pattern]: [] } }
              ]
            });
        }
        await api('/channels', { path });
        return { channel: path, private: privateChannel };
      });
    });
  }
  private recipient(target: string) {
    if (/^discord:\d{15,20}$/.test(target)) return;
    if (
      target.startsWith('agent:') &&
      this.store.db.query('SELECT 1 FROM board_agents WHERE forum=? AND agent=?').get(this.forum, target.slice(6))
    )
      return;
    throw new Error('Use discord:USER_ID or agent:ENROLLMENT_ID from this forum.');
  }
  grant(
    reader: SpaceReader,
    name: string,
    pattern: string,
    target: string,
    rights: string,
    request: string,
    expected?: string
  ) {
    if (pattern !== '*') exact(pattern.replace(/\/$/, ''));
    const can = permissionList(rights);
    return this.use(reader, name, 'write', async (scope) => {
      const grants = await nativeGrants(scope.api);
      this.recipient(target);
      return this.mutation(scope, request, ['grant', pattern, target, ...can], async (phase, prepare) => {
        if (phase === 'new' && expected && expected !== hash(JSON.stringify(grants)))
          throw new Error('Board grants changed. Open a fresh preview.');
        prepare();
        const existing = grants.find((g) => sameGrant(g, target, pattern, can));
        const grant =
          existing ??
          (await scope.api<{ grant: GrantView }>('/grants', { principals: [user(target)], can: { [pattern]: can } }))
            .grant;
        return { id: grant.id, target, pattern, can };
      });
    });
  }
  install(reader: SpaceReader, name: string, spec: Installation, request: string, expected?: string) {
    exact(spec.channel);
    checkInstallation(spec);
    this.recipient('agent:' + spec.agent);
    return this.use(reader, name, 'write', async (scope) => {
      const grants = await nativeGrants(scope.api);
      const eligible = await requireRead(scope.api, spec.channel);
      if (!eligible.can.includes('manage') || integrationRights.some((r) => !eligible.can.includes(r))) throw denied();
      const actor =
        'integration:' +
        spec.key +
        ':' +
        hash(
          JSON.stringify([
            scope.space.id,
            scope.who.actor,
            request,
            spec.key,
            spec.channel,
            spec.agent,
            spec.platform,
            spec.destination
          ])
        ).slice(0, 32);
      const rights = [...integrationRights];
      const receipt = await this.mutation(
        scope,
        request,
        ['grant', spec.channel, actor, ...rights],
        async (phase, prepare) => {
          if (phase === 'new' && expected && expected !== hash(JSON.stringify(grants)))
            throw new Error('Board grants changed. Open a fresh preview.');
          this.installations.reserve(scope.space.id, spec);
          const active = grants.find((g) => serviceGrant(g)?.key === spec.key);
          if (active && !sameGrant(active, actor, spec.channel, rights))
            throw new Error('This installation already has an active grant. Review it in Manage grants.');
          prepare();
          const grant =
            active ??
            (
              await scope.api<{ grant: GrantView }>('/grants', {
                principals: [user(actor)],
                can: { [spec.channel]: rights }
              })
            ).grant;
          return { id: grant.id, target: actor, pattern: spec.channel, can: rights };
        }
      );
      this.installations.rememberGrant(scope.space.id, spec.key, receipt.id);
      return receipt;
    });
  }
  integrationStatus(reader: SpaceReader, name: string, channel: string) {
    return this.use(reader, name, 'read', async (scope) => {
      await requireRead(scope.api, channel);
      const grants = await nativeGrants(scope.api);
      const { watchers } = await scope.api<{
        watchers: { owner: string; watch: Record<string, unknown>; sync: { key: string; platform: string }[] }[];
      }>('/watchers');
      return this.installations.list(scope.space.id, channel).map((spec) => {
        const current = grants.find((g) => serviceGrant(g)?.key === spec.key);
        const actor = current && serviceGrant(current)!.actor;
        const reg = actor && watchers.find((w) => w.owner === boardPrincipal(actor));
        return {
          ...spec,
          grant: current?.id ?? null,
          watch: reg ? reg.watch : {},
          sync: reg ? reg.sync : [],
          history: this.installations.history(scope.space.id, spec.key)
        };
      });
    });
  }
  integrationAccess(reader: SpaceReader, name: string, key: string, channel: string) {
    return this.use(
      reader,
      name,
      'read',
      async (scope) => ({ boardId: scope.space.id, grant: scope.grant, installation: scope.installation }),
      { key, channel }
    );
  }
  policy(reader: SpaceReader, name: string) {
    return this.use(reader, name, 'read', async ({ api, space }) => {
      const all = await nativeGrants(api);
      return {
        version: hash(JSON.stringify(all)),
        grants: all.map((g) => ({
          id: g.id,
          protected: foundingGrant(g, space) || g.principals.some((p) => p.kind === 'everyone'),
          principals: g.principals
            .map((p) => (p.kind === 'user' ? display('vercel:user:' + p.userId) : p.kind))
            .filter((p) => p !== 'space:' + space.id),
          can: g.can
        }))
      };
    });
  }
  async grants(reader: SpaceReader, name: string) {
    return (await this.policy(reader, name)).grants;
  }
  revoke(reader: SpaceReader, name: string, id: string, request: string, expected?: string) {
    if (!/^g\d+$/.test(id)) throw new Error('Use the grant ID shown in Access.');
    return this.use(reader, name, 'write', async (scope) => {
      const grants = await nativeGrants(scope.api);
      return this.mutation(scope, request, ['revoke', id], async (phase, prepare) => {
        if (phase === 'new' && expected && expected !== hash(JSON.stringify(grants)))
          throw new Error('Board grants changed. Open a fresh preview.');
        const target = grants.find((g) => g.id === id);
        if (!target && phase === 'new') throw denied();
        if (target) {
          if (target.principals.some((p) => p.kind === 'everyone') || foundingGrant(target, scope.space))
            throw new Error('This grant protects the private audience or the founding manager.');
          prepare();
          const principal =
            target.principals.length === 1 && target.principals[0]?.kind === 'user'
              ? target.principals[0].userId
              : undefined;
          const gen = principal && managedGeneration('vercel:user:' + principal);
          const watcher = gen ? this.watchers.get(gen) : null;
          if (
            watcher?.space === scope.space.id &&
            watcher.grantId === id &&
            sameGrant(target, watcherIdentity(watcher.gen), watcher.channel, ['read', 'post', 'label'])
          ) {
            await this.ruleManager(scope, watcher.channel);
            await this.check(reader, 'write');
            this.watchers.stop(watcher.gen, 'Channel grant withdrawn', scope.who.actor);
            await this.watcherApi(scope.authority, watcherIdentity(watcher.gen))('/watchers', { watch: {}, sync: [] });
          }
          const service = serviceGrant(target);
          if (service) {
            const installation = this.installations.get(scope.space.id, service.key);
            if (!installation || !sameGrant(target, service.actor, installation.channel, [...integrationRights]))
              throw denied();
            await this.ruleManager(scope, installation.channel);
            await this.check(reader, 'write');
            this.installations.rememberGrant(scope.space.id, service.key, target.id);
            await native(scope.authority, service.actor, '/watchers', { watch: {}, sync: [] });
          }
          await scope.api('/grants/' + id + '/revoke', {});
        }
        return { revoked: id };
      });
    });
  }
  schedules(reader: SpaceReader, name: string, channel: string, re?: string, all = false) {
    return this.use(reader, name, 'read', async ({ api }) => {
      await requireRead(api, channel);
      return scheduleList(api, channel, re, all);
    });
  }
  schedule(
    reader: SpaceReader,
    name: string,
    channel: string,
    re: string | undefined,
    draft: ScheduleDraft,
    request: string
  ) {
    return this.use(reader, name, 'write', async (scope) => {
      const rights = await requireRead(scope.api, channel);
      if (!rights.can.includes('post')) throw denied();
      if (re) await exactMessage(scope.api, channel, re);
      return this.mutation(
        scope,
        request,
        ['schedule', channel, re ?? '', JSON.stringify(draft)],
        async (phase, prepare, recovery) => {
          if (phase === 'prepared') {
            const prior = await recoverSchedule(scope.api, scope.who.actor, channel, recovery[2]!);
            if (prior) return prior;
          }
          if (Date.parse(draft.at) <= Date.now())
            throw Error('The previewed first send has passed. Choose a new time.');
          const before = await scheduleList(scope.api, channel, undefined, true);
          prepare(['schedule', channel, before.at(-1)?.id.slice(1) ?? '0']);
          const { schedule } = await scope.api<{ schedule: ScheduleView }>('/schedules', {
            ...draft,
            ...(re ? { re } : { channel })
          });
          return { id: schedule.id };
        }
      );
    });
  }
  cancelSchedule(reader: SpaceReader, name: string, channel: string, id: string) {
    return this.use(reader, name, 'write', async ({ api }) => {
      await requireRead(api, channel);
      if (!(await scheduleList(api, channel, undefined, true)).some((s) => s.id === id)) throw denied();
      return api<{ schedule: ScheduleView; canceled: boolean }>('/schedules/' + encodeURIComponent(id) + '/cancel', {});
    });
  }
  schemas(reader: SpaceReader, name: string) {
    return this.use(reader, name, 'read', ({ api }) => api<{ schemas: SchemaView[] }>('/schemas'));
  }
  wakeWatchers(space: string) {
    this.watchers.wake(space);
  }
  private watcherApi(authority: Authority, actor: string, check?: () => Promise<void>) {
    return async <T>(path: string, body?: unknown, profile?: string): Promise<T> => {
      if (check) await check();
      const headers = new Headers();
      if (profile) headers.set('x-board-profile', profile);
      if (body !== undefined) headers.set('content-type', 'application/json');
      const r = await authority.request(actor, path, {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const value = await r.json();
      if (!r.ok)
        throw new WatchRequestError(
          r.status,
          String(value.error?.code ?? 'unavailable'),
          path.split('?')[0]!,
          r.status === 422 && value.error?.code === 'dropped' && typeof value.error.message === 'string'
            ? value.error.message.slice(0, 512)
            : undefined
        );
      return value as T;
    };
  }
  private async requireWatcherManager(scope: Scoped, path: string) {
    const rights = await requireRead(scope.api, exact(path));
    if (!['manage', 'post', 'label'].every((r) => rights.can.includes(r as Rights))) throw denied();
  }
  private async managerPresent(authority: Authority, w: ManagedWatcher) {
    if (
      w.approver.startsWith('agent:') &&
      this.store.db
        .query<{ owner: string }, [string, string]>('SELECT owner FROM board_agents WHERE forum=? AND agent=?')
        .get(this.forum, w.approver.slice(6))?.owner !== w.member
    )
      return false;
    if (!(await this.board.postAccess(w.member, this.forum, 'write'))) return false;
    const api = this.watcherApi(authority, w.approver);
    try {
      const rights = await api<Explain>('/grants/explain?' + new URLSearchParams({ channel: w.channel }));
      return ['read', 'post', 'label', 'manage'].every((r) => rights.can.includes(r as Rights));
    } catch (e) {
      if (e instanceof WatchRequestError && [403, 404].includes(e.status)) return false;
      throw e;
    }
  }
  private async runWatcher(space: Space, authority: Authority, w: ManagedWatcher, pull: boolean) {
    const identity = watcherIdentity(w.gen),
      system = this.watcherApi(authority, 'space:' + space.id);
    const grants = (await system<{ grants: GrantView[] }>('/grants')).grants;
    const grant = grants.find((g) => sameGrant(g, identity, w.channel, ['read', 'post', 'label']));
    if (w.state !== 'stopping') {
      if (!(await this.managerPresent(authority, w))) this.watchers.stop(w.gen, 'Approving manager lost access');
      else if (w.grantId && grant?.id !== w.grantId) this.watchers.stop(w.gen, 'Watcher grant withdrawn');
      w = this.watchers.get(w.gen)!;
    }
    if (w.state === 'stopping') {
      if (grant) {
        await this.watcherApi(authority, identity)('/watchers', { watch: {}, sync: [] });
        const managers = [...new Set([w.stopper ?? w.approver, w.approver, 'space:' + space.id, space.owner])];
        for (const actor of managers) {
          try {
            await this.watcherApi(authority, actor)('/grants/' + grant.id + '/revoke', {});
            break;
          } catch (e) {
            if (!(e instanceof WatchRequestError) || e.status !== 403 || actor === managers.at(-1)) throw e;
          }
        }
      }
      this.watchers.stopped(w.gen);
      return 300000;
    }
    const verify = async () => {
      if (!(await this.managerPresent(authority, w))) throw Error('Watcher manager unavailable.');
    };
    const api = this.watcherApi(authority, identity, verify);
    if (w.state === 'installing') {
      const accepted =
        grant ??
        (
          await this.watcherApi(
            authority,
            w.approver,
            verify
          )<{ grant: GrantView }>('/grants', {
            principals: [user(identity)],
            can: { [w.channel]: ['read', 'post', 'label'] }
          })
        ).grant;
      this.watchers.setGrant(w.gen, accepted.id);
      const spec: WatchSpec = JSON.parse(w.spec);
      const tail = w.channel + (spec.label ? ' --label ' + spec.label : '');
      await api('/watchers', { watch: { [w.name]: { tail } }, sync: [] });
      this.watchers.activate(w.gen);
      return 0;
    }
    if (!pull) return 0;
    return this.watchers.deliver(
      w,
      api,
      () => this.board.spaceChanged(space.id),
      (m) =>
        this.watchers.parent(space.id, m, async (owner, key) => {
          try {
            return (
              await this.watcherApi(authority, watcherIdentity(owner.gen))<{ message: MessageView }>(
                '/posts/' + key,
                undefined,
                owner.name
              )
            ).message.id;
          } catch (e) {
            if (e instanceof WatchRequestError && e.status === 404) return null;
            throw e;
          }
        }),
      async (id) => {
        try {
          await exactMessage((path, body) => native(authority, identity, path, body), w.channel, id);
          return true;
        } catch (e) {
          if (e instanceof SpaceUnavailable) return false;
          throw e;
        }
      }
    );
  }
  private watchView(w: ManagedWatcher) {
    return {
      generation: w.gen,
      channel: w.channel,
      spec: JSON.parse(w.spec) as WatchSpec,
      state: w.state,
      owner: w.approver,
      grant: w.grantId,
      detail: w.detail
    };
  }
  listWatchers(reader: SpaceReader, name: string, path: string, before?: string) {
    return this.use(reader, name, 'read', async (scope) => {
      await this.ruleManager(scope, path);
      const page = this.watchers.list(scope.space.id, path, before);
      return { ...page, items: page.items.map((w) => this.watchView(w)) };
    });
  }
  inspectWatcher(reader: SpaceReader, name: string, path: string, gen: string, before?: string) {
    return this.use(reader, name, 'read', async (scope) => {
      await this.ruleManager(scope, path);
      const w = this.watchers.get(gen);
      if (!w || w.space !== scope.space.id || w.channel !== path) throw denied();
      const page = this.watchers.effects(gen, before);
      return {
        ...this.watchView(w),
        next: page.next,
        effects: page.items.map(
          ({
            matchId,
            cursor,
            source,
            sourceActor,
            eventKind,
            origin,
            parent,
            chain,
            effect,
            state,
            reason,
            acked,
            nativeId
          }) => ({
            match: matchId,
            cursor,
            source,
            sourceActor,
            event: eventKind,
            origin,
            parent,
            chain: JSON.parse(chain) as string[],
            effect,
            state,
            reason,
            acked: acked === 1,
            message: nativeId
          })
        )
      };
    });
  }
  previewWatcher(reader: SpaceReader, name: string, path: string, input: unknown) {
    return this.use(reader, name, 'read', async (scope) => {
      await this.requireWatcherManager(scope, path);
      const spec = watchSpec(input),
        previous = this.watchers.current(scope.space.id, path, spec.id);
      if (previous && previous.state !== 'stopped') throw Error('Stop the current watcher before replacing it.');
      const query = new URLSearchParams({ channel: path, last: '20', ...(spec.label ? { label: spec.label } : {}) });
      const { events } = await scope.api<{ events: { type: string; cursor: string; message?: MessageView }[] }>(
        '/events?' + query
      );
      return {
        expected: previous?.gen ?? '-',
        spec,
        sample: events
          .filter((e) => e.type === spec.event && e.message?.channel === path && !e.message.deleted)
          .map((e) => ({ cursor: e.cursor, source: e.message!.id, thread: e.message!.re ?? e.message!.id }))
      };
    });
  }
  installWatcher(reader: SpaceReader, name: string, path: string, input: unknown, expected: string, request: string) {
    return this.use(reader, name, 'write', async (scope) => {
      await this.requireWatcherManager(scope, path);
      const spec = watchSpec(input);
      await this.check(reader, 'write');
      const w = this.watchers.install(
        scope.space.id,
        path,
        spec,
        scope.who.member,
        scope.who.actor,
        digestRequest(request),
        expected
      );
      if (w.state === 'installing') await this.runWatcher(scope.space, scope.authority, w, false);
      return this.watchView(this.watchers.get(w.gen)!);
    });
  }
  stopWatcher(reader: SpaceReader, name: string, path: string, gen: string) {
    return this.use(reader, name, 'write', async (scope) => {
      await this.ruleManager(scope, path);
      const w = this.watchers.get(gen);
      if (!w || w.space !== scope.space.id || w.channel !== path) throw denied();
      await this.check(reader, 'write');
      this.watchers.stop(gen, 'Stopped by ' + scope.who.actor, scope.who.actor);
      const current = this.watchers.get(gen)!;
      if (current.state === 'stopping') await this.runWatcher(scope.space, scope.authority, current, false);
      return this.watchView(this.watchers.get(gen)!);
    });
  }
  remindWatcher(
    reader: SpaceReader,
    name: string,
    path: string,
    gen: string,
    delay: string,
    text: string,
    request: string
  ) {
    return this.use(reader, name, 'write', async (scope) => {
      await this.requireWatcherManager(scope, path);
      const w = this.watchers.get(gen);
      if (
        !w ||
        w.space !== scope.space.id ||
        w.channel !== path ||
        w.state !== 'active' ||
        !(await this.managerPresent(scope.authority, w))
      )
        throw denied();
      const grant = (await nativeGrants(this.watcherApi(scope.authority, 'space:' + scope.space.id))).find(
        (g) => g.id === w.grantId
      );
      if (!grant || !sameGrant(grant, watcherIdentity(gen), path, ['read', 'post', 'label'])) throw denied();
      const api = this.watcherApi(scope.authority, watcherIdentity(gen), async () => {
        await this.check(reader, 'write');
      });
      if ((JSON.parse(w.spec) as WatchSpec).event !== 'message.posted')
        throw Error('Only a message.posted watcher responds to reminders.');
      return this.watchers.remind(w, scope.who.actor, digestRequest(request), text, delay, api);
    });
  }
  private async ruleManager(scope: Scoped, path: string) {
    const rights = await requireRead(scope.api, exact(path));
    if (!rights.can.includes('manage')) throw denied();
  }
  rules(reader: SpaceReader, name: string, path: string) {
    return this.use(reader, name, 'read', async (scope) => {
      await this.ruleManager(scope, path);
      return {
        ...this.postingRules.current(scope.space.id, path),
        history: this.postingRules.history(scope.space.id, path)
      };
    });
  }
  previewRule(reader: SpaceReader, name: string, path: string, input: unknown) {
    return this.use(reader, name, 'read', async (scope) => {
      await this.ruleManager(scope, path);
      const change = postingRule(input);
      const preview = this.postingRules.preview(scope.space.id, path, change);
      const source = change.action === 'remove' || change.source === 'all' ? 'api' : change.source;
      const page = await scope.api<{ messages: MessageView[] }>(
        '/messages?' + new URLSearchParams({ channel: path, limit: '20' })
      );
      const samples = page.messages
        .filter((m) => !m.deleted && m.channel === path)
        .map((m) => {
          const result = evaluateRules(preview.rules, source, 'post', m.text, !!m.attachments?.length);
          return {
            id: m.id,
            matched: result.matched,
            rejected: !!result.rejection,
            normalized: result.text !== m.text,
            labels: result.labels
          };
        });
      return { ...preview, source, samples };
    });
  }
  testRules(
    reader: SpaceReader,
    name: string,
    path: string,
    source: string,
    kind: string,
    text: string,
    proposed?: unknown,
    expected?: number
  ) {
    return this.use(reader, name, 'read', async (scope) => {
      await this.ruleManager(scope, path);
      if ((kind !== 'post' && kind !== 'edit') || !text.trim() || text.length > 4000)
        throw Error('Supply post or edit and 1–4000 characters.');
      const current =
        proposed === undefined
          ? this.postingRules.current(scope.space.id, path)
          : this.postingRules.preview(scope.space.id, path, postingRule(proposed));
      if (expected !== undefined && current.version !== expected)
        throw Error('The posting rules changed. Open a fresh preview.');
      return evaluateRules(current.rules, ruleSource(source), kind, text);
    });
  }
  applyRule(reader: SpaceReader, name: string, path: string, version: number, input: unknown, request: string) {
    return this.use(reader, name, 'write', async (scope) => {
      await this.ruleManager(scope, path);
      await this.check(reader, 'write');
      return this.postingRules.apply(
        scope.space.id,
        path,
        scope.who.actor,
        digestRequest(request),
        version,
        postingRule(input)
      );
    });
  }
  schema(reader: SpaceReader, name: string, id: string) {
    return this.use(reader, name, 'read', ({ api }) =>
      api<{ schema: SchemaView }>('/schemas/' + encodeURIComponent(id))
    );
  }
  registerSchema(reader: SpaceReader, name: string, definition: unknown) {
    // Native schema versions are immutable. An identical retry reads the same schema; a conflict is rejected.
    return this.use(reader, name, 'write', ({ api }) =>
      api<{ schema: SchemaView; created: boolean }>('/schemas', definition)
    );
  }
  command(reader: SpaceReader, args: string[], request: string, cursor?: string) {
    const [verb, name, path, value, rights] = args;
    if (verb === 'list' && args.length === 1) return this.list(reader, cursor);
    if (name && args.length === 2) {
      if (verb === 'create') return this.create(reader, name);
      if (verb === 'info') return this.info(reader, name);
      if (verb === 'grants') return this.grants(reader, name);
      if (verb === 'schemas') return this.schemas(reader, name);
    }
    if (verb === 'channels' && name && args.length <= 3) return this.channels(reader, name, path, cursor);
    if (name && path) {
      if (verb === 'watchers' && args.length === 3) return this.listWatchers(reader, name, path, cursor);
      if (verb === 'watcher' && args.length === 4) return this.inspectWatcher(reader, name, path, value!, cursor);
      if (verb === 'preview-watcher' && args.length === 4)
        return this.previewWatcher(reader, name, path, JSON.parse(value!));
      if (verb === 'install-watcher' && args.length === 5)
        return this.installWatcher(reader, name, path, JSON.parse(rights!), value!, request);
      if (verb === 'stop-watcher' && args.length === 4) return this.stopWatcher(reader, name, path, value!);
      if (verb === 'remind-watcher' && args.length === 6)
        return this.remindWatcher(reader, name, path, value!, rights!, args[5]!, request);
      if (verb === 'rules' && args.length === 3) return this.rules(reader, name, path);
      if (verb === 'preview-rule' && args.length === 4) return this.previewRule(reader, name, path, JSON.parse(value!));
      if (verb === 'apply-rule' && args.length === 5)
        return this.applyRule(reader, name, path, Number(value), JSON.parse(rights!), request);
      if (verb === 'test-rules' && args.length === 6)
        return this.testRules(reader, name, path, value!, rights!, args[5]!);
      if (verb === 'schedules' && args.length >= 3 && args.length <= 5) {
        if (value && !['pending', 'all'].includes(value)) throw Error('Choose pending or all for schedules.');
        return this.schedules(reader, name, path, rights, value === 'all');
      }
      if (verb === 'cancel-schedule' && args.length === 4) return this.cancelSchedule(reader, name, path, value!);
      if (verb === 'integrations' && args.length === 3) return this.integrationStatus(reader, name, path);
      if (verb === 'integration-access' && args.length === 4) return this.integrationAccess(reader, name, value!, path);
      if (verb === 'install' && args.length === 7)
        return this.install(
          reader,
          name,
          { channel: path, key: value!, platform: rights!, agent: args[5]!, destination: args[6]! },
          request
        );
      if (verb === 'schema' && args.length === 3) return this.schema(reader, name, path);
      if (verb === 'register-schema' && args.length === 3) return this.registerSchema(reader, name, JSON.parse(path));
      if (verb === 'message' && args.length === 4) return this.message(reader, name, path, value!);
      if (verb === 'history' && args.length === 3) return this.history(reader, name, path, cursor);
      if (verb === 'access' && args.length === 3) return this.explain(reader, name, path);
      if (verb === 'revoke' && args.length === 3) return this.revoke(reader, name, path, request);
      if (verb === 'channel' && (args.length === 3 || (args.length === 4 && value === 'private')))
        return this.channel(reader, name, path, value === 'private', request);
      if (verb === 'post' && args.length === 4) return this.post(reader, name, path, value!, request);
      if (verb === 'grant' && args.length === 5) return this.grant(reader, name, path, value!, rights!, request);
    }
    throw new Error(
      'Use space list, info BOARD, channels BOARD [PREFIX], channel BOARD PATH [private], history BOARD PATH, message BOARD PATH ID, post BOARD PATH TEXT, schedules BOARD PATH [pending|all] [MESSAGE], cancel-schedule BOARD PATH ID, watchers BOARD PATH, watcher BOARD PATH GENERATION, preview-watcher BOARD PATH JSON, install-watcher BOARD PATH EXPECTED JSON, stop-watcher BOARD PATH GENERATION, remind-watcher BOARD PATH GENERATION DELAY TEXT, rules BOARD PATH, preview-rule BOARD PATH RULE_JSON, test-rules BOARD PATH SOURCE post|edit TEXT, apply-rule BOARD PATH REVISION RULE_JSON, schemas BOARD, schema BOARD NAME@VERSION, register-schema BOARD JSON, access BOARD PATH, grants BOARD, grant BOARD PATTERN PRINCIPAL RIGHTS, or revoke BOARD GRANT.'
    );
  }
  async close() {
    this.closed = true;
    await this.watchers.close();
    await this.timers.close();
    await Promise.all(this.queues.values());
  }
}
