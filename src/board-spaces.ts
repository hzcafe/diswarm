import { cursorPage } from './pagination.js';
import { addColumns } from './sqlite-columns.js';
import { KeyedQueue } from './keyed-queue.js';
import { z } from 'zod';
import { commandRoute } from './validation.js';
import { sha256Hex, sha256Json } from './digest.js';
import { LinearProjection } from './board-linear-events.js';
import { LinearMirrors, type MirrorBinding } from './board-linear-mirror.js';
import { readLinearSource, type LinearRequest, type LinearSource } from './board-linear.js';
import { displayHeader, displayProfile, type DisplayProfile } from './board-display-profile.js';
import { ProfileActivity, profileActor } from './board-profiles.js';
import type { EnrollmentRole } from './board-agent-access.js';
import type { StartingChannel } from './board-enrollment-invites.js';
import { groupChoices, mentionCandidates, mentionGroups, pickerQuery, visibleRecipients, type ChannelDirectory, type MentionOption } from './board-mention-picker.js';
import { settleTypedMentions, unresolvedTypedNames } from './board-typed-mentions.js';
import { channelReferences, resolveReferences, uniqueDestination, type Destination } from './board-references.js';
import { ChannelReads, type ReadCapture, type ReadScope } from './board-channel-reads.js';
import { ChannelMentions } from './board-channel-mentions.js';
import { activityMentions } from './board-activity.js';
import { ChannelMembers, type ChannelMember } from './board-channel-members.js';
import { ChannelArchives, archivedMessage } from './board-channel-archive.js';
import { personalChannels, type LayoutEdit } from './board-channel-groups.js';
import { ChannelAnalytics } from './board-channel-analytics.js';
import { checkAnalyticsWindow } from './board-analytics-window.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { channelMessagePages, exportChannel, exportMessages, exportReactionTimes } from './board-channel-export.js';
import { HttpError } from '@vercel/board';
import type { ChannelView, GrantView, Mentioned, MessageView, ScheduleView, SchemaView } from '@vercel/board';
import { BoardGuests, type GuestAction, type GuestPanel } from './board-guests.js';
import { openBoardAuthority, boardPrincipal, boardUserId, decodeBoardActor, type BoardAuthority } from './board-authority.js';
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
import { BoardChannelHistory } from './board-channel-history.js';
import { bundleCounts, bundleDirectory, readBundle, readBundleManifest } from './msgboard-bundle.js';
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

const spaceUsage = 'Use space list, info BOARD, unread BOARD [PATH [MESSAGE]], mark-read BOARD RECEIPT, follow-thread|mute-thread BOARD PATH MESSAGE, mentions BOARD [PATH], read-mention BOARD PATH ID REVISION, members BOARD PATH [all|humans|agents|myagents], member-add|member-remove BOARD PATH PRINCIPAL [REVISION], channel-info BOARD PATH, archive|reopen BOARD PATH REVISION, channels BOARD [PREFIX], channel BOARD PATH [private], history BOARD PATH, message BOARD PATH ID, post BOARD PATH TEXT, schedules BOARD PATH [pending|all] [MESSAGE], cancel-schedule BOARD PATH ID, watchers BOARD PATH, watcher BOARD PATH GENERATION, preview-watcher BOARD PATH JSON, install-watcher BOARD PATH EXPECTED JSON, stop-watcher BOARD PATH GENERATION, remind-watcher BOARD PATH GENERATION DELAY TEXT, rules BOARD PATH, preview-rule BOARD PATH RULE_JSON, test-rules BOARD PATH SOURCE post|edit TEXT, apply-rule BOARD PATH REVISION RULE_JSON, schemas BOARD, schema BOARD NAME@VERSION, register-schema BOARD JSON, access BOARD PATH, grants BOARD, grant BOARD PATTERN PRINCIPAL RIGHTS, or revoke BOARD GRANT.';
export type SpaceReader = { member: string; context?: string; credential?: never } | { credential: string; member?: never };
// Minted only by the host after a verified webhook selects an approved installation.
type ServiceReader = {installationAgent:string; credential?:never; member?:never; context?:never};
type CheckedReader = SpaceReader | ServiceReader;
type Space = { id: string; name: string; owner: string; ready: number };
type Who = { actor: string; member: string; version: number; role: 'member' | EnrollmentRole };
type Mode = 'read' | 'write';
// Only the Discord autocomplete handler can supply live effective permissions for this request.
type PickerInteraction = {signal:AbortSignal; member:string; forum:string; verifiedRead:boolean};
type Rights = 'read' | 'post' | 'react' | 'label' | 'manage' | 'sync';
type GrantRequest = ['grant', pattern: string, target: string, ...Rights[]];
type PostRequest = ['post', path: string, text: string, ...profile: string[]] |
  ['mention' | 'reply', path: string, target: string, text: string, ...profile: string[]];
type SpaceWrite = PostRequest | GrantRequest | ['channel', string, 'true' | 'false'] | ['revoke', string] |
  ['schedule', channel: string, replyTo: string, draft: string];
type Prepared<R extends SpaceWrite> = R extends PostRequest ? ['post', id: string] :
  R extends ['schedule', ...string[]] ? ['schedule', channel: string, after: string] : R;
