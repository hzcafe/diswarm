import { LinearProjection } from './board-linear-events.js';
import { LinearMirrors, type MirrorBinding } from './board-linear-mirror.js';
import { readLinearSource, type LinearRequest, type LinearSource } from './board-linear.js';
import { displayHeader, displayProfile, type DisplayProfile } from './board-display-profile.js';
import { ProfileActivity, profileActor } from './board-profiles.js';
import type { StartingChannel } from './board-enrollment-invites.js';
import { groupChoices, mentionCandidates, mentionGroups, pickerQuery, type MentionOption } from './board-mention-picker.js';
import { settleTypedMentions, unresolvedTypedNames } from './board-typed-mentions.js';
import { channelReferences, resolveReferences, uniqueDestination, type Destination } from './board-references.js';
import { ChannelReads, type ReadCapture } from './board-channel-reads.js';
import { ChannelMentions } from './board-channel-mentions.js';
import { activityMentions } from './board-activity.js';
import { ChannelMembers, type ChannelMember } from './board-channel-members.js';
import { ChannelArchives, archivedMessage } from './board-channel-archive.js';
import { personalChannels, type LayoutEdit } from './board-channel-groups.js';
import { ChannelAnalytics } from './board-channel-analytics.js';
import { checkAnalyticsWindow } from './board-analytics-window.js';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { channelMessagePages, exportChannel, exportMessages, exportReactionTimes } from './board-channel-export.js';
import { HttpError } from '@vercel/board';
import type { ChannelView, GrantView, Mentioned, MessageView, ScheduleView, SchemaView } from '@vercel/board';
import { BoardGuests, type GuestAction, type GuestPanel } from './board-guests.js';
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