type Explain = { channel: string; pattern: string | null; can: Rights[] };
type Me = { actor: string; can: Record<string, Rights[]> };
type NativeRequest = <T>(path: string, body?: unknown) => Promise<T>;
type Scoped = {
  authority: BoardAuthority;
  space: Space;
  who: Who;
  me: Me;
  api: <T>(path: string, body?: unknown, profile?: DisplayProfile) => Promise<T>;
  service?: { actor: string; installation: Installation; grant: string };
};
export class SpaceUnavailable extends Error {
  constructor() {
    super('This Board or channel is unavailable.');
  }
}
const denied = () => new SpaceUnavailable();
const user = (actor: string) => ({ kind: 'user' as const, userId: boardUserId(actor) });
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
const display = (principal: string) => decodeBoardActor(principal) ?? principal;
function digestRequest(request: string) {
  if (!request || request.length > 200) throw new Error('Supply a request ID of up to 200 characters.');
  return sha256Hex(request);
}
function nativeRequest(body?: unknown, profile?: string): RequestInit {
  const headers = new Headers();
  if (profile) headers.set('x-board-profile', profile);
  if (body === undefined) return { method: 'GET', headers };
  headers.set('content-type', 'application/json');
  return { method: 'POST', headers, body: JSON.stringify(body) };
}
async function native<T>(mount: BoardAuthority, actor: string, path: string, body?: unknown, profile?: DisplayProfile): Promise<T> {
  const response = await mount.request(actor, path, nativeRequest(body, profile && displayHeader(profile)));
  const result = await response.json();
  if (!response.ok) {
    if ([401, 403, 404].includes(response.status)) throw denied();
    if (response.status === 422 && ['dropped','recipient_unavailable'].includes(result.error?.code)) throw Error(result.error.message);
    throw new Error('Board rejected the request (' + (result.error?.code ?? response.status) + ').');
  }
  return result as T;
}
const nativeGrants = (api: NativeRequest) => api<{ grants: GrantView[] }>('/grants').then((r) => r.grants);
function sameGrant(grant: GrantView, actor: string, pattern: string, can: readonly Rights[] | 'all') {
  const principal = grant.principals[0];
  if (
    grant.principals.length !== 1 ||
    principal?.kind !== 'user' ||
    principal.userId !== boardUserId(actor) ||
    Object.keys(grant.can).length !== 1
  )
    return false;
  const saved = grant.can[pattern];
  return can === 'all'
    ? saved === 'all'
    : Array.isArray(saved) && saved.length === can.length && can.every((r) => saved.includes(r));
}
function privateChannelGrants(grants: GrantView[], actor: string, pattern: string) {
  return grants.some(g => sameGrant(g, actor, pattern, 'all')) && grants.some(g =>
    g.principals.length === 1 && g.principals[0]?.kind === 'everyone' &&
    Array.isArray(g.can[pattern]) && g.can[pattern].length === 0);
}
function checkGrantPreview(prepared: Prepared<SpaceWrite> | undefined, expected: string | undefined, grants: GrantView[]) {
  if (!prepared && expected && expected !== sha256Json(grants))
    throw new Error('Board grants changed. Open a fresh preview.');
}
async function createUserGrant(api: NativeRequest, target: string, pattern: string, can: readonly Rights[]) {
  const result = await api<{ grant: GrantView }>('/grants', { principals: [user(target)], can: { [pattern]: can } });
  return result.grant;
}
function foundingGrant(g: GrantView, space: Space) {
  return (
    g.principals.length === 2 &&
    g.can['*'] === 'all' &&
    [space.owner, 'space:' + space.id].every((a) =>
      g.principals.some((p) => p.kind === 'user' && p.userId === boardUserId(a))
    )
  );
}
const watcherManagerRights = ['manage', 'post', 'label'] as const;
const watcherRights = ['read', 'post', 'label'] as const;
function hasChannelRights(granted: readonly Rights[], additional: readonly Rights[]) {
  return granted.includes('read') && additional.every(right => granted.includes(right));
}
function cachedPermission(check: (key: string) => Promise<boolean>) {
  const results = new Map<string, Promise<boolean>>();
  return (key: string) => {
    const saved = results.get(key);
    if (saved) return saved;
    const pending = check(key);
    results.set(key, pending);
    return pending;
  };
}
async function readable(check: () => Promise<boolean>) {
  try { return await check(); }
  catch (error) {
    if (error instanceof SpaceUnavailable) return false;
    throw error;
  }
}
async function channelAccess(api: Scoped['api'], path: string, ...additional: Rights[]) {
  const rights = await api<Explain>('/grants/explain?' + new URLSearchParams({ channel: exact(path) }));
  if (!hasChannelRights(rights.can, additional)) throw denied();
  return { channel: rights.channel, pattern: rights.pattern, can: rights.can };
}
// The local authority uses decimal log positions. Its thread endpoint returns the root even when given a reply.
async function exactMessage(api: NativeRequest, path: string | undefined, id: string, includeRemoved = false) {
  if (path !== undefined) await channelAccess(api, path);
  if (!/^[1-9][0-9]{0,14}$/.test(id)) throw denied();
  // A direct native read catches the projection up to this ID on a newly reopened store.
  const thread = await api<{ message: MessageView; replies: MessageView[] }>('/messages/' + id + '?limit=1');
  if (path === undefined) {
    path = thread.message.channel;
    await channelAccess(api, path);
  } else if (thread.message.channel !== path) throw denied();
  let message = [thread.message, ...thread.replies].find((m) => m.id === id);
  if (!message) {
    const query = new URLSearchParams({ channel: path, after: String(Number(id) - 1), limit: '1' });
    message = (await api<{ messages: MessageView[] }>('/messages?' + query)).messages[0];
  }
  if (message?.id !== id || message.channel !== path || (message.deleted && !includeRemoved)) throw denied();
  return message;
}
async function* channelPages(api: NativeRequest, options: { prefix?: string; limit?: string; signal?: AbortSignal } = {}) {
  const query = new URLSearchParams();
  if (options.prefix !== undefined) query.set('prefix', options.prefix);
  query.set('limit', options.limit ?? '100');
  for (;;) {
    options.signal?.throwIfAborted();
    const page = await api<{ channels: ChannelView[]; next: string | null }>('/channels?' + query);
    yield page.channels;
    if (!page.next) return;
    if (query.get('after') === page.next) throw Error('The channel cursor stopped advancing.');
    query.set('after', page.next);
  }
}
async function readableChannels(api: NativeRequest) {
  const readable = new Set<string>();
  for await (const channels of channelPages(api)) {
    for (const { path } of channels) readable.add(path);
  }
  return readable;
}
async function occupied(api: NativeRequest, path: string, descendants = false) {
  for await (const channels of channelPages(api, { prefix: path.slice(0, 501), limit: '64' })) {
    if (channels.some(c => c.path === path || (descendants && c.path.startsWith(path + '/')))) return true;
  }
  return false;
}
async function existingChannel(api: NativeRequest, path: string) {
  const rights = await channelAccess(api, path);
  if (!(await occupied(api, path))) throw denied();
  return rights;
}
function requireSameReader(before: Who, after: Who) {
  if (after.actor !== before.actor || after.version !== before.version) throw denied();
}
export class BoardSpaces {
  private readonly forum: string;
  private readonly guests: BoardGuests;
  private readonly imported: BoardChannelHistory;
  private readonly installations: BoardInstallations;
  private readonly timers: BoardScheduleTimers;
  private readonly watchers: BoardWatchers;
  private readonly postingRules: BoardPostingRules;
  private readonly readPositions: ChannelReads;
  private readonly mentionRecords: ChannelMentions;
  private readonly pickedWrites = new WeakMap<BoardAuthority,{path:string;actor:string;target:string}>();
  private readonly participants: ChannelMembers;
  private readonly archives: ChannelArchives;
  private queues = new KeyedQueue();
  private operations = {read:{active:0,queued:0},write:{active:0,queued:0},maintenance:{active:0,queued:0}};
  queueStatus() {
    return {read:{...this.operations.read},write:{...this.operations.write},maintenance:{...this.operations.maintenance}};
  }
  readonly linearMirrors?: LinearMirrors;
  private closed = false;
  private policyEpoch = new Map<string, number>();
  constructor(
    private store: Store,
    private board: BoardService,
    private dir: string,
    private operators: readonly string[],
    private allowedPeople: readonly string[] = [],
    private linearSources: readonly LinearSource[] = [],
    private linearHTTP?: LinearRequest,
    linearPort=9187
  ) {
    this.forum = board.tasks.forum;
    this.guests = new BoardGuests(store,this.forum);
    this.imported = new BoardChannelHistory(store, dir, this.forum);
    this.installations = new BoardInstallations(store);
    this.postingRules = new BoardPostingRules(store);
    this.readPositions = new ChannelReads(store);
    this.mentionRecords = new ChannelMentions(store);
    this.participants = new ChannelMembers(store);
    this.archives = new ChannelArchives(store);
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS board_spaces(forum TEXT NOT NULL,name TEXT NOT NULL,id TEXT NOT NULL UNIQUE,owner TEXT NOT NULL,
      ready INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(forum,name));
    CREATE TABLE IF NOT EXISTS board_space_requests(space TEXT,actor TEXT,request TEXT,digest TEXT NOT NULL,phase TEXT NOT NULL DEFAULT 'new',result TEXT,
      PRIMARY KEY(space,actor,request));
    CREATE TABLE IF NOT EXISTS board_space_uploads(space TEXT NOT NULL,id TEXT NOT NULL,channel TEXT NOT NULL,PRIMARY KEY(space,id));
    CREATE TABLE IF NOT EXISTS board_channel_layouts(space TEXT NOT NULL,member TEXT NOT NULL,version INTEGER NOT NULL,
      data TEXT NOT NULL,request TEXT NOT NULL,operation TEXT NOT NULL,PRIMARY KEY(space,member));
    CREATE TABLE IF NOT EXISTS board_transfer_channels(id INTEGER PRIMARY KEY,space TEXT NOT NULL,path TEXT NOT NULL,UNIQUE(space,path));
    CREATE INDEX IF NOT EXISTS board_space_unfinished ON board_space_requests(space) WHERE result IS NULL AND phase NOT IN ('new','superseded');`);
    addColumns(store.db, 'board_space_uploads', { actor: 'TEXT', created: 'REAL' });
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
    if (linearSources.some(s=>s.webhookSecretEnv)) {
      const projection = new LinearProjection(store);
      this.linearMirrors = new LinearMirrors(store,this.forum,linearSources,{
        known:(source,job,issue,comment)=>projection.known(job.space,source,issue,comment),
        authorize:(source,binding)=>this.useMirror(source,binding,async scope=>this.mirrorAudience(scope)),
        apply:(source,job,event,view)=>this.useMirror(source,job,async scope=>{
          if(!this.linearMirrors?.matches(source,job)||this.mirrorAudience(scope)!==job.audience)throw denied();
          await this.settle(scope,'');
          const {watchers} = await scope.api<{watchers:{owner:string;watch:Record<string,unknown>;sync:{key:string;platform:string}[]}[]}>('/watchers');
          const registered = watchers.find(w=>w.owner===boardPrincipal(scope.who.actor));
          if(!registered?.sync.some(s=>s.key===source.installation&&s.platform==='linear'))
            await scope.api('/watchers',{watch:registered?.watch??{},sync:[{key:source.installation,platform:'linear'}]});
          await projection.apply(scope.space.id,source,event,view,scope.api,id=>exactMessage(scope.api,source.channel,id,true));
        })
      },linearHTTP);
      this.linearMirrors.listen(linearPort);
    }
  }
  private who(reader: CheckedReader): Who {
    if (this.closed) throw denied();
    if (reader.member) {
      const state = this.board.memberAccess.status(reader.member);
      if (state.suspended) throw denied();
      return { actor: 'discord:' + reader.member, member: reader.member, version: state.version, role: 'member' };
    }
    if ('installationAgent' in reader) {
      const agent = this.board.agentAccess.enabledWorker(reader.installationAgent);
      if(!agent)throw denied();
      return { actor: 'agent:' + reader.installationAgent, member: agent.owner, version: agent.accessVersion, role: 'worker' };
    }
    const enrollment = this.board.agentAccess.enrollment(reader.credential!);
    if (!enrollment) throw denied();
    return { actor: 'agent:' + enrollment.agent, member: enrollment.owner, version: enrollment.accessVersion, role: enrollment.role };
  }
  private async requirePostRead(member: string, post?: string) {
    if (post && post !== this.forum && !(await this.board.postAccess(member, post, 'read'))) throw denied();
  }
  private async check(reader: CheckedReader, mode: Mode) {
    const before = this.who(reader);
    if (before.role === 'reader' && mode === 'write') throw denied();
    if (!(await this.board.postAccess(before.member, this.forum, mode))) throw denied();
    if (reader.member && reader.context && reader.context !== this.forum &&
        !(await this.board.postAccess(reader.member, reader.context, 'read'))) throw denied();
    const after = this.who(reader);
    requireSameReader(before, after);
    if (after.member !== before.member) throw denied();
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
  private async serial<T>(name: string, work: () => Promise<T>, kind:Mode|'maintenance'='maintenance'): Promise<T> {
    if (this.closed) throw denied();
    const count=this.operations[kind];
    count.queued++;
    return this.queues.run(name, async () => {
      count.queued--;
      count.active++;
      try { return await work(); } finally { count.active--; }
    });
  }
  private async mount<T>(space: Space, work: (authority: BoardAuthority) => Promise<T>, recoverSchedules = false, readerActor?: string) {
    const guestCan = this.guests.policy(space.id);
    const authority: BoardAuthority = await openBoardAuthority(
      this.nativeDir(space.id),
      {
        recoverSchedules, readerActor, guestCan,
        mentionAudience: (channel,text,principal)=>this.captureMentions(space,authority,channel,text,display(principal)),
        settleChannelMentions: (path, text, native) => settleTypedMentions(text, native, {
          ...this.channelDirectory(space, authority, path),
          syncMembers: () => this.participants.sync(space.id, this.nativeDir(space.id))
        }),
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
          if (actor.startsWith('discord:')) {
            const member = actor.slice(8);
            return !!member && !!(await this.board.postAccess(member, this.forum, 'write'));
          }
          const installed = actor.startsWith('integration:');
          const agentId = () => installed ? this.installations.get(space.id, actor.split(':')[1]!)?.agent :
            actor.startsWith('agent:') ? actor.slice(6) : undefined;
          const initial = agentId();
          if (!initial || (installed && guestCan?.('agent:' + initial))) return false;
          const member = this.board.agentAccess.enabledWorker(initial)?.owner;
          if (!member || !(await this.board.postAccess(member, this.forum, 'write'))) return false;
          const agent = agentId();
          return !!agent && this.board.decisions.ownsAgent(member,agent);
        }
      },
      [...this.archives.middleware(space.id), ...this.postingRules.middleware(space.id)]
    );
    try {
      return await work(authority);
    } finally {
      await authority.close();
    }
  }
  private async sealed(space: Space, authority: BoardAuthority) {
    const { grants } = await native<{ grants: GrantView[] }>(authority, space.owner, '/grants');
    if (grants.some((g) => ['g1', 'g2', 'g3'].includes(g.id)) || !grants.some((g) => foundingGrant(g, space)))
      throw new Error('The named Board authority failed its grant check. Restore its original storage.');
  }
  private async startingRights(scope: Scoped, path: string) {
    const { can } = await existingChannel(scope.api, path);
    const manager = can.includes('manage'),
      inherited = this.guests.isGuest(scope.space.id, scope.who.actor);
    return {
      board: scope.space.name,
      space: scope.space.id,
      path,
      manager,
      canInvite: manager || inherited,
      canWrite:
        (manager || (inherited && can.includes('post'))) && !this.archives.state(scope.space.id, path).archived
    };
  }
  startingChannel(member: string, name: string, path: string) {
    return this.use({ member }, name, 'read', (scope) => this.startingRights(scope, path));
  }
  async visibleStartingChannels(member: string, channels: StartingChannel[]) {
    const seen: { channel: StartingChannel; epoch: number }[] = [];
    for (const channel of channels) {
      try {
        const found = await this.use({ member }, channel.board, 'read', async (scope) => {
          if (scope.space.id !== channel.space) throw denied();
          await existingChannel(scope.api, channel.path);
          return { channel, epoch: this.policyEpoch.get(channel.space) ?? 0 };
        });
        seen.push(found);
      } catch (error) {
        if (!(error instanceof SpaceUnavailable)) throw error;
      }
    }
    await this.check({ member }, 'read');
    if (seen.some(({ channel, epoch }) => (this.policyEpoch.get(channel.space) ?? 0) !== epoch)) throw denied();
    return seen.map((s) => s.channel);
  }
  async withStartingChannels<T>(
    member: string,
    channels: StartingChannel[],
    commit: (grant: (agent: string) => void) => T
  ): Promise<T> {
    // Each authority is locked in name order and held through the transaction that creates the identity,
    // guest grants and use receipt. Name order keeps two enrollments from waiting on each other.
    const groups = Map.groupBy(channels, channel => boardName(channel.board));
    const names = [...groups.keys()].sort();
    const checked: {
      name: string;
      space: string;
      channels: { path: string; writing: boolean; manager: boolean }[];
    }[] = [];
    const lock = async (index: number): Promise<T> => {
      const name = names[index];
      if (name === undefined) {
        await this.check({ member }, 'write');
        let applied = false;
        const result = commit((agent) => {
          for (const group of checked) this.guests.enroll(group.space, group.name, member, agent, group.channels);
          applied = true;
        });
        if (applied)
          for (const group of checked) {
            this.policyEpoch.set(group.space, (this.policyEpoch.get(group.space) ?? 0) + 1);
            this.board.spaceChanged(group.space);
          }
        return result;
      }
      return this.use({ member }, name, 'write', async (scope) => {
        const rights = [];
        for (const channel of groups.get(name)!) {
          if (scope.space.id !== channel.space || scope.space.name !== channel.board) throw denied();
          const current = await this.startingRights(scope, channel.path);
          if (!current.canInvite || (channel.writing && !current.canWrite)) throw denied();
          rights.push({ path: channel.path, writing: channel.writing, manager: current.manager });
        }
        checked.push({ name, space: scope.space.id, channels: rights });
        return lock(index + 1);
      });
    };
    return lock(0);
  }
  guestAccess(member:string,input:string,target:string,action?:GuestAction,path='',confirmation?:{panel:GuestPanel;request:string}) {
    const name = boardName(input);
    return this.use({member},name,action?'write':'read',async scope=>{
      const {who,space,api}=scope;
      let manager=scope.me.can['*']?.includes('manage') === true;
      const owner=this.guests.owner(target);
      const ownAgent=target.startsWith('agent:') && owner===member;
      if(!owner || (!manager && !ownAgent && who.actor!==target)) throw denied();
      if(!action)return {view:this.guests.view(space.id,target)};
      if(space.owner===target || !this.allowedPeople.includes(owner))throw denied();
      if(path){
        exact(path);
        const rights = await channelAccess(api,path);
        if(manager && !rights.can.includes('manage'))throw denied();
        if(ownAgent && rights.can.includes('manage') && ['invite-read','invite-write','withdraw'].includes(action))manager=true;
        if(!(await occupied(api,path)))throw denied();
      }
      if(!manager && !(ownAgent && this.guests.isGuest(space.id,who.actor)))throw denied();
      await this.check({member},'write');
      if(confirmation) {
        const p=confirmation.panel;
        if(p.space!==space.id || p.name!==name || p.target!==target || p.action!==action || p.path!==path)throw denied();
        this.guests.apply(p,who.actor,confirmation.request,manager);
        this.policyEpoch.set(space.id,(this.policyEpoch.get(space.id)??0)+1);
        this.board.spaceChanged(space.id);
        return {view:this.guests.view(space.id,target)};
      }
      const revision=this.guests.validate(space.id,who.actor,target,action,path,manager);
      const panel:GuestPanel={kind:'guestAccess',name,space:space.id,target,action,path,revision};
      return {view:this.guests.view(space.id,target),panel};
    });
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
    },'write');
  }
  private async activeIntegration(authority: BoardAuthority, space: Space, binding: IntegrationBinding) {
    const spec = this.installations.get(space.id, binding.key);
    if (!spec || spec.channel !== binding.channel) throw denied();
    const { grants } = await native<{ grants: GrantView[] }>(authority, 'space:' + space.id, '/grants');
    const matching = grants.filter((g) => serviceGrant(g)?.key === spec.key);
    const g = matching[0],
      actor = g && serviceGrant(g)?.actor;
    if (
      matching.length !== 1 ||
      !g ||
      !actor ||
      (binding.grant !== undefined && binding.grant !== g.id) ||
      !sameGrant(g, actor, spec.channel, integrationRights)
    )
      throw denied();
    return { actor, installation: spec, grant: g.id };
  }
  private useChannel<T>(
    reader: SpaceReader, name: string, path: string, mode: Mode,
    rights: readonly Rights[], work: (scope: Scoped) => T | Promise<T>
  ) {
    return this.use(reader, name, mode, async scope => {
      await channelAccess(scope.api, path, ...rights);
      return work(scope);
    });
  }
  private verifiedPickerMember(reader: CheckedReader, interaction?: PickerInteraction) {
    if (interaction?.verifiedRead && interaction.forum === this.forum && reader.member === interaction.member) return interaction.member;
  }
  private use<T>(
    reader: CheckedReader,
    input: string,
    mode: Mode,
    work: (scope: Scoped) => Promise<T>,
    binding?: IntegrationBinding,
    interaction?:PickerInteraction
  ) {
    if('installationAgent' in reader && !binding)throw denied();
    const name = boardName(input);
    const readAccess = (needed: Mode) => {
      interaction?.signal.throwIfAborted();
      if (needed === 'read' && this.verifiedPickerMember(reader, interaction) !== undefined) return this.who(reader);
      return this.check(reader, needed);
    };
    return this.serial(name, async () => {
      const who = await readAccess(mode),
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
        if (binding && (who.role === 'reader' || this.guests.isGuest(space.id,who.actor))) throw denied();
        const service = binding && (await this.activeIntegration(authority, space, binding));
        if (service && who.actor !== 'agent:' + service.installation.agent) throw denied();
        const actor = service?.actor ?? who.actor;
        const api = async <R>(path: string, body?: unknown, profile?: DisplayProfile) => {
          const current = body === undefined ? this.who(reader) : await this.check(reader, 'write');
          requireSameReader(who, current);
          try {
            return await native<R>(authority, actor, path, body, profile);
          } finally {
            if (body !== undefined) this.board.spaceChanged(space.id);
          }
        };
        const me = await api<Me>('/me');
        if (!Object.values(me.can).some((perms) => perms.includes('read'))) throw denied();
        if (who.role !== 'reader') this.readPositions.enroll(space.id, actor, this.nativeDir(space.id));
        return work({ space, who: { ...who, actor }, api, me, authority, service });
      }, false, who.role === 'reader' ? who.actor : undefined);
      requireSameReader(who, await readAccess('read'));
      return result;
    },mode);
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
        await channelAccess(scope.api, channel);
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
        if (scope.service) {
          const denial = integrationPolicy(scope.service.installation, route, data ?? null);
          if (denial) return Response.json({ error: { code: 'forbidden', message: denial } }, { status: 403 });
        }
        const staged = this.store.db.query('SELECT 1 FROM board_space_uploads WHERE space=? AND channel=? AND id=?');
        for (const file of files) if (!staged.get(id, channel, file)) throw denied();
        // Receipts, acknowledgements and schedule cancellation can settle work already delivered.
        // A repeated message with a stable ID is resolved by the native idempotency check before middleware.
        if (init.method === 'POST' && this.archives.state(id, channel).archived &&
            !(route === '/messages' && typeof data?.id === 'string') &&
            !/^\/(schedules\/[^/]+\/cancel|watchers\/matches\/[^/]+\/ack|inbox\/[^/]+\/[^/]+\/ack|sync\/receipts)$/.test(route))
          return Response.json({error:{code:'channel_archived',message:archivedMessage}}, {status:409});
        if (write) {
          await this.settle(scope, '');
          await this.check(reader, 'write');
        }
        init.signal?.throwIfAborted();
        const response = await scope.authority.request(scope.who.actor, path, init);
        // Materialize bytes while the authority is open. use() rechecks the member and key before release.
        const bytes = await response.arrayBuffer();
        if (scope.service && response.ok) this.installations.observe(id, scope.service.grant, init.method!, route, data, bytes);
        if (
          init.method === 'POST' &&
          response.ok &&
          (path !== '/tasks/claim' || JSON.parse(new TextDecoder().decode(bytes)).task)
        )
          this.board.spaceChanged(id);
        if (write && path === '/attachments' && response.ok) {
          const file = JSON.parse(new TextDecoder().decode(bytes)).attachment.id;
          this.store.db
            .query('INSERT INTO board_space_uploads(space,id,channel,actor,created) VALUES(?,?,?,?,?)')
            .run(id, file, channel, scope.who.actor, Date.now() / 1000);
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
          }, false, who.role === 'reader' ? who.actor : undefined).catch(() => {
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
    requireSameReader(who, await this.check(reader, 'read'));
    if (found.some((s) => s.epoch !== (this.policyEpoch.get(s.id) ?? 0)))
      throw new Error('Board access changed during discovery. Refresh the list.');
    const { items, next } = cursorPage(found, 12, row => row.name);
    return {
      items: items.map(({ name, id }) => ({ name, id })), next,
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
    return this.use(reader, name, 'read', async ({ api, space }) => {
      const page = await api<{ channels: ChannelView[]; next: string | null }>('/channels?' + query);
      const items = page.channels.map(c => c.path);
      return { items, next: page.next, archived: items.filter(path => this.archives.state(space.id, path).archived) };
    });
  }
  channelLayout(member: string, name: string, edit?: LayoutEdit, homePage?: number) {
    if (homePage !== undefined && (!Number.isSafeInteger(homePage) || homePage < 0)) throw Error('Reopen My channels.');
    return this.use({ member }, name, 'read', async ({ space, api }) => {
      const readable = await readableChannels(api);
      await this.check({ member }, 'read');
      const layout = personalChannels(this.store, space.id, member, readable, edit, this.archives.paths(space.id));
      const key = 'channel-layout-page:' + space.id + ':' + member;
      if (homePage !== undefined) this.store.setMeta(key, String(homePage));
      return { ...layout, homePage: homePage ?? (Number(this.store.getMeta(key)) || 0) };
    });
  }
  private async transferTarget(scope: Scoped, path: string) {
    const { who, api, me } = scope;
    await channelAccess(api, path, 'manage');
    if (!this.operators.includes(who.member) || !me.can['*']?.includes('manage')) throw denied();
    if (!(await occupied(api, path))) throw denied();
    const privateChannel = (await nativeGrants(api)).some(
      (g) =>
        g.principals.some((p) => p.kind === 'everyone') &&
        Object.entries(g.can).some(
          ([pattern, rights]) =>
            (pattern === '*' ||
              path === pattern ||
              (pattern.endsWith('/') && (path === pattern.slice(0, -1) || path.startsWith(pattern)))) &&
            Array.isArray(rights) &&
            !rights.includes('read')
        )
    );
    if (privateChannel) throw Error('History transfer requires a shared channel.');
  }
  private async channelExport(reader: SpaceReader, name: string, path: string, confirmation?: string, post?: string) {
    const capture = async (scope: Scoped) => {
      await this.transferTarget(scope, path);
      await this.requirePostRead(scope.who.member, post);
      const live = await exportMessages(scope.api, path);
      const receipt = this.imported.receipt(scope.space.id, path);
      const revision = sha256Json([
        scope.space.id,
        scope.who.actor,
        receipt?.digest,
        receipt?.document,
        live.map((m) => [m.id, m.version])
      ]);
      return { live, receipt, revision };
    };
    const state = await this.use(reader, name, 'read', async (scope) => {
      const current = await capture(scope);
      const { space, who } = scope;
      const channelKey = Number.parseInt(sha256Json([space.id, path]).slice(0, 13), 16) || 1;
      this.store.db
        .query('INSERT OR IGNORE INTO board_transfer_channels(id,space,path) VALUES(?,?,?)')
        .run(channelKey, space.id, path);
      const channel = this.store.db
        .query<{ id: number }, [string, string]>('SELECT id FROM board_transfer_channels WHERE space=? AND path=?')
        .get(space.id, path);
      if (!channel) throw Error('The channel transfer identity conflicts with another channel.');
      const source = {
        board_id: space.id.replaceAll('-', ''),
        channel_id: channel.id,
        channel_name: path,
        board_url: 'https://diswarm.invalid/boards/' + space.id
      };
      const times = await exportReactionTimes(scope.api, path, current.live);
      const uploads = this.store.db.query<{ actor: string; created: number }, [string, string, string]>(
        'SELECT actor,created FROM board_space_uploads WHERE space=? AND channel=? AND id=? AND actor IS NOT NULL'
      );
      const published = new Set(current.live.flatMap((m) => m.attachments.map((f) => f.id)));
      const provenance = new Map([...published].map((id) => [id, uploads.get(space.id, path, id)]));
      return { ...current, source, times, provenance, id: space.id, actor: who.actor };
    });
    const receipt = state.receipt;
    const archive = receipt
      ? {
          manifest: await readBundleManifest(this.dir, this.forum, receipt.digest),
          directory: bundleDirectory(this.dir, this.forum, receipt.digest),
          keepDoc: receipt.document === 'keep target document'
        }
      : undefined;
    // Hashing and ZIP compression run outside the Board writer. Only published bytes from this channel are read.
    const result = await exportChannel(
      {
        source: state.source,
        live: state.live,
        times: state.times,
        actorName: display,
        upload: (id) => state.provenance.get(id) ?? null,
        file: (message, id) =>
          this.use(reader, name, 'read', async (scope) => {
            await this.transferTarget(scope, path);
            if (scope.space.id !== state.id || scope.who.actor !== state.actor) throw denied();
            if (!(await exactMessage(scope.api, path, message)).attachments.some((f) => f.id === id)) throw denied();
            return scope.authority.request(scope.who.actor, '/attachments/' + encodeURIComponent(id), {
              headers: { 'x-board-can': path + '=read' }
            });
          })
      },
      archive,
      state.actor,
      confirmation
    );
    try {
      await this.use(reader, name, 'read', async (scope) => {
        if ((await capture(scope)).revision !== state.revision)
          throw Error('The channel changed during export. Preview the current export first.');
      });
      return result;
    } catch (e) {
      await result.file?.handle.close();
      throw e;
    }
  }
  async previewExport(reader: SpaceReader, name: string, path: string) {
    return (await this.channelExport(reader, name, path)).report;
  }
  async exportResponse(reader: SpaceReader, name: string, path: string, confirmation: string, post?: string) {
    const { file } = await this.channelExport(reader, name, path, confirmation, post);
    if (!file) throw Error('Preview the current export first.');
    return new Response(Readable.toWeb(file.handle.createReadStream()) as unknown as ReadableStream<Uint8Array>, {
      headers: {
        'content-type': 'application/zip',
        'content-length': String(file.size),
        'x-diswarm-size': String(file.size),
        'x-diswarm-sha256': file.sha
      }
    });
  }
  async transferHistory(
    reader: SpaceReader,
    name: string,
    path: string,
    digest: string,
    confirmation?: string,
    keepDoc = false
  ) {
    const boardId = await this.use(reader, name, 'write', async (scope) => {
      await this.transferTarget(scope, path);
      return scope.space.id;
    });
    // Checksum outside the Board lock: a large bundle takes long enough to stall other writers.
    const m = await readBundle(this.dir, this.forum, digest);
    return this.use(reader, name, 'write', async (scope) => {
      const { space, who, api } = scope;
      if (space.id !== boardId) throw denied();
      await this.transferTarget(scope, path);
      const stored = this.imported.receipt(space.id, path);
      const alreadyImported = stored?.digest === digest;
      const blockers: string[] = [];
      if (!alreadyImported && this.archives.state(space.id,path).archived) blockers.push(archivedMessage);
      if (stored && !alreadyImported) blockers.push('This channel already holds a different history import.');
      if (!stored) {
        const live = await api<{ messages: MessageView[] }>(
          '/messages?' + new URLSearchParams({ channel: path, after: '0', limit: '1' })
        );
        if (live.messages.length) blockers.push('Initial import requires an empty shared channel.');
      }
      const expected = sha256Json(['msgboard-channel-v1', this.forum, space.id, path, who.actor, digest, keepDoc]);
      await this.check(reader, 'write');
      if (confirmation !== undefined) {
        if (confirmation !== expected) throw Error('Preview this bundle for this channel and actor first.');
        if (blockers.length) throw Error(blockers.join(' '));
        if (!alreadyImported) this.imported.apply(space.id, path, digest, who.actor, m, keepDoc);
      }
      return {
        digest,
        source: m.source,
        board: space.name,
        channel: path,
        counts: bundleCounts(m),
        expected,
        blockers,
        alreadyImported,
        applied: confirmation !== undefined && !alreadyImported,
        authors: m.principals.map((p) => ({
          handle: p.external_id,
          type: p.identity_type,
          sourceId: p.id,
          historicalOnly: true
        })),
        files: [
          ...m.attachments.map((f) => ({ name: f.filename || f.id, size: f.size, sha256: f.sha256 })),
          ...m.storage_files.map((f) => ({ name: f.path, ownerId: f.owner_id, size: f.size, sha256: f.sha256 }))
        ],
        document: alreadyImported
          ? stored!.document
          : keepDoc
            ? 'keep target document'
            : m.doc
              ? 'import current source document'
              : 'no source document'
      };
    });
  }
  profile(
    reader: SpaceReader,
    name: string,
    target: string,
    origin?: string,
    context?: string,
    requestSignal?: AbortSignal
  ) {
    return this.board.analytics.queue.run(
      (signal) =>
        this.use(reader, name, 'read', async ({ api, who }) => {
          if (origin) await channelAccess(api, exact(origin));
          const actor = target === 'me' ? who.actor : target;
          if (!profileActor(actor)) throw denied();
          const activity = new ProfileActivity(actor),
            paths: string[] = [];
          for await (const channels of channelPages(api, { signal })) {
            for (const { path } of channels) {
              await channelAccess(api, path);
              paths.push(path);
              for await (const rows of channelMessagePages(api, path)) {
                signal.throwIfAborted();
                for (const m of rows) activity.add(display(m.by.principal), path, Date.parse(m.createdAt),m.by.profile);
              }
            }
          }
          const label = await this.board.profiles.visibleName(who.actor, actor, activity.authors);
          if (context && !(await this.board.postAccess(who.member, context, 'read'))) throw denied();
          for (const path of paths) await channelAccess(api, path);
          if (origin) await channelAccess(api, origin);
          await this.check(reader, 'read');
          signal.throwIfAborted();
          return this.board.profiles.view(who.actor, actor, activity.authors, activity.result(), label);
        }),
      requestSignal
    );
  }
  analytics(member:string,name:string,path:string|undefined,from:number,to:number,signal?:AbortSignal) {
    if(!this.operators.includes(member)) throw denied();
    checkAnalyticsWindow(from,to);
    if(path!==undefined) exact(path);
    return this.board.analytics.queue.run(scoped=>this.use({member},name,'read',async ({space,api:read})=>{
      const api:NativeRequest=<T>(route:string)=>{scoped.throwIfAborted();return read<T>(route);};
      const enrolled=this.store.db.query<{agent:string},[string]>('SELECT agent FROM board_agents WHERE forum=?').all(this.forum).map(a=>'agent:'+a.agent);
      const analytics = new ChannelAnalytics(from, to, enrolled, api);
      const paths = path === undefined ? await readableChannels(api) : new Set([path]);
      const uploaded=this.store.db.query<{actor:string;created:number},[string,string,string]>(
        'SELECT actor,created FROM board_space_uploads WHERE space=? AND channel=? AND id=? AND actor IS NOT NULL');
      for(const channel of paths) {
        await channelAccess(api,channel);
        const receipt=this.imported.receipt(space.id,channel);
        const archive=receipt?{manifest:await readBundleManifest(this.dir,this.forum,receipt.digest),keepDoc:receipt.document==='keep target document'}:undefined;
        await analytics.channel(channel,id=>uploaded.get(space.id,channel,id),archive);
      }
      for(const channel of paths)await channelAccess(api,channel);
      scoped.throwIfAborted();
      return analytics.result();
    }),signal);
  }
  searchHistory(reader: SpaceReader, name: string, path: string, query: string, after = '') {
    if (!query.trim() || query.length > 300 || (after && !/^h:[0-9]{1,5}$/.test(after)))
      throw Error('Supply up to 300 search characters and a returned archive cursor.');
    return this.useChannel(reader, name, path, 'read', [], async ({ api, space }) => {
      const rows = this.imported.page(space.id, path, Number(after.slice(2)) || 0, 4, query.trim());
      const { items, next } = cursorPage(rows, 3, row => 'h:' + row.pos);
      return { items: items.map(({ item }) => ({ id: item.id, author: item.author, text: item.text, channel: path })), next };
    });
  }
  history(reader: SpaceReader, name: string, path: string, after = '') {
    return this.use(reader, name, 'read', (scope) => this.historyIn(scope, path, after));
  }
  threads(reader: SpaceReader, name: string, path: string, cursor?: string) {
    return this.useChannel(reader, name, path, 'read', [], async ({ api, space }) => {
      const archive = () => this.imported.threadsPage(space.id, path, Number.MAX_SAFE_INTEGER);
      if (cursor?.startsWith('h:')) {
        if (!/^h:[0-9]{1,15}$/.test(cursor)) throw Error('Invalid thread list cursor.');
        return this.imported.threadsPage(space.id, path, Number(cursor.slice(2)) || Number.MAX_SAFE_INTEGER);
      }
      const query = new URLSearchParams({ channel: path, limit: '3', ...(cursor ? { before: cursor } : {}) });
      const page = await api<{ threads: { message: MessageView }[]; older?: string | null }>('/threads?' + query);
      if (!page.threads.length) return archive();
      await this.readPositions.sync(space.id, this.nativeDir(space.id));
      const items = page.threads.map(({ message: m }) => ({
        id: m.id,
        text: m.deleted ? '(message removed)' : m.text,
        author: this.messageAuthor(m).author,
        ...this.readPositions.threadCounts(space.id, path, m.id)
      }));
      return { items, next: page.older ?? (archive().items.length ? 'h:0' : null) };
    });
  }
  thread(reader: SpaceReader, name: string, path: string, selected: string, after?: string) {
    return this.useChannel(reader, name, path, 'read', [], async ({ api, space }) => {
      if (selected.startsWith('h')) {
        const archive = this.imported.threadPage(space.id, path, selected, after);
        if (!archive) throw denied();
        return archive;
      }
      const focus = await exactMessage(api, path, selected, true);
      const root = focus.re ?? focus.id;
      if (after && after !== 'latest' && !/^[1-9][0-9]{0,14}$/.test(after)) throw Error('Invalid thread cursor.');
      const page = await api<{ message: MessageView; replies: MessageView[] }>(
        '/messages/' + root + '?' + new URLSearchParams(after === 'latest' ? { limit:'3' } : { after: after || root, limit: '4' })
      );
      const overview = (m: MessageView) => ({
        id: m.id,
        ...this.messageAuthor(m),
        text: m.deleted ? '(message removed)' : m.text,
        replyTo: m.replyTo ?? m.re,
        deleted: !!m.deleted
      });
      const items = page.replies.slice(0, 3).map(overview);
      await this.readPositions.sync(space.id, this.nativeDir(space.id));
      return {
        root: overview(page.message),
        items,
        next: page.replies.length === 4 ? items[2]!.id : null,
        ...this.readPositions.threadCounts(space.id, path, root),
        parent: focus.replyTo ?? focus.re,
        removed: !!focus.deleted,
        imported: false
      };
    });
  }
  private messageAuthor(message: MessageView) {
    const actor = decodeBoardActor(message.by.principal);
    const local = !message.deleted && actor !== undefined && profileActor(actor);
    const avatar = message.by.profile && message.author?.avatar ? URL.parse(message.author.avatar) : null;
    const publicImage = avatar?.protocol === 'https:' && !avatar.username && !avatar.password ? avatar.href : undefined;
    return {
      author: local && message.by.profile ? actor + ' via ' + message.by.profile : display(message.by.actor),
      participant: local ? { actor, picture: this.board.profiles.pictures.metadata(actor), via: message.by.profile, ...(publicImage ? {avatar:publicImage} : {}) } : undefined
    };
  }
  private async historyIn({ api, space }: Scoped, path: string, after = '') {
    await channelAccess(api, path);
    const archive = this.imported.receipt(space.id, path);
    const archiveCursor = /^h:([0-9]{1,5})$/.exec(after);
    if (archive ? after.startsWith('h') && !archiveCursor : after.startsWith('h:')) throw Error('Invalid history cursor.');
    const query = new URLSearchParams({
      channel: path,
      limit: archive && after ? '4' : '3',
      ...(after ? { after: archiveCursor ? '0' : after } : {})
    });
    const page = await api<{ messages: MessageView[]; cursor: string }>('/messages?' + query);
    const nativeItems = page.messages.map((m) => ({
      id: m.id,
      ...this.messageAuthor(m),
      text: m.text,
      channel: m.channel,
      replyTo: m.replyTo
    }));
    if (!archive) {
      let next: string | null = null;
      if (nativeItems.length === 3) {
        query.set('after', page.cursor);
        query.set('limit', '1');
        if ((await api<{ messages: MessageView[] }>('/messages?' + query)).messages.length) next = page.cursor;
      }
      return { items: nativeItems, next, checkpoint: page.cursor };
    }
    const older =
      !after || after === '0' || archiveCursor
        ? this.imported.page(
            space.id,
            path,
            after ? Number(archiveCursor?.[1] ?? 0) : null,
            after ? 4 : Math.max(0, 3 - nativeItems.length)
          )
        : [];
    const combined = [
      ...older.map(({ item, pos }) => ({
        cursor: 'h:' + pos,
        value: { id: item.id, author: item.author, text: item.text, channel: path, replyTo: item.replyTo }
      })),
      ...nativeItems.map((value) => ({ cursor: value.id, value }))
    ];
    const { items, next } = cursorPage(combined, 3, row => row.cursor);
    const checkpoint = items.at(-1)?.cursor ?? (archiveCursor ? after : page.cursor);
    return {
      items: items.map((i) => i.value),
      next,
      checkpoint,
      archive: true,
      document: archive.document === 'import current source document'
    };
  }
  private async messageIn({ api, space }: Scoped, path: string, id: string) {
    if (id.startsWith('h')) {
      await channelAccess(api, path);
      const msg = this.imported.message(space.id, path, id);
      if (!msg) throw denied();
      return msg;
    }
    const message = await exactMessage(api, path, id);
    return {
      id,
      channel: path,
      ...this.messageAuthor(message),
      text: message.text,
      labels: message.labels,
      thread: message.re ?? message.id,
      replyTo: message.replyTo ?? message.re,
      attachments: message.attachments,
      schedule: message.schedule,
      blocks: message.blocks
    };
  }

  private async referencePage(
    scope: Scoped,
    src: Awaited<ReturnType<BoardSpaces['messageIn']>>,
    after?: string,
    selected?: string
  ) {
    const origin = 'source' in src ? src.source : undefined;
    const refs = channelReferences(src.text, origin?.board_url);
    let paths: Promise<Set<string>> | undefined;
    let archives: ReturnType<BoardChannelHistory['related']> | undefined;
    const readable = () => (paths ??= readableChannels(scope.api));
    const related = () => (archives ??= readable().then((p) => this.imported.related(scope.space.id, origin!, p)));
    return resolveReferences({
      refs,
      source: src.channel,
      context: [scope.space.id, scope.who.actor, src.channel, src.id, sha256Hex(src.text)],
      after,
      selected,
      channels: async () => {
        if (!origin) return new Map([...(await readable())].map((path) => [path, [path]]));
        const names = new Map<string, string[]>();
        for (const [path, record] of await related()) {
          const alias = record.channel_name.toLowerCase();
          const group = names.get(alias) ?? [];
          group.push(path);
          names.set(alias, group);
        }
        return names;
      },
      message: async (id): Promise<Destination | undefined> => {
        if (origin) {
          const imported = 'h' + id;
          const matches = [...(await related()).keys()].filter((path) =>
            this.imported.message(scope.space.id, path, imported)
          );
          const path = uniqueDestination(matches, src.channel);
          return path ? { path, message: imported } : undefined;
        }
        try {
          const message = await exactMessage(scope.api, undefined, id);
          return { path: message.channel, message: message.id };
        } catch (error) {
          if (error instanceof SpaceUnavailable) return undefined;
          throw error;
        }
      }
    });
  }

  message(reader: SpaceReader, name: string, path: string, id: string) {
    return this.use(reader, name, 'read', async (scope) => {
      const m = await this.messageIn(scope, path, id);
      const references = await this.referencePage(scope, m);
      return { ...m, references };
    });
  }
  references(reader: SpaceReader, name: string, path: string, id: string, after?: string) {
    return this.use(reader, name, 'read', async (scope) =>
      this.referencePage(scope, await this.messageIn(scope, path, id), after)
    );
  }
  openReference(reader: SpaceReader, name: string, path: string, id: string, key: string) {
    if (!key) throw Error('This reference is unavailable. Reopen the source message.');
    return this.use(reader, name, 'read', async (scope) => {
      const source = await this.messageIn(scope, path, id);
      const { items } = await this.referencePage(scope, source, undefined, key);
      const target = items[0]!;
      const rights = await this.channelRights(scope, target.path);
      if (target.message) {
        const m = await this.messageIn(scope, target.path, target.message);
        return {
          kind: 'message' as const,
          path: target.path,
          rights,
          message: { ...m, references: await this.referencePage(scope, m) }
        };
      }
      return {
        kind: 'channel' as const,
        path: target.path,
        rights,
        history: await this.historyIn(scope, target.path)
      };
    });
  }
  async fileResponse(reader: SpaceReader, name: string, path: string, messageId: string, fileId: string) {
    if (messageId.startsWith('h')) {
      return this.useChannel(reader, name, path, 'read', [], ({ space }) =>
        this.imported.fileResponse(space.id, path, messageId, fileId));
    }
    const { bytes } = await this.download(reader, name, path, messageId, fileId);
    return new Response(bytes, {
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(bytes.length),
        'x-diswarm-sha256': sha256Hex(bytes)
      }
    });
  }
  download(
    reader: SpaceReader,
    name: string,
    path: string,
    messageId: string,
    fileId: string,
    post?: string,
    limit = Infinity
  ) {
    return this.use(reader, name, 'read', async ({ api, authority, who, space }) => {
      if (messageId.startsWith('h')) {
        await channelAccess(api, path);
        const file = await this.imported.download(space.id, path, messageId, fileId, limit);
        await this.requirePostRead(who.member, post);
        return file;
      }
      const message = await exactMessage(api, path, messageId);
      const file = message.attachments.find((f) => f.id === fileId);
      if (!file) throw denied();
      const response = await authority.request(who.actor, '/attachments/' + encodeURIComponent(file.id), {
        headers: { 'x-board-can': path + '=read' }
      });
      if (!response.ok) throw denied();
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length !== file.size) throw new Error('The stored file size differs from its message.');
      await this.requirePostRead(who.member, post);
      return { name: file.name, bytes };
    });
  }
  private async channelRights({ api, space }: Scoped, path: string) {
    return {
      ...(await channelAccess(api, path)),
      boardId: space.id,
      archived: this.archives.state(space.id, path).archived
    };
  }
  explain(reader: SpaceReader, name: string, path: string) {
    return this.use(reader, name, 'read', (scope) => this.channelRights(scope, path));
  }
  private async describeChannel(scope: Scoped,path: string) {
    const {api,space,who} = scope;
    const rights = await existingChannel(api, path);
    await this.participants.sync(space.id,this.nativeDir(space.id),path);
    const origin = this.participants.origin(space.id,path);
    const authorized = rights.can.includes('manage') || (rights.can.includes('post') &&
      origin?.principal === boardPrincipal(who.actor) && !this.guests.isGuest(space.id,who.actor));
    return { path, createdBy: origin?.principal ? display(origin.principal) : null, createdAt: origin?.created ?? null,
      canArchive: authorized && !!(await this.board.postAccess(who.member, this.forum, 'write')),
      ...this.archives.state(space.id,path) };
  }
  private nativeDir(id: string) {
    return join(this.dir, 'board', 'spaces', this.forum, id);
  }
  private memberOwner(actor: string) {
    if (/^discord:\d{15,20}$/.test(actor)) return actor.slice(8);
    if (!actor.startsWith('agent:')) return undefined;
    return this.board.agentAccess.enabledWorker(actor.slice(6))?.owner;
  }
  private participantVisibility(authority: BoardAuthority, path: string, verifiedMember?: string) {
    const forumRead = cachedPermission(owner => this.board.postAccess(owner, this.forum, 'read').then(Boolean));
    const route = '/grants/explain?' + new URLSearchParams({ channel: path });
    return (target: string) => readable(async () => {
      const owner = this.memberOwner(target);
      if (!owner) return false;
      const rights = await native<Explain>(authority, target, route);
      return rights.can.includes('read') && (owner === verifiedMember || await forumRead(owner));
    });
  }
  private channelDirectory(space: Space, authority: BoardAuthority, path: string, verifiedMember?: string): ChannelDirectory {
    const visibility = () => this.participantVisibility(authority, path, verifiedMember);
    // Resolving a Discord name can cross a permission change. Check the eventual recipients afresh.
    const mayName = visibility();
    return {
      store: this.store, forum: this.forum, space: space.id, path, people: this.allowedPeople,
      visibleNames: async target => (await mayName(target)) ? this.board.directoryNames('actor', target.slice(8)) : undefined,
      canSee: visibility()
    };
  }
  private groupReason(actor: string, target: string, groups: Set<string>) {
    if (actor === target) return undefined;
    if (target.startsWith('agent:')) {
      if (groups.has('myagents') && actor.startsWith('discord:') && this.memberOwner(target) === actor.slice(8))
        return 'myagents';
      if (groups.has('agents')) return 'agents';
    } else if (groups.has('humans') && target.startsWith('discord:')) return 'humans';
    return groups.has('all') ? 'all' : undefined;
  }
  private selectableMember(space: string, path: string, target: string) {
    return !!this.participants.get(space, path, target)?.joined ||
      (target.startsWith('discord:') && this.allowedPeople.includes(target.slice(8)));
  }
  candidates(
    reader: SpaceReader,
    name: string,
    path: string,
    search = '',
    cursor?: string,
    interaction?: PickerInteraction
  ) {
    const signal = interaction?.signal,
      query = pickerQuery(search);
    return this.use(
      reader,
      name,
      'read',
      async (scope) => {
        signal?.throwIfAborted();
        await this.membershipScope(scope, path);
        const context = JSON.stringify(['mention-candidates', scope.space.id, path]);
        const saved = cursor ? this.board.browser.load(scope.who.actor, context, cursor) : undefined;
        if (saved && (saved.kind !== 'mentionCandidates' || saved.query !== query))
          throw Error('Reopen the original recipient search.');
        const found = await mentionCandidates({
          ...this.channelDirectory(scope.space, scope.authority, path, this.verifiedPickerMember(reader, interaction)),
          actor: scope.who.actor, query, after: saved?.after, signal
        });
        signal?.throwIfAborted();
        return {
          items: found.items,
          groups: cursor ? [] : groupChoices(scope.who.actor, query),
          next:
            found.after && !signal
              ? this.board.browser.save(scope.who.actor, context, {
                  kind: 'mentionCandidates',
                  query,
                  after: found.after
                })
              : null
        };
      },
      undefined,
      interaction
    );
  }
  mentionRecipient(reader: SpaceReader, name: string, path: string, target: string): Promise<MentionOption> {
    return this.use(reader, name, 'read', async (scope) => {
      const { rights } = await this.membershipScope(scope, path);
      this.archives.requireOpen(scope.space.id, path);
      if (!rights.can.includes('post') || !(await this.board.postAccess(scope.who.member, this.forum, 'write')))
        throw denied();
      const { space, who, authority } = scope;
      const unavailable = () => Error('This recipient is unavailable. Choose again.');
      if (mentionGroups.includes(target)) {
        const group = groupChoices(who.actor, '').find(g => g.target === target);
        if (!group) throw unavailable();
        return group;
      }
      const selectable = () => target !== who.actor && this.selectableMember(space.id, path, target) &&
        this.participantVisibility(authority, path)(target);
      if (!(await selectable())) throw unavailable();
      const joined = () => !!this.participants.get(space.id, path, target)?.joined;
      if (target.startsWith('discord:')) {
        const id = target.slice(8);
        const name = (await this.board.directoryNames('actor', id))[0] || id;
        if (!name || !(await selectable())) throw unavailable();
        return { name, target, kind: 'person', joined: joined(), yours: false };
      }
      const agent = this.store.db.query<{ name: string; owner: string }, [string, string]>(
        'SELECT name,owner FROM board_agents WHERE forum=? AND agent=?').get(this.forum, target.slice(6));
      if (!agent?.name || !(await selectable())) throw unavailable();
      return { name: agent.name, target, kind: 'agent', joined: joined(), yours: who.actor === 'discord:' + agent.owner };
    });
  }
  private async captureMentions(space: Space, authority: BoardAuthority, path: string, text: string | null | undefined, actor: string) {
    const body = text ?? '';
    if (!body.includes('@') && !this.pickedWrites.has(authority)) return undefined;
    const { direct, groups } = activityMentions(body, true);
    const candidates = new Map<string, string>();
    if ([...groups].some((g) => ['all', 'humans', 'agents', 'myagents'].includes(g))) {
      await this.participants.sync(space.id, this.nativeDir(space.id));
      for (const batch of this.participants.pages(space.id, path)) {
        for (const member of batch) {
          const reason = this.groupReason(actor, member.actor, groups);
          if (reason) candidates.set(member.actor, reason);
        }
      }
    }
    for (const target of direct) if (target !== actor && this.memberOwner(target)) candidates.set(target, 'direct');
    const canSee = this.participantVisibility(authority, path);
    const recipients = new Map<string, string>();
    for await (const [target, reason] of visibleRecipients([...candidates], ([target]) => canSee(target))) {
      recipients.set(target, reason);
    }
    const pick = this.pickedWrites.get(authority);
    if (pick && pick.path === path && pick.actor === actor) {
      const { target } = pick;
      if (!target.startsWith('@')) await this.participants.sync(space.id, this.nativeDir(space.id));
      const addressed = mentionGroups.includes(target)
        ? groups.has(target.slice(1)) && (target !== '@myagents' || actor.startsWith('discord:'))
        : recipients.get(target) === 'direct' && this.selectableMember(space.id, path, target);
      if (!addressed)
        throw new HttpError(
          422,
          'recipient_unavailable',
          'This recipient is unavailable or the mention was removed. Choose again.'
        );
    }
    return this.mentionRecords.capture(space.id, path, recipients);
  }
  mentions(reader: SpaceReader, name: string, path?: string, cursor?: string) {
    if (cursor && (!/^[1-9]\d*$/.test(cursor) || !Number.isSafeInteger(Number(cursor))))
      throw Error('Use the mention cursor returned by the previous page.');
    return this.use(reader, name, 'read', async (scope) => {
      if (path) await channelAccess(scope.api, path);
      await this.mentionRecords.sync(scope.space.id, this.nativeDir(scope.space.id));
      let before = cursor ? Number(cursor) : Number.MAX_SAFE_INTEGER;
      const visible = cachedPermission(path => readable(async () => {
        await channelAccess(scope.api, path);
        return true;
      }));
      const items = [];
      for (;;) {
        const rows = this.mentionRecords.page(scope.space.id, scope.who.actor, path, before);
        for (const r of rows) {
          if (!(await visible(r.path))) continue;
          if (items.length === 12) return { items, next: String(items.at(-1)!.arrival) };
          items.push({
            message: String(r.message),
            path: r.path,
            version: r.version,
            reason: r.reason,
            seen: !!r.seen,
            arrival: r.arrival,
            excerpt: r.excerpt
          });
        }
        if (rows.length < 16) return { items, next: null };
        before = rows.at(-1)!.arrival;
      }
    });
  }
  private async readScope(scope: Scoped, path?: string, message?: string): Promise<ReadScope> {
    if (!path) return { paths: [...(await readableChannels(scope.api))] };
    if (!message) {
      await existingChannel(scope.api, path);
      return { paths: [path], path };
    }
    const m = await exactMessage(scope.api, path, message);
    if (m.re) await exactMessage(scope.api, path, m.re);
    return { paths: [path], path, root: Number(m.re ?? m.id) };
  }
  unread(reader: SpaceReader, name: string, path?: string, message?: string, after?: string) {
    return this.use(reader, name, 'read', async (scope) => {
      if (after && path && !/^[1-9][0-9]{0,14}$/.test(after))
        throw Error('Use the unread cursor from the previous page.');
      const selection = await this.readScope(scope, path, message);
      const { id } = scope.space,
        { actor } = scope.who,
        dir = this.nativeDir(id);
      const head = await this.readPositions.sync(id, dir);
      await this.mentionRecords.sync(id, dir);
      const capture: ReadCapture = { kind: 'channelReads', head, ...selection };
      const page = this.readPositions.unread(id, actor, capture, after);
      await this.check(reader, 'read');
      return {
        ...page,
        root: selection.root,
        subscription:
          selection.root === undefined ? undefined : this.readPositions.subscription(id, actor, selection.root),
        receipt: this.board.browser.save(actor, 'reads:' + id, capture)
      };
    });
  }
  markRead(reader: SpaceReader, name: string, receipt: string) {
    return this.use(reader, name, 'read', async (scope) => {
      const { id } = scope.space,
        { actor } = scope.who;
      const c = this.board.browser.load(actor, 'reads:' + id, receipt, 'Reopen the unread view.', 'channelReads');
      const current = await this.readScope(scope, c.path, c.root?.toString());
      const head = await this.readPositions.sync(id, this.nativeDir(id));
      if (head < c.head) throw Error('This read receipt belongs to a newer Board. Restore the matching backup.');
      await this.check(reader, 'read');
      return this.readPositions.mark(id, actor, c, new Set(current.paths));
    });
  }
  followThread(reader: SpaceReader, name: string, path: string, message: string, follow: boolean) {
    return this.use(reader, name, 'read', async (scope) => {
      const selection = await this.readScope(scope, path, message);
      const head = await this.readPositions.sync(scope.space.id, this.nativeDir(scope.space.id));
      await this.check(reader, 'read');
      return this.readPositions.follow(scope.space.id, scope.who.actor, selection.root!, follow, head);
    });
  }
  openMention(reader: SpaceReader, name: string, path: string, id: string, version: number) {
    return this.use(reader, name, 'read', async (scope) => {
      const message = await exactMessage(scope.api, path, id);
      await this.mentionRecords.sync(scope.space.id, this.nativeDir(scope.space.id));
      await this.check(reader, 'read');
      if (!this.mentionRecords.read(scope.space.id, scope.who.actor, path, Number(id), version))
        throw Error('This mention changed or is unavailable. Reopen My mentions.');
      return { message: id, channel: path, text: message.text, seen: true };
    });
  }
  private async membershipScope(scope: Scoped, path: string) {
    const rights = await existingChannel(scope.api, path);
    await this.participants.sync(scope.space.id, this.nativeDir(scope.space.id));
    return { rights, self: this.participants.get(scope.space.id, path, scope.who.actor) };
  }
  private membershipPolicy({ space, who }: Scoped, rights: Rights[], joined: boolean) {
    const manage = rights.includes('manage'), post = rights.includes('post');
    const invite = manage || (joined && post);
    const guest = this.guests.isGuest(space.id, who.actor);
    return { post, invite, allows: (target: string, addedBy: string | undefined, join: boolean) => {
      const own = who.actor === target;
      const ownAgent = who.actor.startsWith('discord:') && target.startsWith('agent:') && this.memberOwner(target) === who.member;
      if (guest && !own && !ownAgent) return false;
      return join ? invite || (own && post) : manage || own || ownAgent || addedBy === who.actor;
    } };
  }
  members(reader: SpaceReader, name: string, path: string, after = '', group = '') {
    if (!['', 'all', 'humans', 'agents', 'myagents'].includes(group))
      throw Error('Choose all, humans, agents or myagents.');
    return this.use(reader, name, 'read', async (scope) => {
      const { rights, self } = await this.membershipScope(scope, path);
      const groups = new Set([group]);
      const items: ChannelMember[] = [];
      const visibleToChannel = cachedPermission(this.participantVisibility(scope.authority, path));
      for (const candidates of this.participants.pages(scope.space.id, path, after)) {
        const matching = group ? candidates.filter(r=>this.groupReason(scope.who.actor,r.actor,groups)) : candidates;
        for await (const member of visibleRecipients(matching, r => visibleToChannel(r.actor))) items.push(member);
        if (items.length > 12) break;
      }
      const write = !!(await this.board.postAccess(scope.who.member, this.forum, 'write'));
      const open = !this.archives.state(scope.space.id, path).archived;
      const policy = this.membershipPolicy(scope, rights.can, !!self?.joined);
      const page = cursorPage(items, 12, item => item.actor);
      const members = await Promise.all(
        page.items.map(async (r) => ({
          actor: r.actor,
          addedAt: r.addedAt,
          addedBy: (await visibleToChannel(r.addedBy)) ? r.addedBy : null,
          version: r.version,
          canRemove: write && policy.allows(r.actor, r.addedBy, false)
        }))
      );
      return {
        items: members,
        next: page.next,
        self: { actor: scope.who.actor, joined: !!self?.joined, version: self?.version ?? 0 },
        canJoin: write && open && policy.post,
        canLeave: write && !!self?.joined,
        canAdd: write && open && policy.invite
      };
    });
  }
  memberChange(
    reader: SpaceReader,
    name: string,
    path: string,
    target: string,
    join: boolean,
    edit?: { expected: number; request: string }
  ) {
    return this.use(reader, name, edit ? 'write' : 'read', async (scope) => {
      const { self, rights } = await this.membershipScope(scope, path);
      const policy = this.membershipPolicy(scope, rights.can, !!self?.joined);
      const current = this.participants.get(scope.space.id, path, target);
      if (!policy.allows(target, current?.addedBy, join)) throw denied();
      if (join && !edit) this.archives.requireOpen(scope.space.id, path);
      await this.check(reader, 'write');
      if (!(await this.participantVisibility(scope.authority, path)(target))) throw denied();
      this.who(reader);
      if (!edit) return { actor: target, joined: !!current?.joined, version: current?.version ?? 0 };
      const member = this.participants.change(
        scope.space.id,
        path,
        scope.who.actor,
        target,
        join,
        edit.expected,
        digestRequest(edit.request),
        () => {
          if (join) this.archives.requireOpen(scope.space.id, path);
        }
      );
      return { actor: target, joined: !!member.joined, version: member.version };
    });
  }
  channelInfo(reader:SpaceReader,name:string,path:string) {
    return this.use(reader,name,'read',scope=>this.describeChannel(scope,path));
  }
  changeArchive(reader:SpaceReader,name:string,path:string,expected:number,archived:boolean,request:string) {
    return this.use(reader,name,'write',async scope=>{
      const info=await this.describeChannel(scope,path);
      if(!info.canArchive) throw denied();
      await this.settle(scope,'');
      await this.check(reader,'write');
      const state=this.archives.change(scope.space.id,path,scope.who.actor,digestRequest(request),expected,archived);
      this.board.spaceChanged(scope.space.id);
      return state;
    });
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
      const write: Prepared<SpaceWrite> = JSON.parse(previous.phase);
      const [verb, path] = write;
      let outcome: unknown;
      if (verb === 'grant') {
        const [, , target, ...rights] = write;
        const found = grants.find((g) => sameGrant(g, target, path, rights));
        if (found) outcome = { id: found.id, target, pattern: path, can: rights };
      } else if (verb === 'schedule' && path && write[2]) {
        outcome = await recoverSchedule(
          (url, body) => native(scope.authority, system, url, body),
          previous.actor,
          path,
          write[2]
        );
      } else if (verb === 'revoke') {
        if (!grants.some((g) => g.id === path)) outcome = { revoked: path };
      } else if (verb === 'channel' && path) {
        if (privateChannelGrants(grants, previous.actor, path + '/')) {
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
  private async mutation<R extends SpaceWrite, T>(
    scope: Scoped,
    request: string,
    args: R,
    apply: (saved: Prepared<R> | undefined, prepare: (recovery: Prepared<R>) => void) => Promise<T>
  ): Promise<T> {
    const keys: [string, string, string] = [scope.space.id, scope.who.actor, digestRequest(request)],
      digest = sha256Json(args);
    if (args[0] === 'grant' || args[0] === 'revoke' || (args[0] === 'channel' && args[2] === 'true'))
      this.policyEpoch.set(scope.space.id, (this.policyEpoch.get(scope.space.id) ?? 0) + 1);
    await this.settle(scope, keys[2]);
    const initialPhase = args[0] === 'post' || args[0] === 'mention' ? JSON.stringify(['post', 'dx-' + randomUUID()]) : 'new';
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
    const prepare = (recovery: Prepared<R>) =>
      this.store.db
        .query('UPDATE board_space_requests SET phase=? WHERE space=? AND actor=? AND request=?')
        .run(JSON.stringify(recovery), ...keys);
    const result = await apply(prev.phase === 'new' ? undefined : JSON.parse(prev.phase), prepare);
    this.store.db
      .query('UPDATE board_space_requests SET result=? WHERE space=? AND actor=? AND request=?')
      .run(JSON.stringify(result), ...keys);
    return result;
  }
  composerProfiles(reader: SpaceReader, name: string, path: string) {
    return this.useChannel(reader, name, path, 'read', ['post'], async (scope) => {
      if (scope.who.role === 'reader' || this.archives.state(scope.space.id, path).archived) throw denied();
      const {actors} = await scope.api<{actors: {id:string}[]}>('/actors');
      const prefix = boardPrincipal(scope.who.actor) + '+';
      const own = actors.filter(a => a.id.startsWith(prefix)).map(a => a.id.slice(prefix.length))
        .filter(n => /^[a-z][a-z0-9-]{0,31}$/.test(n));
      return [...new Set([...own, 'claude', 'codex', 'grok'])];
    });
  }
  post(
    reader: SpaceReader,
    name: string,
    path: string,
    text: string,
    request: string,
    target?: string,
    as?: DisplayProfile
  ) {
    return this.writeMessage(reader, name, path, text, request, { target }, as);
  }
  reply(
    reader: SpaceReader,
    name: string,
    path: string,
    parent: string,
    text: string,
    request: string,
    as?: DisplayProfile
  ) {
    return this.writeMessage(reader, name, path, text, request, { replyTo: parent }, as);
  }
  private writeMessage(
    reader: SpaceReader,
    name: string,
    path: string,
    text: string,
    request: string,
    destination: { target?: string; replyTo?: never } | { replyTo: string; target?: never },
    as?: DisplayProfile
  ) {
    const { target, replyTo } = destination;
    const profile = as && displayProfile(as.name, as.avatar);
    if (
      target !== undefined &&
      !mentionGroups.includes(target) &&
      !/^(discord:\d{15,20}|agent:[a-f0-9-]{36})$/.test(target)
    )
      throw Error('Choose a recipient from the channel picker.');
    if (!text.trim() || text.length > 4000) throw new Error('Send 1–4000 characters.');
    return this.useChannel(reader, name, path, 'write', ['post'], async (scope) => {
      const body = target
        ? (target.startsWith('@') ? target : '@[' + boardPrincipal(target) + ']') + ' ' + text
        : text;
      const parent = replyTo !== undefined ? await exactMessage(scope.api, path, replyTo) : undefined;
      const original: PostRequest = parent
        ? ['reply', path, parent.id, text]
        : target
          ? ['mention', path, target, text]
          : ['post', path, text];
      if (profile)
        original.push(
          'as',
          profile.name,
          JSON.stringify(profile.avatar ?? null),
          profile.avatar === undefined ? 'remember' : 'explicit'
        );
      return this.mutation(scope, request, original, async (saved, prepare) => {
        let id = saved?.[1],
          previous: MessageView | undefined;
        if (!saved) {
          // Pre-rule versions used a predictable client ID and left the phase at 'new'.
          const legacyId = 'dx-' + sha256Json([scope.space.id, scope.who.actor, request]);
          const found = await scope.authority.request(scope.who.actor, '/posts/' + legacyId);
          if (found.ok) {
            previous = (await found.json()).message as MessageView;
            if (previous.text !== body) throw Error('The original post differs from this request.');
          } else if (found.status === 404) {
            id = 'dx-' + randomUUID();
            prepare(['post', id]);
          } else throw Error('The original post could not be checked.');
        }
        const principal = boardPrincipal(scope.who.actor);
        const actorId = profile ? principal + '+' + profile.name.toLowerCase() : principal;
        let postingAs = profile;
        if ((profile || parent) && id && !previous) {
          // Recover the acknowledged write before presenting this alias again: its current avatar may have changed.
          const found = await scope.authority.request(scope.who.actor, '/posts/' + id);
          if (found.ok) previous = (await found.json()).message as MessageView;
          else if (found.status !== 404) throw Error('The original post could not be checked.');
          if (!previous && profile && profile.avatar === undefined) {
            const { actors } = await scope.api<{ actors: { id: string; avatar: string | null }[] }>(
              '/actors?' + new URLSearchParams({ id: actorId })
            );
            const avatar = actors.find((a) => a.id === actorId)?.avatar;
            if (avatar?.startsWith('https://')) postingAs = displayProfile(profile.name, avatar);
          }
        }
        const pick = target ? { path, actor: scope.who.actor, target } : undefined;
        if (pick) this.pickedWrites.set(scope.authority, pick);
        let message = previous;
        let unresolved: string[] = [];
        try {
          if (!message) {
            const result = await scope.api<{ message: MessageView; mentions?: Mentioned[] }>(
              '/messages',
              {
                ...(parent ? { re: parent.id } : { channel: path }),
                text: body,
                noSync: true,
                id
              },
              postingAs
            );
            message = result.message;
            unresolved = unresolvedTypedNames(body, result.mentions);
          }
        } finally {
          if (pick) this.pickedWrites.delete(scope.authority);
        }
        // The persisted private ID identifies normalized posts on retry, even after a rule change.
        if (
          !message.noSync ||
          message.re !== (parent ? (parent.re ?? parent.id) : null) ||
          (parent && (message.replyTo ?? message.re) !== parent.id) ||
          message.channel !== path ||
          message.by.principal !== principal ||
          message.by.actor !== actorId
        )
          throw new Error('The original post differs from this request.');
        return {
          id: message.id,
          author: scope.who.actor,
          channel: path,
          ...(parent ? { thread: message.re, replyTo: parent.id } : {}),
          ...(profile ? { profile: message.by.profile } : {}),
          ...(unresolved.length ? { unresolved } : {})
        };
      });
    });
  }
  async channel(reader: SpaceReader, name: string, path: string, privateChannel: boolean, request: string) {
    exact(path);
    return this.use(reader, name, 'write', async (scope) => {
      const { api, who } = scope;
      await channelAccess(api, path, 'post');
      if (privateChannel && !scope.me.can['*']?.includes('manage')) throw denied();
      const change = ['channel', path, `${privateChannel}`] satisfies SpaceWrite;
      return this.mutation(scope, request, change, async (saved, prepare) => {
        this.archives.requireOpen(scope.space.id,path);
        if (privateChannel) {
          const pattern = path + '/';
          const grants = (await nativeGrants(api)).filter((g) =>
            Object.keys(g.can).some((p) => p === path || p.startsWith(pattern))
          );
          if (!saved) {
            if (grants.length || (await occupied(api, path, true)))
              throw new Error(
                'A channel or grant already occupies this path. Choose a fresh path for a private channel.'
              );
            prepare(change);
          } else if (grants.length && !(grants.length === 2 && privateChannelGrants(grants, who.actor, pattern)))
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
    if (target.startsWith('agent:') && this.board.agentAccess.enabledWorker(target.slice(6))) return;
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
      const change: GrantRequest = ['grant', pattern, target, ...can];
      return this.mutation(scope, request, change, async (saved, prepare) => {
        checkGrantPreview(saved, expected, grants);
        prepare(change);
        const grant = grants.find(g => sameGrant(g, target, pattern, can)) ?? await createUserGrant(scope.api, target, pattern, can);
        if (can.includes('read')) this.readPositions.enroll(scope.space.id, target, this.nativeDir(scope.space.id));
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
      await channelAccess(scope.api, spec.channel, 'manage', ...integrationRights);
      const actor =
        'integration:' +
        spec.key +
        ':' +
        sha256Json([
          scope.space.id,
          scope.who.actor,
          request,
          spec.key,
          spec.channel,
          spec.agent,
          spec.platform,
          spec.destination
        ]).slice(0, 32);
      const change: GrantRequest = ['grant', spec.channel, actor, ...integrationRights];
      const receipt = await this.mutation(scope, request, change, async (saved, prepare) => {
        checkGrantPreview(saved, expected, grants);
        this.installations.reserve(scope.space.id, spec);
        const active = grants.find(g => serviceGrant(g)?.key === spec.key);
        if (active && !sameGrant(active, actor, spec.channel, integrationRights))
          throw new Error('This installation already has an active grant. Review it in Manage grants.');
        prepare(change);
        const grant = active ?? await createUserGrant(scope.api, actor, spec.channel, integrationRights);
        return { id: grant.id, target: actor, pattern: spec.channel, can: [...integrationRights] };
      });
      this.installations.rememberGrant(scope.space.id, spec.key, receipt.id);
      return receipt;
    });
  }
  integrationStatus(reader: SpaceReader, name: string, channel: string) {
    return this.useChannel(reader, name, channel, 'read', [], async (scope) => {
      const grants = await nativeGrants(scope.api);
      const { watchers } = await scope.api<{
        watchers: { owner: string; watch: Record<string, unknown>; sync: { key: string; platform: string }[] }[];
      }>('/watchers');
      return this.installations.list(scope.space.id, channel).map((spec) => {
        const current = grants.find((g) => serviceGrant(g)?.key === spec.key);
        const actor = current && serviceGrant(current)!.actor;
        const source = spec.platform==='linear' ? this.linearSource(scope.space.name,spec) : undefined;
        const reg = actor && watchers.find((w) => w.owner === boardPrincipal(actor));
        return {
          ...spec,
          grant: current?.id ?? null,
          linearSource: !!source,
          linearMirror: source && this.linearMirrors?.status(source,scope.space.id,current?.id??null),
          watch: reg ? reg.watch : {},
          sync: reg ? reg.sync : [],
          history: this.installations.history(scope.space.id, spec.key)
        };
      });
    });
  }
  private mirrorAudience(scope:Scoped){return JSON.stringify([scope.space.id,scope.service?.grant,scope.who.member,scope.who.version]);}
  private useMirror<T>(source:LinearSource,binding:MirrorBinding,work:(scope:Scoped)=>Promise<T>){
    return this.use({installationAgent:binding.agent},source.board,'write',async scope=>{
      if(scope.space.id!==binding.space||scope.service?.installation.platform!=='linear'||this.archives.state(scope.space.id,source.channel).archived)throw denied();
      return work(scope);
    },{key:source.installation,channel:source.channel,grant:binding.grant});
  }
  changeLinearMirror(reader:SpaceReader,name:string,binding:Required<IntegrationBinding>,version:number,action:'start'|'stop'|'retry'){
    if(!reader.member)throw denied();
    return this.use(reader,name,'write',async scope=>{
      if (!scope.me.can['*']?.includes('manage')) throw denied();
      await channelAccess(scope.api, binding.channel, 'manage');
      const active=await this.activeIntegration(scope.authority,scope.space,binding);
      const source=this.linearSource(scope.space.name,active.installation);
      if(active.installation.platform!=='linear'||!source?.webhookSecretEnv||!this.linearMirrors)throw denied();
      if(action==='retry')this.linearMirrors.retry(source,scope.space.id,active.grant,version);
      else this.linearMirrors.change(source,scope.space.id,active.grant,active.installation.agent,version,action==='start');
      return this.linearMirrors.status(source,scope.space.id,active.grant)!;
    });
  }
  private linearSource(name: string, spec: Installation) {
    return this.linearSources.find(s => s.board === name && s.channel === spec.channel && s.installation === spec.key);
  }
  async linearRead(reader: SpaceReader, name: string, binding: IntegrationBinding, target: string, cursor?: string) {
    const authorize = () => this.use(reader, name, 'read', async scope => {
      let service = scope.service;
      if (reader.member) {
        if (!scope.me.can['*']?.includes('manage')) throw denied();
        await channelAccess(scope.api, binding.channel, 'manage');
        if (this.guests.isGuest(scope.space.id, scope.who.actor)) throw denied();
        service = await this.activeIntegration(scope.authority,scope.space,binding);
      }
      if (service?.installation.platform !== 'linear') throw denied();
      const { installation: spec, grant } = service;
      const source = this.linearSource(scope.space.name,spec);
      if (!source) throw denied();
      const worker = this.board.agentAccess.enabledWorker(spec.agent);
      if (!worker || this.guests.isGuest(scope.space.id,'agent:'+spec.agent) ||
        !await this.board.postAccess(worker.owner,this.forum,'read')) throw denied();
      const audience = JSON.stringify([scope.space.id,grant,scope.who.actor,scope.who.version,worker.owner,worker.accessVersion]);
      return {source,audience};
    },reader.member ? undefined : binding);
    const initial = await authorize();
    // The provider may take seconds. Release the Board lock so withdrawal can take effect while it runs.
    const page = await readLinearSource(initial.source,initial.audience,target,cursor,this.linearHTTP);
    if ((await authorize()).audience !== initial.audience) throw denied();
    return page;
  }
  integrationAccess(reader: SpaceReader, name: string, key: string, channel: string) {
    return this.use(
      reader,
      name,
      'read',
      async ({ space, service }) => ({ boardId: space.id, grant: service?.grant, installation: service?.installation }),
      { key, channel }
    );
  }
  policy(reader: SpaceReader, name: string) {
    return this.use(reader, name, 'read', async ({ api, space }) => {
      const all = await nativeGrants(api);
      return {
        version: sha256Json(all),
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
      const change = ['revoke', id] satisfies SpaceWrite;
      return this.mutation(scope, request, change, async (saved, prepare) => {
        checkGrantPreview(saved, expected, grants);
        const target = grants.find((g) => g.id === id);
        if (!target && !saved) throw denied();
        if (target) {
          if (target.principals.some((p) => p.kind === 'everyone') || foundingGrant(target, scope.space))
            throw new Error('This grant protects the private audience or the founding manager.');
          prepare(change);
          const principal =
            target.principals.length === 1 && target.principals[0]?.kind === 'user'
              ? target.principals[0].userId
              : undefined;
          const gen = principal && managedGeneration('vercel:user:' + principal);
          const watcher = gen ? this.watchers.get(gen) : null;
          if (
            watcher?.space === scope.space.id &&
            watcher.grantId === id &&
            sameGrant(target, watcherIdentity(watcher.gen), watcher.channel, watcherRights)
          ) {
            await channelAccess(scope.api, watcher.channel, 'manage');
            await this.check(reader, 'write');
            this.watchers.stop(watcher.gen, 'Channel grant withdrawn', scope.who.actor);
            await this.watcherApi(scope.authority, watcherIdentity(watcher.gen))('/watchers', { watch: {}, sync: [] });
          }
          const service = serviceGrant(target);
          if (service) {
            const installation = this.installations.get(scope.space.id, service.key);
            if (!installation || !sameGrant(target, service.actor, installation.channel, integrationRights))
              throw denied();
            await channelAccess(scope.api, installation.channel, 'manage');
            await this.check(reader, 'write');
            this.installations.rememberGrant(scope.space.id, service.key, target.id);
            await native(scope.authority, service.actor, '/watchers', { watch: {}, sync: [] });
          }
          await scope.api('/grants/' + id + '/revoke', {});
        }
        this.linearMirrors?.withdraw(scope.space.id,id);
        return { revoked: id };
      });
    });
  }
  schedules(reader: SpaceReader, name: string, channel: string, re?: string, all = false) {
    return this.useChannel(reader, name, channel, 'read', [], async ({ api }) => {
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
    return this.useChannel(reader, name, channel, 'write', ['post'], async (scope) => {
      if (re) await exactMessage(scope.api, channel, re);
      return this.mutation(
        scope,
        request,
        ['schedule', channel, re ?? '', JSON.stringify(draft)],
        async (saved, prepare) => {
          if (saved) {
            const prior = await recoverSchedule(scope.api, scope.who.actor, channel, saved[2]);
            if (prior) return prior;
          }
          this.archives.requireOpen(scope.space.id,channel);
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
    return this.useChannel(reader, name, channel, 'write', [], async ({ api }) => {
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
  private watcherApi(authority: BoardAuthority, actor: string, check?: () => Promise<void>) {
    return async <T>(path: string, body?: unknown, profile?: string): Promise<T> => {
      if (check) await check();
      const r = await authority.request(actor, path, nativeRequest(body, profile));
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
  private async managerPresent(authority: BoardAuthority, w: ManagedWatcher) {
    if (w.approver.startsWith('agent:') && !this.board.decisions.ownsAgent(w.member, w.approver.slice(6))) return false;
    if (!(await this.board.postAccess(w.member, this.forum, 'write'))) return false;
    const api = this.watcherApi(authority, w.approver);
    try {
      const rights = await api<Explain>('/grants/explain?' + new URLSearchParams({ channel: w.channel }));
      return (!w.approver.startsWith('agent:') || this.board.decisions.ownsAgent(w.member,w.approver.slice(6))) && hasChannelRights(rights.can, watcherManagerRights);
    } catch (e) {
      if (e instanceof WatchRequestError && [403, 404].includes(e.status)) return false;
      throw e;
    }
  }
  private async runWatcher(space: Space, authority: BoardAuthority, w: ManagedWatcher, pull: boolean) {
    const identity = watcherIdentity(w.gen),
      system = this.watcherApi(authority, 'space:' + space.id);
    const grants = (await system<{ grants: GrantView[] }>('/grants')).grants;
    const grant = grants.find((g) => sameGrant(g, identity, w.channel, watcherRights));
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
      const accepted = grant ?? await createUserGrant(this.watcherApi(authority, w.approver, verify), identity, w.channel, watcherRights);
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
  private channelWatcher(scope: Scoped, path: string, gen: string) {
    const watcher = this.watchers.get(gen);
    if (!watcher || watcher.space !== scope.space.id || watcher.channel !== path) throw denied();
    return watcher;
  }
  listWatchers(reader: SpaceReader, name: string, path: string, before?: string) {
    return this.useChannel(reader, name, path, 'read', ['manage'], scope => {
      const page = this.watchers.list(scope.space.id, path, before);
      return { ...page, items: page.items.map((w) => this.watchView(w)) };
    });
  }
  inspectWatcher(reader: SpaceReader, name: string, path: string, gen: string, before?: string) {
    return this.useChannel(reader, name, path, 'read', ['manage'], scope => {
      const watcher = this.channelWatcher(scope, path, gen);
      return { ...this.watchView(watcher), ...this.watchers.effects(gen, before) };
    });
  }
  previewWatcher(reader: SpaceReader, name: string, path: string, input: unknown) {
    return this.useChannel(reader, name, path, 'read', watcherManagerRights, async (scope) => {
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
    return this.useChannel(reader, name, path, 'write', watcherManagerRights, async (scope) => {
      this.archives.requireOpen(scope.space.id,path);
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
    return this.useChannel(reader, name, path, 'write', ['manage'], async (scope) => {
      this.channelWatcher(scope, path, gen);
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
    return this.useChannel(reader, name, path, 'write', watcherManagerRights, async (scope) => {
      this.archives.requireOpen(scope.space.id,path);
      const w = this.channelWatcher(scope, path, gen);
      if (w.state !== 'active' || !(await this.managerPresent(scope.authority, w))) throw denied();
      const grant = (await nativeGrants(this.watcherApi(scope.authority, 'space:' + scope.space.id))).find(
        (g) => g.id === w.grantId
      );
    if (!grant || !sameGrant(grant, watcherIdentity(gen), path, watcherRights)) throw denied();
      const api = this.watcherApi(scope.authority, watcherIdentity(gen), async () => {
        await this.check(reader, 'write');
      });
      if ((JSON.parse(w.spec) as WatchSpec).event !== 'message.posted')
        throw Error('Only a message.posted watcher responds to reminders.');
      return this.watchers.remind(w, scope.who.actor, digestRequest(request), text, delay, api);
    });
  }
  rules(reader: SpaceReader, name: string, path: string) {
    return this.useChannel(reader, name, path, 'read', ['manage'], async (scope) => {
      return {
        ...this.postingRules.current(scope.space.id, path),
        history: this.postingRules.history(scope.space.id, path)
      };
    });
  }
  previewRule(reader: SpaceReader, name: string, path: string, input: unknown) {
    return this.useChannel(reader, name, path, 'read', ['manage'], async (scope) => {
      const change = postingRule(input);
      const preview = this.postingRules.preview(scope.space.id, path, change);
      const source = change.action === 'remove' || change.source === 'all' ? 'api' : change.source;
      const page = await scope.api<{ messages: MessageView[] }>(
        '/messages?' + new URLSearchParams({ channel: path, limit: '20' })
      );
      const samples = page.messages
        .filter((m) => !m.deleted && m.channel === path)
        .map((m) => {
          const result = evaluateRules(preview.rules, source, 'post', m.text, m.attachments.length > 0);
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
    return this.useChannel(reader, name, path, 'read', ['manage'], async (scope) => {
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
    return this.useChannel(reader, name, path, 'write', ['manage'], async (scope) => {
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
  command(reader: SpaceReader, [verb = '', ...values]: string[], request: string, cursor?: unknown, signal?: AbortSignal) {
    if (verb === 'profile' || verb === 'picture') {
      const target = profileTarget.safeParse(values);
      if (target.success) return this.profile(reader, ...target.data, undefined, undefined, signal)
        .then(profile => verb === 'picture' ? this.board.profiles.pictures.response(profile) : profile);
    }
    const command = spaceCommands.get(verb);
    if (!command?.observer && reader.credential && this.board.agentAccess.enrollment(reader.credential, 'reader')) throw denied();
    if (!command) throw Error(spaceUsage);
    return command.run({ spaces: this, reader, request, get cursor() {
      if (cursor == null || typeof cursor === 'string') return cursor ?? undefined;
      throw Error('Supply a named Board cursor from the previous response.');
    } }, values);
  }
  async close() {
    this.closed = true;
    await this.linearMirrors?.close();
    await this.watchers.close();
    await this.timers.close();
    await this.queues.settled();
  }
}

type CommandContext = { spaces: BoardSpaces; reader: SpaceReader; request: string; cursor?: string };
const parseRoute = commandRoute<CommandContext>(spaceUsage);
function spaceCommand(observer: boolean) {
  return <A extends unknown[], R>(schema: z.ZodType<A>, handle: (ctx: CommandContext, args: A) => R, usage?: string) =>
    ({ observer, run: parseRoute(schema, handle, usage) });
}
const inspect = spaceCommand(true), worker = spaceCommand(false);
const text = z.string(), word = text.min(1), scope = [word, word] as const;
const profileTarget = z.tuple([text, text]);
const board = z.tuple([word]), channel = z.tuple(scope), prefix = z.tuple([word, text.optional()]);
const one = z.tuple([...scope, text]), two = z.tuple([...scope, text, text]), three = z.tuple([...scope, text, text, text]);
const revision = text.regex(/^\d+$/).transform(Number), keepDocument = z.literal('keep-target-doc').optional();
const json = (raw: string): unknown => JSON.parse(raw);
function threadSubscription(follow: boolean) {
  return worker(z.tuple([...scope, word]), ({ spaces, reader }, args) => spaces.followThread(reader, ...args, follow));
}
function changeMember(add: boolean) {
  return worker(z.tuple([...scope, word, revision.optional()]), ({ spaces, reader, request }, [name, path, principal, expected]) =>
    spaces.memberChange(reader, name, path, principal, add, expected === undefined ? undefined : { expected, request }));
}
function archive(archived: boolean) {
  return worker(z.tuple([...scope, revision]), ({ spaces, reader, request }, args) =>
    spaces.changeArchive(reader, ...args, archived, request));
}
function compose(verb: 'post' | 'mention' | 'reply') {
  return worker(channel.rest(text), ({ spaces, reader, request }, [board, path, ...content]) => {
    const [target, ...remainder] = content;
    const args = verb === 'post' ? content : remainder;
    const [body, flag, name, avatar] = args;
    if (target === undefined || body === undefined || (args.length > 1 && (flag !== '--as' || name === undefined || args.length > 4)))
      throw Error('Use space post BOARD CHANNEL TEXT, space mention BOARD CHANNEL TARGET TEXT or space reply BOARD CHANNEL PARENT TEXT, optionally with --as NAME.');
    const as = name === undefined ? undefined : displayProfile(name, avatar === 'remove' ? null : avatar);
    if (verb === 'reply') return spaces.reply(reader, board, path, target, body, request, as);
    return spaces.post(reader, board, path, body, request, verb === 'mention' ? target : undefined, as);
  });
}
const spaceCommands = new Map(Object.entries({
  'export-history': inspect(z.tuple([text, text, text]), ({ spaces, reader }, args) => spaces.exportResponse(reader, ...args),
    'Use space export-history BOARD CHANNEL CONFIRMATION --output PATH.'),
  file: inspect(z.tuple([text, text, text, text]), ({ spaces, reader }, args) => spaces.fileResponse(reader, ...args),
    'Use space file BOARD CHANNEL MESSAGE FILE --output PATH.'),
  list: inspect(z.tuple([]), ({ spaces, reader, cursor }) => spaces.list(reader, cursor)),
  info: inspect(board, ({ spaces, reader }, [name]) => spaces.info(reader, name)),
  create: worker(board, ({ spaces, reader }, [name]) => spaces.create(reader, name)),
  grants: worker(board, ({ spaces, reader }, [name]) => spaces.grants(reader, name)),
  schemas: inspect(board, ({ spaces, reader }, [name]) => spaces.schemas(reader, name)),
  schema: inspect(channel, ({ spaces, reader }, args) => spaces.schema(reader, ...args)),
  'register-schema': worker(channel, ({ spaces, reader }, [name, raw]) => spaces.registerSchema(reader, name, json(raw))),
  unread: worker(z.tuple([word, text.optional(), text.optional()]), ({ spaces, reader, cursor }, [name, path, message]) =>
    spaces.unread(reader, name, path, message, cursor)),
  'mark-read': worker(channel, ({ spaces, reader }, args) => spaces.markRead(reader, ...args)),
  'follow-thread': threadSubscription(true),
  'mute-thread': threadSubscription(false),
  mentions: worker(prefix, ({ spaces, reader, cursor }, [name, path]) => spaces.mentions(reader, name, path, cursor)),
  'read-mention': worker(z.tuple([...scope, word, revision]), ({ spaces, reader }, args) => spaces.openMention(reader, ...args)),
  channels: inspect(prefix, ({ spaces, reader, cursor }, [name, path]) => spaces.channels(reader, name, path, cursor)),
  candidates: worker(z.tuple([...scope, text.optional()]), ({ spaces, reader, cursor }, [name, path, filter]) =>
    spaces.candidates(reader, name, path, filter, cursor)),
  profiles: worker(channel, ({ spaces, reader }, args) => spaces.composerProfiles(reader, ...args)),
  threads: inspect(channel, ({ spaces, reader, cursor }, args) => spaces.threads(reader, ...args, cursor)),
  thread: inspect(z.tuple([...scope, word]), ({ spaces, reader, cursor }, args) => spaces.thread(reader, ...args, cursor)),
  post: compose('post'),
  mention: compose('mention'),
  reply: compose('reply'),
  members: inspect(z.tuple([...scope, text.optional()]), ({ spaces, reader, cursor }, [name, path, group]) =>
    spaces.members(reader, name, path, cursor, group)),
  'member-add': changeMember(true),
  'member-remove': changeMember(false),
  'channel-info': inspect(channel, ({ spaces, reader }, args) => spaces.channelInfo(reader, ...args)),
  archive: archive(true),
  reopen: archive(false),
  'preview-export': worker(channel, ({ spaces, reader }, args) => spaces.previewExport(reader, ...args)),
  'preview-history': worker(z.tuple([...scope, text, keepDocument]), ({ spaces, reader }, [name, path, source, keep]) =>
    spaces.transferHistory(reader, name, path, source, undefined, !!keep)),
  'import-history': worker(z.tuple([...scope, text, text, keepDocument]), ({ spaces, reader }, [name, path, source, confirm, keep]) =>
    spaces.transferHistory(reader, name, path, source, confirm, !!keep)),
  'search-history': worker(one, ({ spaces, reader, cursor }, args) => spaces.searchHistory(reader, ...args, cursor)),
  watchers: worker(channel, ({ spaces, reader, cursor }, args) => spaces.listWatchers(reader, ...args, cursor)),
  watcher: worker(one, ({ spaces, reader, cursor }, args) => spaces.inspectWatcher(reader, ...args, cursor)),
  'preview-watcher': worker(one, ({ spaces, reader }, [name, path, raw]) => spaces.previewWatcher(reader, name, path, json(raw))),
  'install-watcher': worker(two, ({ spaces, reader, request }, [name, path, expected, raw]) =>
    spaces.installWatcher(reader, name, path, json(raw), expected, request)),
  'stop-watcher': worker(one, ({ spaces, reader }, args) => spaces.stopWatcher(reader, ...args)),
  'remind-watcher': worker(three, ({ spaces, reader, request }, args) => spaces.remindWatcher(reader, ...args, request)),
  rules: worker(channel, ({ spaces, reader }, args) => spaces.rules(reader, ...args)),
  'preview-rule': worker(one, ({ spaces, reader }, [name, path, raw]) => spaces.previewRule(reader, name, path, json(raw))),
  'apply-rule': worker(two, ({ spaces, reader, request }, [name, path, version, raw]) =>
    spaces.applyRule(reader, name, path, Number(version), json(raw), request)),
  'test-rules': worker(three, ({ spaces, reader }, args) => spaces.testRules(reader, ...args)),
  schedules: worker(z.tuple([...scope, text.optional(), text.optional()]), ({ spaces, reader }, [name, path, state, message]) => {
    if (state && !['pending', 'all'].includes(state)) throw Error('Choose pending or all for schedules.');
    return spaces.schedules(reader, name, path, message, state === 'all');
  }),
  'cancel-schedule': worker(one, ({ spaces, reader }, args) => spaces.cancelSchedule(reader, ...args)),
  integrations: worker(channel, ({ spaces, reader }, args) => spaces.integrationStatus(reader, ...args)),
  'linear-read': worker(two, ({ spaces, reader, cursor }, [name, channel, key, query]) => spaces.linearRead(reader, name, { channel, key }, query, cursor)),
  'integration-access': worker(one, ({ spaces, reader }, [name, channel, key]) => spaces.integrationAccess(reader, name, key, channel)),
  install: worker(z.tuple([...scope, text, text, text, text]), ({ spaces, reader, request }, [name, channel, key, platform, agent, destination]) =>
    spaces.install(reader, name, { channel, key, platform, agent, destination }, request)),
  references: worker(one, ({ spaces, reader, cursor }, args) => spaces.references(reader, ...args, cursor)),
  'open-reference': worker(two, ({ spaces, reader }, args) => spaces.openReference(reader, ...args)),
  message: inspect(one, ({ spaces, reader }, args) => spaces.message(reader, ...args)),
  history: inspect(channel, ({ spaces, reader, cursor }, args) => spaces.history(reader, ...args, cursor)),
  access: inspect(channel, ({ spaces, reader }, args) => spaces.explain(reader, ...args)),
  revoke: worker(channel, ({ spaces, reader, request }, args) => spaces.revoke(reader, ...args, request)),
  channel: worker(z.tuple([...scope, z.literal('private').optional()]), ({ spaces, reader, request }, [name, path, visibility]) =>
    spaces.channel(reader, name, path, !!visibility, request)),
  grant: worker(two, ({ spaces, reader, request }, args) => spaces.grant(reader, ...args, request))
}));