type Authority = Awaited<ReturnType<typeof openBoardAuthority>>;
export type SpaceReader = { member: string; context?: string; credential?: never } | { credential: string; member?: never };
// Minted only by the host after a verified webhook selects an approved installation.
type ServiceReader = {installationAgent:string; credential?:never; member?:never; context?:never};
type CheckedReader = SpaceReader | ServiceReader;
type Space = { id: string; name: string; owner: string; ready: number };
type Who = { actor: string; member: string; version?: number; readOnly?: boolean };
type Mode = 'read' | 'write';
// Only the Discord autocomplete handler can supply live effective permissions for this request.
type PickerInteraction = {signal:AbortSignal; member:string; forum:string; verifiedRead:boolean};
type Rights = 'read' | 'post' | 'react' | 'label' | 'manage' | 'sync';
type Explain = { channel: string; pattern: string | null; can: Rights[] };
type Me = { actor: string; can: Record<string, Rights[]> };
type NativeRequest = <T>(path: string, body?: unknown) => Promise<T>;
type Scoped = {
  authority: Authority;
  space: Space;
  who: Who;
  me: Me;
  api: <T>(path: string, body?: unknown, profile?: DisplayProfile) => Promise<T>;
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
async function native<T>(mount: Authority, actor: string, path: string, body?: unknown, profile?: DisplayProfile): Promise<T> {
  const response = await mount.request(
    actor,
    path,
    { method: body === undefined ? 'GET' : 'POST',
      headers: { ...(body === undefined ? {} : {'content-type': 'application/json'}),
        ...(profile ? {'x-board-profile': displayHeader(profile)} : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) }
  );
  const result = await response.json();
  if (!response.ok) {
    if ([401, 403, 404].includes(response.status)) throw denied();
    if (response.status === 422 && ['dropped','recipient_unavailable'].includes(result.error?.code)) throw Error(result.error.message);
    throw new Error('Board rejected the request (' + (result.error?.code ?? response.status) + ').');
  }
  return result as T;
}
const nativeGrants = (api: NativeRequest) => api<{ grants: GrantView[] }>('/grants').then((r) => r.grants);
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
async function exactMessage(api: NativeRequest, path: string | undefined, id: string, includeRemoved = false) {
  if (path !== undefined) await requireRead(api, path);
  if (!/^[1-9][0-9]{0,14}$/.test(id)) throw denied();
  // A direct native read catches the projection up to this ID on a newly reopened store.
  const thread = await api<{ message: MessageView; replies: MessageView[] }>('/messages/' + id + '?limit=1');
  if (path === undefined) {
    path = thread.message.channel;
    await requireRead(api, path);
  } else if (thread.message.channel !== path) throw denied();
  let message = [thread.message, ...thread.replies].find((m) => m.id === id);
  if (!message) {
    const query = new URLSearchParams({ channel: path, after: String(Number(id) - 1), limit: '1' });
    message = (await api<{ messages: MessageView[] }>('/messages?' + query)).messages[0];
  }
  if (message?.id !== id || message.channel !== path || (message.deleted && !includeRemoved)) throw denied();
  return message;
}
async function readableChannels(api: NativeRequest) {
  const readable = new Set<string>();
  const query = new URLSearchParams({ limit: '100' });
  for (;;) {
    const page = await api<{ channels: ChannelView[]; next: string | null }>('/channels?' + query);
    for (const channel of page.channels) readable.add(channel.path);
    if (!page.next) break;
    if (query.get('after') === page.next) throw Error('The channel cursor stopped advancing.');
    query.set('after', page.next);
  }
  return readable;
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
  private readonly guests: BoardGuests;
  private readonly imported: BoardChannelHistory;
  private readonly installations: BoardInstallations;
  private readonly timers: BoardScheduleTimers;
  private readonly watchers: BoardWatchers;
  private readonly postingRules: BoardPostingRules;
  private readonly readPositions: ChannelReads;
  private readonly mentionRecords: ChannelMentions;
  private readonly pickedWrites = new WeakMap<Authority,{path:string;actor:string;target:string}>();
  private readonly participants: ChannelMembers;
  private readonly archives: ChannelArchives;
  private queues = new Map<string, Promise<void>>();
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
    const uploadColumns = this.store.db.query<{ name: string }, []>('PRAGMA table_info(board_space_uploads)').all();
    if (!uploadColumns.some((c) => c.name === 'actor'))
      this.store.db.transaction(() => {
        this.store.db.exec(
          'ALTER TABLE board_space_uploads ADD COLUMN actor TEXT; ALTER TABLE board_space_uploads ADD COLUMN created REAL'
        );
      })();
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
      return { actor: 'discord:' + reader.member, member: reader.member, version: state.version };
    }
    if ('installationAgent' in reader) {
      const agent = this.store.db.query<{owner:string;accessVersion:number},[string,string]>(
        'SELECT owner,accessVersion FROM board_enabled_agents WHERE forum=? AND agent=?'
      ).get(this.forum,reader.installationAgent);
      if(!agent)throw denied();
      return {actor:'agent:'+reader.installationAgent,member:agent.owner,version:agent.accessVersion};
    }
    const token = reader.credential!;
    const pair = this.board.decisions.knownEnrollment(token);
    if (pair) return { actor: 'agent:' + pair.agent, member: pair.owner, version: pair.accessVersion };
    const observer = this.board.decisions.readerEnrollment(token);
    if (!observer) throw denied();
    return { actor: 'agent:' + observer.agent, member: observer.owner, version: observer.accessVersion, readOnly: true };
  }
  private async check(reader: CheckedReader, mode: Mode) {
    const before = this.who(reader);
    if (before.readOnly && mode === 'write') throw denied();
    if (!(await this.board.postAccess(before.member, this.forum, mode))) throw denied();
    if (reader.member && reader.context && reader.context !== this.forum &&
        !(await this.board.postAccess(reader.member, reader.context, 'read'))) throw denied();
    const after = this.who(reader);
    if (after.actor !== before.actor || after.member !== before.member || after.version !== before.version) throw denied();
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
    const running = (this.queues.get(name) ?? Promise.resolve()).then(async()=>{
      count.queued--;count.active++;
      try {return await work();} finally {count.active--;}
    });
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
  private async mount<T>(space: Space, work: (authority: Authority) => Promise<T>, recoverSchedules = false, readerActor?: string) {
    const guestCan = this.guests.policy(space.id);
    const authority: Authority = await openBoardAuthority(
      join(this.dir, 'board', 'spaces', this.forum, space.id),
      {
        recoverSchedules, readerActor, guestCan,
        mentionAudience: (channel,text,principal)=>this.captureMentions(space,authority,channel,text,display(principal)),
        settleChannelMentions: (path, text, native) => {
          const beforeNames = new Map<string, Promise<boolean>>(), beforeDelivery = new Map<string, Promise<boolean>>();
          return settleTypedMentions(text, native, {
            store: this.store, forum: this.forum, space: space.id, path, people: this.allowedPeople,
            syncMembers: () => this.participants.sync(space.id, this.nativeDir(space.id)),
            visibleNames: async id => (await this.visibleParticipant(authority, path, 'discord:' + id, beforeNames))
              ? this.board.directoryNames('actor', id) : [],
            visible: actor => this.visibleParticipant(authority, path, actor, beforeDelivery)
          });
        },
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
                .query<{ owner: string }, [string, string]>('SELECT owner FROM board_enabled_agents WHERE forum=? AND agent=?')
                .get(this.forum, agent)?.owner;
          }
          if (actor.startsWith('integration:')) {
            const installed = this.installations.get(space.id, actor.split(':')[1]!);
            if (installed && guestCan?.('agent:'+installed.agent)) return false;
          }
          if (!member || !(await this.board.postAccess(member, this.forum, 'write'))) return false;
          if (actor.startsWith('discord:')) return true;
          const agent = actor.startsWith('agent:') ? actor.slice(6) : this.installations.get(space.id,actor.split(':')[1]!)?.agent;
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
  private async sealed(space: Space, authority: Authority) {
    const { grants } = await native<{ grants: GrantView[] }>(authority, space.owner, '/grants');
    if (grants.some((g) => ['g1', 'g2', 'g3'].includes(g.id)) || !grants.some((g) => foundingGrant(g, space)))
      throw new Error('The named Board authority failed its grant check. Restore its original storage.');
  }
  private async startingRights(scope: Scoped, path: string) {
    const { can } = await requireRead(scope.api, path);
    if (!(await occupied(scope.api, path))) throw denied();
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
          await requireRead(scope.api, channel.path);
          if (!(await occupied(scope.api, channel.path))) throw denied();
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
    // Hold each authority in the same order. A permission change cannot interleave between the last
    // native check and the transaction that creates the identity, guest grants and use receipt.
    const groups = new Map<string, StartingChannel[]>();
    for (const channel of channels) {
      const name = boardName(channel.board);
      const group = groups.get(name);
      if (group) group.push(channel);
      else groups.set(name, [channel]);
    }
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
        const rights = await requireRead(api,path);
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
  private async activeIntegration(authority: Authority, space: Space, binding: IntegrationBinding) {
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
      !sameGrant(g, actor, spec.channel, [...integrationRights])
    )
      throw denied();
    return { actor, installation: spec, grant: g.id };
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
      if (
        needed === 'read' &&
        interaction?.verifiedRead &&
        interaction.forum === this.forum &&
        reader.member === interaction.member
      )
        return this.who(reader);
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
        if (binding && (who.readOnly || this.guests.isGuest(space.id,who.actor))) throw denied();
        const service = binding && (await this.activeIntegration(authority, space, binding));
        if (service && who.actor !== 'agent:' + service.installation.agent) throw denied();
        const actor = service?.actor ?? who.actor;
        const api = async <R>(path: string, body?: unknown, profile?: DisplayProfile) => {
          const current = body === undefined ? this.who(reader) : await this.check(reader, 'write');
          if (who.actor !== current.actor || who.version !== current.version) throw denied();
          try {
            return await native<R>(authority, actor, path, body, profile);
          } finally {
            if (body !== undefined) this.board.spaceChanged(space.id);
          }
        };
        const me = await api<Me>('/me');
        if (!Object.values(me.can).some((perms) => perms.includes('read'))) throw denied();
        if (!who.readOnly) this.readPositions.enroll(space.id, actor, this.nativeDir(space.id));
        return work({
          space,
          who: { ...who, actor },
          api,
          me,
          authority,
          installation: service?.installation,
          grant: service?.grant
        });
      }, false, who.readOnly ? who.actor : undefined);
      const current = await readAccess('read');
      if (current.actor !== who.actor || current.version !== who.version) throw denied();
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
        if (scope.grant && response.ok) this.installations.observe(id, scope.grant, init.method!, route, data, bytes);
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
          }, false, who.readOnly ? who.actor : undefined).catch(() => {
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
    const current = await this.check(reader, 'read');
    if (current.actor !== who.actor || current.version !== who.version) throw denied();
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
    const rights = await requireRead(api, path);
    if (!this.operators.includes(who.member) || !me.can['*']?.includes('manage') || !rights.can.includes('manage'))
      throw denied();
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
      if (post && post !== this.forum && !(await this.board.postAccess(scope.who.member, post, 'read'))) throw denied();
      const live = await exportMessages(scope.api, path);
      const receipt = this.imported.receipt(scope.space.id, path);
      const revision = hash(
        JSON.stringify([
          scope.space.id,
          scope.who.actor,
          receipt?.digest,
          receipt?.document,
          live.map((m) => [m.id, m.version])
        ])
      );
      return { live, receipt, revision };
    };
    const state = await this.use(reader, name, 'read', async (scope) => {
      const current = await capture(scope);
      const { space, who } = scope;
      const channelKey = Number.parseInt(hash(JSON.stringify([space.id, path])).slice(0, 13), 16) || 1;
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
    // Checksumming a large bundle must not hold up other writers on the Board.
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
      const expected = hash(
        JSON.stringify(['msgboard-channel-v1', this.forum, space.id, path, who.actor, digest, keepDoc])
      );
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
          if (origin) await requireRead(api, exact(origin));
          const actor = target === 'me' ? who.actor : target;
          if (!profileActor(actor)) throw denied();
          const activity = new ProfileActivity(actor),
            paths: string[] = [];
          let after: string | null = null;
          do {
            signal.throwIfAborted();
            const page: { channels: ChannelView[]; next: string | null } = await api(
              '/channels?' + new URLSearchParams({ limit: '100', ...(after ? { after } : {}) })
            );
            for (const { path } of page.channels) {
              await requireRead(api, path);
              paths.push(path);
              for await (const rows of channelMessagePages(api, path)) {
                signal.throwIfAborted();
                for (const m of rows) activity.add(display(m.by.principal), path, Date.parse(m.createdAt),m.by.profile);
              }
            }
            if (after && after === page.next) throw Error('The channel cursor stopped advancing.');
            after = page.next;
          } while (after);
          this.board.profiles.visible(who.actor, actor, activity.authors);
          const names = actor.startsWith('discord:')
            ? await this.board.directoryNames('actor', actor.slice(8))
            : [];
          if (context && !(await this.board.postAccess(who.member, context, 'read'))) throw denied();
          for (const path of paths) await requireRead(api, path);
          if (origin) await requireRead(api, origin);
          await this.check(reader, 'read');
          signal.throwIfAborted();
          return this.board.profiles.view(who.actor, actor, activity.authors, activity.result(), names[0]);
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
      const analytics=new ChannelAnalytics(from,to,enrolled,api,display), paths=new Set<string>();
      if(path!==undefined)paths.add(path);
      else {
        let after:string|null=null;
        do{
          const query=new URLSearchParams({limit:'100',...(after?{after}:{})});
          const page:{channels:ChannelView[];next:string|null}=await api('/channels?'+query);
          for(const c of page.channels) paths.add(c.path);
          if(after && after===page.next) throw Error('The channel cursor stopped advancing.');
          after=page.next;
        }while(after);
      }
      const uploaded=this.store.db.query<{actor:string;created:number},[string,string,string]>(
        'SELECT actor,created FROM board_space_uploads WHERE space=? AND channel=? AND id=? AND actor IS NOT NULL');
      for(const channel of paths) {
        await requireRead(api,channel);
        const receipt=this.imported.receipt(space.id,channel);
        const archive=receipt?{manifest:await readBundleManifest(this.dir,this.forum,receipt.digest),keepDoc:receipt.document==='keep target document'}:undefined;
        await analytics.channel(channel,id=>uploaded.get(space.id,channel,id),archive);
      }
      for(const channel of paths)await requireRead(api,channel);
      scoped.throwIfAborted();
      return analytics.result();
    }),signal);
  }
  searchHistory(reader: SpaceReader, name: string, path: string, query: string, after = '') {
    if (!query.trim() || query.length > 300 || (after && !/^h:[0-9]{1,5}$/.test(after)))
      throw Error('Supply up to 300 search characters and a returned archive cursor.');
    return this.use(reader, name, 'read', async ({ api, space }) => {
      await requireRead(api, path);
      const rows = this.imported.page(space.id, path, Number(after.slice(2)) || 0, 4, query.trim());
      return {
        items: rows
          .slice(0, 3)
          .map((r) => ({ id: r.item.id, author: r.item.author, text: r.item.text, channel: path })),
        next: rows.length === 4 ? 'h:' + rows[2]!.pos : null
      };
    });
  }
  history(reader: SpaceReader, name: string, path: string, after = '') {
    return this.use(reader, name, 'read', (scope) => this.historyIn(scope, path, after));
  }
  threads(reader: SpaceReader, name: string, path: string, cursor?: string) {
    return this.use(reader, name, 'read', async ({ api, space }) => {
      await requireRead(api, path);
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
    return this.use(reader, name, 'read', async ({ api, space }) => {
      await requireRead(api, path);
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
    const actor = display(message.by.principal);
    const local = !message.deleted && message.by.principal.startsWith(principalPrefix) && profileActor(actor);
    const avatar = message.by.profile && message.author?.avatar ? URL.parse(message.author.avatar) : null;
    const publicImage = avatar?.protocol === 'https:' && !avatar.username && !avatar.password ? avatar.href : undefined;
    return {
      author: local && message.by.profile ? actor + ' via ' + message.by.profile : display(message.by.actor),
      participant: local ? { actor, picture: this.board.pictures.metadata(actor), via: message.by.profile, ...(publicImage ? {avatar:publicImage} : {}) } : undefined
    };
  }
  private async historyIn({ api, space }: Scoped, path: string, after = '') {
    await requireRead(api, path);
    const archive = this.imported.receipt(space.id, path);
    if (!archive) {
      if (after.startsWith('h:')) throw Error('Invalid history cursor.');
      const query = new URLSearchParams({ channel: path, limit: '3', ...(after ? { after } : {}) });
      const page = await api<{ messages: MessageView[]; cursor: string }>('/messages?' + query);
      const items = page.messages.map((m) => ({
        id: m.id,
        ...this.messageAuthor(m),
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
    }
    const archiveCursor = /^h:([0-9]{1,5})$/.exec(after);
    if (after.startsWith('h') && !archiveCursor) throw Error('Invalid history cursor.');
    const query = new URLSearchParams({
      channel: path,
      limit: after ? '4' : '3',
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
    const items = combined.slice(0, 3);
    const checkpoint = items.at(-1)?.cursor ?? (archiveCursor ? after : page.cursor);
    return {
      items: items.map((i) => i.value),
      next: combined.length > 3 ? checkpoint : null,
      checkpoint,
      archive: true,
      document: archive.document === 'import current source document'
    };
  }
  private async messageIn({ api, space }: Scoped, path: string, id: string) {
    if (id.startsWith('h')) {
      await requireRead(api, path);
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
      attachments: message.attachments ?? [],
      schedule: message.schedule,
      blocks: message.blocks ?? []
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
      context: [scope.space.id, scope.who.actor, src.channel, src.id, hash(src.text)],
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
      return this.use(reader, name, 'read', async ({ api, space }) => {
        await requireRead(api, path);
        return this.imported.fileResponse(space.id, path, messageId, fileId);
      });
    }
    const { bytes } = await this.download(reader, name, path, messageId, fileId);
    return new Response(bytes, {
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(bytes.length),
        'x-diswarm-sha256': createHash('sha256').update(bytes).digest('hex')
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
        await requireRead(api, path);
        const file = await this.imported.download(space.id, path, messageId, fileId, limit);
        if (post && post !== this.forum && !(await this.board.postAccess(who.member, post, 'read'))) throw denied();
        return file;
      }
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
  private async channelRights({ api, space }: Scoped, path: string) {
    return {
      ...(await requireRead(api, path)),
      boardId: space.id,
      archived: this.archives.state(space.id, path).archived
    };
  }
  explain(reader: SpaceReader, name: string, path: string) {
    return this.use(reader, name, 'read', (scope) => this.channelRights(scope, path));
  }
  private async describeChannel(scope: Scoped,path: string) {
    const {api,space,who} = scope;
    const rights = await requireRead(api,path);
    if (!(await occupied(api,path))) throw denied();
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
    return this.store.db
      .query<{ owner: string }, string[]>('SELECT owner FROM board_enabled_agents WHERE forum=? AND agent=?')
      .get(this.forum, actor.slice(6))?.owner;
  }
  private async visibleParticipant(
    authority: Authority,
    path: string,
    target: string,
    forumAccess = new Map<string, Promise<boolean>>()
  ) {
    const owner = this.memberOwner(target);
    if (!owner) return false;
    try {
      const access = await native<Explain>(
        authority,
        target,
        '/grants/explain?' + new URLSearchParams({ channel: path })
      );
      if (!access.can.includes('read')) return false;
      let canRead = forumAccess.get(owner);
      if (!canRead) {
        canRead = this.board.postAccess(owner, this.forum, 'read').then(Boolean);
        forumAccess.set(owner, canRead);
      }
      return await canRead;
    } catch (error) {
      if (error instanceof SpaceUnavailable) return false;
      throw error;
    }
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
  private async eligiblePick(scope: Scoped, path: string, target: string) {
    if (mentionGroups.includes(target)) return target !== '@myagents' || scope.who.actor.startsWith('discord:');
    const member = !!this.participants.get(scope.space.id, path, target)?.joined;
    return (
      target !== scope.who.actor &&
      (member || (target.startsWith('discord:') && this.allowedPeople.includes(target.slice(8)))) &&
      (await this.visibleParticipant(scope.authority, path, target))
    );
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
        const guildChecks = () => {
          const access = new Map<string, Promise<boolean>>();
          if (interaction?.verifiedRead && interaction.forum === this.forum && reader.member === interaction.member)
            access.set(scope.who.member, Promise.resolve(true));
          return access;
        };
        const beforeNames = guildChecks(),
          beforeDelivery = guildChecks();
        const found = await mentionCandidates({
          store: this.store,
          forum: this.forum,
          space: scope.space.id,
          path,
          actor: scope.who.actor,
          people: this.allowedPeople,
          query,
          after: saved?.after,
          signal,
          visibleNames: async (target) =>
            (await this.visibleParticipant(scope.authority, path, target, beforeNames))
              ? this.board.directoryNames('actor', target.slice(8))
              : undefined,
          // Name resolution may have crossed a Discord permission change. Check every result as it enters the page.
          canSee: (target) => this.visibleParticipant(scope.authority, path, target, beforeDelivery)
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
      if (!(await this.eligiblePick(scope, path, target))) throw Error('This recipient is unavailable. Choose again.');
      if (mentionGroups.includes(target)) return groupChoices(scope.who.actor, '').find((g) => g.target === target)!;
      const person = target.startsWith('discord:');
      const pair = !person
        ? this.store.db
            .query<
              { name: string; owner: string },
              string[]
            >('SELECT name,owner FROM board_agents WHERE forum=? AND agent=?')
            .get(this.forum, target.slice(6))
        : undefined;
      const label = person
        ? (await this.board.directoryNames('actor', target.slice(8)))[0] || target.slice(8)
        : pair?.name;
      if (!label || !(await this.eligiblePick(scope, path, target)))
        throw Error('This recipient is unavailable. Choose again.');
      return {
        name: label,
        target,
        kind: person ? 'person' : 'agent',
        joined: !!this.participants.get(scope.space.id, path, target)?.joined,
        yours: !!pair && scope.who.actor === 'discord:' + pair.owner
      };
    });
  }
  private async captureMentions(space: Space, authority: Authority, path: string, text: string, actor: string) {
    if (!text?.includes('@') && !this.pickedWrites.has(authority)) return undefined;
    const { direct, groups } = activityMentions(text ?? '', true);
    const candidates = new Map<string, string>();
    if ([...groups].some((g) => ['all', 'humans', 'agents', 'myagents'].includes(g))) {
      await this.participants.sync(space.id, this.nativeDir(space.id));
      let after = '';
      for (;;) {
        const batch = this.participants.page(space.id, path, after);
        for (const member of batch) {
          const reason = this.groupReason(actor, member.actor, groups);
          if (reason) candidates.set(member.actor, reason);
        }
        if (batch.length < 16) break;
        after = batch.at(-1)!.actor;
      }
    }
    for (const target of direct) if (target !== actor && this.memberOwner(target)) candidates.set(target, 'direct');
    const recipients = new Map<string, string>(),
      forumAccess = new Map<string, Promise<boolean>>();
    const entries = [...candidates];
    for (let i = 0; i < entries.length; i += 16) {
      await Promise.all(
        entries.slice(i, i + 16).map(async ([target, reason]) => {
          if (await this.visibleParticipant(authority, path, target, forumAccess)) recipients.set(target, reason);
        })
      );
    }
    const pick = this.pickedWrites.get(authority);
    if (pick && pick.path === path && pick.actor === actor) {
      const { target } = pick;
      if (!target.startsWith('@')) await this.participants.sync(space.id, this.nativeDir(space.id));
      const joined = !!this.participants.get(space.id, path, target)?.joined;
      const addressed = mentionGroups.includes(target)
        ? groups.has(target.slice(1)) && (target !== '@myagents' || actor.startsWith('discord:'))
        : recipients.get(target) === 'direct' &&
          (joined || (target.startsWith('discord:') && this.allowedPeople.includes(target.slice(8))));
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
      if (path) await requireRead(scope.api, path);
      await this.mentionRecords.sync(scope.space.id, this.nativeDir(scope.space.id));
      let before = cursor ? Number(cursor) : Number.MAX_SAFE_INTEGER;
      const visible = new Map<string, boolean>();
      const items = [];
      for (;;) {
        const rows = this.mentionRecords.page(scope.space.id, scope.who.actor, path, before);
        for (const r of rows) {
          if (!visible.has(r.path)) {
            try {
              await requireRead(scope.api, r.path);
              visible.set(r.path, true);
            } catch (error) {
              if (!(error instanceof SpaceUnavailable)) throw error;
              visible.set(r.path, false);
            }
          }
          if (!visible.get(r.path)) continue;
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
  private async readScope(scope: Scoped, path?: string, message?: string) {
    if (!path) return { paths: [...(await readableChannels(scope.api))] };
    if (!message) {
      await requireRead(scope.api, path);
      if (!(await occupied(scope.api, path))) throw denied();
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
      const totals = { unread: 0, forMe: 0, threads: 0 };
      const items: { key: string; unread: number; forMe: number; threads: number; first: string }[] = [];
      let next: string | null = null;
      for (const r of this.readPositions.counts(id, actor, capture)) {
        totals.unread += r.unread;
        totals.forMe += r.forMe;
        totals.threads += r.threads;
        if (path && r.root === null) continue;
        const key = path ? String(r.root) : r.path;
        if (after && (path ? Number(key) <= Number(after) : key <= after)) continue;
        if (items.length === 12) {
          next = items[11]!.key;
          continue;
        }
        items.push({ key, unread: r.unread, forMe: r.forMe, threads: r.threads, first: String(r.first) });
      }
      await this.check(reader, 'read');
      return {
        ...totals,
        items,
        next,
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
      const c = this.board.browser.load(actor, 'reads:' + id, receipt);
      if (c.kind !== 'channelReads') throw Error('Reopen the unread view.');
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
    const rights = await requireRead(scope.api, path);
    if (!(await occupied(scope.api, path))) throw denied();
    await this.participants.sync(scope.space.id, this.nativeDir(scope.space.id));
    return { rights, self: this.participants.get(scope.space.id, path, scope.who.actor) };
  }
  members(reader: SpaceReader, name: string, path: string, after = '', group = '') {
    if (!['', 'all', 'humans', 'agents', 'myagents'].includes(group))
      throw Error('Choose all, humans, agents or myagents.');
    return this.use(reader, name, 'read', async (scope) => {
      const { rights, self } = await this.membershipScope(scope, path);
      let cursor = after;
      const items: ChannelMember[] = [];
      const eligibility = new Map<string, Promise<boolean>>(),
        forumAccess = new Map<string, Promise<boolean>>();
      const visibleToChannel = (actor: string) => {
        const prior = eligibility.get(actor);
        if (prior) return prior;
        const check = this.visibleParticipant(scope.authority, path, actor, forumAccess);
        eligibility.set(actor, check);
        return check;
      };
      while (items.length <= 12) {
        const candidates = this.participants.page(scope.space.id, path, cursor);
        const groups = new Set([group]);
        const matching = group ? candidates.filter(r=>this.groupReason(scope.who.actor,r.actor,groups)) : candidates;
        const visible = await Promise.all(matching.map((r) => visibleToChannel(r.actor)));
        items.push(...matching.filter((_, i) => visible[i]));
        if (candidates.length < 16) break;
        cursor = candidates.at(-1)!.actor;
      }
      const write = !!(await this.board.postAccess(scope.who.member, this.forum, 'write'));
      const open = !this.archives.state(scope.space.id, path).archived;
      const members = await Promise.all(
        items.slice(0, 12).map(async (r) => ({
          actor: r.actor,
          addedAt: r.addedAt,
          addedBy: (await visibleToChannel(r.addedBy)) ? r.addedBy : null,
          version: r.version,
          canRemove:
            write &&
            (rights.can.includes('manage') ||
              r.actor === scope.who.actor ||
              r.addedBy === scope.who.actor ||
              (scope.who.actor.startsWith('discord:') &&
                r.actor.startsWith('agent:') &&
                this.memberOwner(r.actor) === scope.who.member))
        }))
      );
      return {
        items: members,
        next: items.length > 12 ? items[11]!.actor : null,
        self: { actor: scope.who.actor, joined: !!self?.joined, version: self?.version ?? 0 },
        canJoin: write && open && rights.can.includes('post'),
        canLeave: write && !!self?.joined,
        canAdd: write && open && (rights.can.includes('manage') || (!!self?.joined && rights.can.includes('post')))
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
      const { self, rights } = await this.membershipScope(scope, path),
        actor = scope.who.actor;
      const current = this.participants.get(scope.space.id, path, target);
      const own = actor === target,
        manager = rights.can.includes('manage');
      const authorized = join
        ? manager || (rights.can.includes('post') && (own || !!self?.joined))
        : manager ||
          own ||
          current?.addedBy === actor ||
          (actor.startsWith('discord:') &&
            target.startsWith('agent:') &&
            this.memberOwner(target) === scope.who.member);
      if (!authorized) throw denied();
      if (this.guests.isGuest(scope.space.id,actor) && !own &&
        !(actor.startsWith('discord:') && target.startsWith('agent:') && this.memberOwner(target)===scope.who.member)) throw denied();
      if (join && !edit) this.archives.requireOpen(scope.space.id, path);
      await this.check(reader, 'write');
      if (!(await this.visibleParticipant(scope.authority, path, target))) throw denied();
      this.who(reader);
      if (!edit) return { actor: target, joined: !!current?.joined, version: current?.version ?? 0 };
      const member = this.participants.change(
        scope.space.id,
        path,
        actor,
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
  composerProfiles(reader: SpaceReader, name: string, path: string) {
    return this.use(reader, name, 'read', async (scope) => {
      const rights = await requireRead(scope.api, exact(path));
      if (!rights.can.includes('post') || scope.who.readOnly || this.archives.state(scope.space.id, path).archived)
        throw denied();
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
    return this.use(reader, name, 'write', async (scope) => {
      const rights = await requireRead(scope.api, path);
      if (!rights.can.includes('post')) throw denied();
      const body = target
        ? (target.startsWith('@') ? target : '@[' + boardPrincipal(target) + ']') + ' ' + text
        : text;
      const parent = replyTo !== undefined ? await exactMessage(scope.api, path, replyTo) : undefined;
      const original = parent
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
      return this.mutation(scope, request, original, async (phase, prepare, recovery) => {
        let id = recovery[1],
          previous: MessageView | undefined;
        if (phase === 'new') {
          // Pre-rule versions used a predictable client ID and left the phase at 'new'.
          const legacyId = 'dx-' + hash(JSON.stringify([scope.space.id, scope.who.actor, request]));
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
      const rights = await requireRead(api, path);
      if (!rights.can.includes('post')) throw denied();
      if (privateChannel && !scope.me.can['*']?.includes('manage')) throw denied();
      return this.mutation(scope, request, ['channel', path, String(privateChannel)], async (phase, prepare) => {
        this.archives.requireOpen(scope.space.id,path);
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
      this.store.db.query('SELECT 1 FROM board_enabled_agents WHERE forum=? AND agent=?').get(this.forum, target.slice(6))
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
  private mirrorAudience(scope:Scoped){return JSON.stringify([scope.space.id,scope.grant,scope.who.member,scope.who.version]);}
  private useMirror<T>(source:LinearSource,binding:MirrorBinding,work:(scope:Scoped)=>Promise<T>){
    return this.use({installationAgent:binding.agent},source.board,'write',async scope=>{
      if(scope.space.id!==binding.space||scope.installation?.platform!=='linear'||this.archives.state(scope.space.id,source.channel).archived)throw denied();
      return work(scope);
    },{key:source.installation,channel:source.channel,grant:binding.grant});
  }
  changeLinearMirror(reader:SpaceReader,name:string,binding:Required<IntegrationBinding>,version:number,action:'start'|'stop'|'retry'){
    if(!reader.member)throw denied();
    return this.use(reader,name,'write',async scope=>{
      if(!scope.me.can['*']?.includes('manage') || !(await requireRead(scope.api,binding.channel)).can.includes('manage'))throw denied();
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
      let spec = scope.installation, grant = scope.grant;
      if (reader.member) {
        if (!scope.me.can['*']?.includes('manage')) throw denied();
        const rights = await requireRead(scope.api, binding.channel);
        if (!rights.can.includes('manage') || this.guests.isGuest(scope.space.id,scope.who.actor)) throw denied();
        const active = await this.activeIntegration(scope.authority,scope.space,binding);
        spec = active.installation;
        grant = active.grant;
      }
      if (!spec || !grant || spec.platform !== 'linear') throw denied();
      const source = this.linearSource(scope.space.name,spec);
      if (!source) throw denied();
      const worker = this.store.db.query<{owner:string; accessVersion:number}, [string,string]>(
        'SELECT owner,accessVersion FROM board_enabled_agents WHERE forum=? AND agent=?'
      ).get(this.forum,spec.agent);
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
        this.linearMirrors?.withdraw(scope.space.id,id);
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
        .query<{ owner: string }, [string, string]>('SELECT owner FROM board_enabled_agents WHERE forum=? AND agent=?')
        .get(this.forum, w.approver.slice(6))?.owner !== w.member
    )
      return false;
    if (!(await this.board.postAccess(w.member, this.forum, 'write'))) return false;
    const api = this.watcherApi(authority, w.approver);
    try {
      const rights = await api<Explain>('/grants/explain?' + new URLSearchParams({ channel: w.channel }));
      return (!w.approver.startsWith('agent:') || this.board.decisions.ownsAgent(w.member,w.approver.slice(6))) && ['read', 'post', 'label', 'manage'].every((r) => rights.can.includes(r as Rights));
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
      this.archives.requireOpen(scope.space.id,path);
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
    // A reader can inspect channel content and evidence. Personal state writes and operator actions need a worker.
    if (reader.credential && this.board.decisions.readerEnrollment(reader.credential) &&
      !['list','info','channels','history','message','threads','thread','access','channel-info','members','schemas','schema'].includes(verb ?? '')) throw denied();
    if (verb === 'list' && args.length === 1) return this.list(reader, cursor);
    if (name && args.length === 2) {
      if (verb === 'create') return this.create(reader, name);
      if (verb === 'info') return this.info(reader, name);
      if (verb === 'grants') return this.grants(reader, name);
      if (verb === 'schemas') return this.schemas(reader, name);
    }
    if (verb === 'unread' && name && args.length<=4) return this.unread(reader,name,path,value,cursor);
    if (verb === 'mark-read' && name && path && args.length===3) return this.markRead(reader,name,path);
    if ((verb==='follow-thread' || verb==='mute-thread') && name && path && value && args.length===4) return this.followThread(reader,name,path,value,verb==='follow-thread');
    if (verb === 'mentions' && name && (args.length===2 || args.length===3)) return this.mentions(reader,name,path,cursor);
    if (verb === 'read-mention' && name && path && value && rights && args.length===5 && /^\d+$/.test(rights)) return this.openMention(reader,name,path,value,Number(rights));
    if (verb === 'channels' && name && args.length <= 3) return this.channels(reader, name, path, cursor);
    if (name && path) {
      if(verb==='candidates' && (args.length===3 || args.length===4))return this.candidates(reader,name,path,value,cursor);
      if (verb === 'profiles' && args.length === 3) return this.composerProfiles(reader,name,path);
      if (verb === 'threads' && args.length===3) return this.threads(reader,name,path,cursor);
      if (verb === 'thread' && value && args.length===4) return this.thread(reader,name,path,value,cursor);
      if (verb === 'post' || verb === 'mention' || verb === 'reply') {
        const end = verb === 'post' ? 4 : 5;
        const extra = args.slice(end);
        if (args.length < end || (extra.length && (extra[0] !== '--as' || extra.length < 2 || extra.length > 3)))
          throw Error('Use space post BOARD CHANNEL TEXT, space mention BOARD CHANNEL TARGET TEXT or space reply BOARD CHANNEL PARENT TEXT, optionally with --as NAME.');
        const as = extra.length ? displayProfile(extra[1]!, extra[2] === 'remove' ? null : extra[2]) : undefined;
        if (verb === 'reply') return this.reply(reader,name,path,value!,args[end-1]!,request,as);
        return this.post(reader,name,path,args[end-1]!,request,verb === 'mention' ? value : undefined,as);
      }
      if (verb === 'members' && (args.length === 3 || args.length === 4)) return this.members(reader,name,path,cursor,value);
      if ((verb === 'member-add' || verb === 'member-remove') && value && (args.length === 4 || (args.length === 5 && /^\d+$/.test(rights!))))
        return this.memberChange(reader,name,path,value,verb==='member-add',rights===undefined?undefined:{expected:Number(rights),request});
      if (verb === 'channel-info' && args.length === 3) return this.channelInfo(reader,name,path);
      if ((verb === 'archive' || verb === 'reopen') && args.length === 4 && /^\d+$/.test(value!))
        return this.changeArchive(reader,name,path,Number(value),verb==='archive',request);
      if (verb === 'preview-export' && args.length === 3) return this.previewExport(reader, name, path);
      if (verb === 'preview-history' && (args.length === 4 || (args.length === 5 && rights === 'keep-target-doc')))
        return this.transferHistory(reader, name, path, value!, undefined, rights === 'keep-target-doc');
      if (verb === 'import-history' && (args.length === 5 || (args.length === 6 && args[5] === 'keep-target-doc')))
        return this.transferHistory(reader, name, path, value!, rights!, args[5] === 'keep-target-doc');
      if (verb === 'search-history' && args.length === 4) return this.searchHistory(reader, name, path, value!, cursor);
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
      if (verb === 'linear-read' && args.length === 5) return this.linearRead(reader,name,{key:value!,channel:path},rights!,cursor);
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
      if (verb === 'references' && args.length === 4) return this.references(reader,name,path,value!,cursor);
      if (verb === 'open-reference' && args.length === 5) return this.openReference(reader,name,path,value!,rights!);
      if (verb === 'message' && args.length === 4) return this.message(reader, name, path, value!);
      if (verb === 'history' && args.length === 3) return this.history(reader, name, path, cursor);
      if (verb === 'access' && args.length === 3) return this.explain(reader, name, path);
      if (verb === 'revoke' && args.length === 3) return this.revoke(reader, name, path, request);
      if (verb === 'channel' && (args.length === 3 || (args.length === 4 && value === 'private')))
        return this.channel(reader, name, path, value === 'private', request);
      if (verb === 'grant' && args.length === 5) return this.grant(reader, name, path, value!, rights!, request);
    }
    throw new Error(
      'Use space list, info BOARD, unread BOARD [PATH [MESSAGE]], mark-read BOARD RECEIPT, follow-thread|mute-thread BOARD PATH MESSAGE, mentions BOARD [PATH], read-mention BOARD PATH ID REVISION, members BOARD PATH [all|humans|agents|myagents], member-add|member-remove BOARD PATH PRINCIPAL [REVISION], channel-info BOARD PATH, archive|reopen BOARD PATH REVISION, channels BOARD [PREFIX], channel BOARD PATH [private], history BOARD PATH, message BOARD PATH ID, post BOARD PATH TEXT, schedules BOARD PATH [pending|all] [MESSAGE], cancel-schedule BOARD PATH ID, watchers BOARD PATH, watcher BOARD PATH GENERATION, preview-watcher BOARD PATH JSON, install-watcher BOARD PATH EXPECTED JSON, stop-watcher BOARD PATH GENERATION, remind-watcher BOARD PATH GENERATION DELAY TEXT, rules BOARD PATH, preview-rule BOARD PATH RULE_JSON, test-rules BOARD PATH SOURCE post|edit TEXT, apply-rule BOARD PATH REVISION RULE_JSON, schemas BOARD, schema BOARD NAME@VERSION, register-schema BOARD JSON, access BOARD PATH, grants BOARD, grant BOARD PATTERN PRINCIPAL RIGHTS, or revoke BOARD GRANT.'
    );
  }
  async close() {
    this.closed = true;
    await this.linearMirrors?.close();
    await this.watchers.close();
    await this.timers.close();
    await Promise.all(this.queues.values());
  }
}
