import { addColumns } from './sqlite-columns.js';
import { KeyedQueue } from './keyed-queue.js';
import { join } from 'node:path';
import { ChannelReads } from './board-channel-reads.js';
import { ChannelMentions } from './board-channel-mentions.js';
import { ChannelMembers } from './board-channel-members.js';
import { ChannelArchives } from './board-channel-archive.js';
import { BoardGuests } from './board-guests.js';
import type { BoardAuthority } from './board-authority.js';
import type { BoardService } from './board-service.js';
import { BoardInstallations } from './board-installations.js';
import type { Store } from './store.js';
import { BoardChannelHistory } from './board-channel-history.js';
import { BoardWatchers } from './board-watchers.js';
import { BoardScheduleTimers } from './board-schedule-timers.js';
import { BoardPostingRules } from './board-posting-rules.js';
import { denied, requireSameReader, type CheckedReader, type Mode, type Space, type Who } from './board-spaces-types.js';

export type SpaceOptions = {
  store: Store;
  board: BoardService;
  dir: string;
  operators: readonly string[];
  allowedPeople?: readonly string[];
};
type WatchTick = ConstructorParameters<typeof BoardWatchers>[2];
type TimerTick = ConstructorParameters<typeof BoardScheduleTimers>[2];
export type SpaceHooks = { watch: (core: SpaceCore) => WatchTick; deliver: (core: SpaceCore) => TimerTick };

const spaceTables = `CREATE TABLE IF NOT EXISTS board_spaces(forum TEXT NOT NULL,name TEXT NOT NULL,id TEXT NOT NULL UNIQUE,owner TEXT NOT NULL,
      ready INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(forum,name));
    CREATE TABLE IF NOT EXISTS board_space_requests(space TEXT,actor TEXT,request TEXT,digest TEXT NOT NULL,phase TEXT NOT NULL DEFAULT 'new',result TEXT,
      PRIMARY KEY(space,actor,request));
    CREATE TABLE IF NOT EXISTS board_space_uploads(space TEXT NOT NULL,id TEXT NOT NULL,channel TEXT NOT NULL,PRIMARY KEY(space,id));
    CREATE TABLE IF NOT EXISTS board_channel_layouts(space TEXT NOT NULL,member TEXT NOT NULL,version INTEGER NOT NULL,
      data TEXT NOT NULL,request TEXT NOT NULL,operation TEXT NOT NULL,PRIMARY KEY(space,member));
    CREATE TABLE IF NOT EXISTS board_transfer_channels(id INTEGER PRIMARY KEY,space TEXT NOT NULL,path TEXT NOT NULL,UNIQUE(space,path));
    CREATE INDEX IF NOT EXISTS board_space_unfinished ON board_space_requests(space) WHERE result IS NULL AND phase NOT IN ('new','superseded');`;

/** The state every Board space operation shares: registry rows, access checks and the per-Board queues. */
export class SpaceCore {
  readonly store: Store;
  readonly board: BoardService;
  readonly dir: string;
  readonly operators: readonly string[];
  readonly allowedPeople: readonly string[];
  readonly forum: string;
  readonly guests: BoardGuests;
  readonly imported: BoardChannelHistory;
  readonly installations: BoardInstallations;
  readonly timers: BoardScheduleTimers;
  readonly watchers: BoardWatchers;
  readonly postingRules: BoardPostingRules;
  readonly readPositions: ChannelReads;
  readonly mentionRecords: ChannelMentions;
  readonly pickedWrites = new WeakMap<BoardAuthority,{path:string;actor:string;target:string}>();
  readonly participants: ChannelMembers;
  readonly archives: ChannelArchives;
  readonly queues = new KeyedQueue();
  readonly operations = {read:{active:0,queued:0},write:{active:0,queued:0},maintenance:{active:0,queued:0}};
  readonly policyEpoch = new Map<string, number>();
  closed = false;

  constructor({ store, board, dir, operators, allowedPeople = [] }: SpaceOptions, hooks: SpaceHooks) {
    this.store = store;
    this.board = board;
    this.dir = dir;
    this.operators = operators;
    this.allowedPeople = allowedPeople;
    this.forum = board.tasks.forum;
    this.guests = new BoardGuests(store,this.forum);
    this.imported = new BoardChannelHistory(store, dir, this.forum);
    this.installations = new BoardInstallations(store);
    this.postingRules = new BoardPostingRules(store);
    this.readPositions = new ChannelReads(store);
    this.mentionRecords = new ChannelMentions(store);
    this.participants = new ChannelMembers(store);
    this.archives = new ChannelArchives(store);
    store.db.exec(spaceTables);
    addColumns(store.db, 'board_space_uploads', { actor: 'TEXT', created: 'REAL' });
    this.watchers = new BoardWatchers(store, this.forum, hooks.watch(this));
    this.timers = new BoardScheduleTimers(store, this.forum, hooks.deliver(this));
  }
  queueStatus() {
    return {read:{...this.operations.read},write:{...this.operations.write},maintenance:{...this.operations.maintenance}};
  }
  advancePolicy(space: string) {
    this.policyEpoch.set(space, (this.policyEpoch.get(space) ?? 0) + 1);
  }
  who(reader: CheckedReader): Who {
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
    const enrollment = reader.credential === undefined ? undefined : this.board.agentAccess.enrollment(reader.credential);
    if (!enrollment) throw denied();
    return { actor: 'agent:' + enrollment.agent, member: enrollment.owner, version: enrollment.accessVersion, role: enrollment.role };
  }
  async requirePostRead(member: string, post?: string) {
    if (post && post !== this.forum && !(await this.board.postAccess(member, post, 'read'))) throw denied();
  }
  private async contextReadable(reader: CheckedReader) {
    if (!reader.member || !reader.context || reader.context === this.forum) return true;
    return Boolean(await this.board.postAccess(reader.member, reader.context, 'read'));
  }
  async check(reader: CheckedReader, mode: Mode) {
    const before = this.who(reader);
    if (before.role === 'reader' && mode === 'write') throw denied();
    if (!(await this.board.postAccess(before.member, this.forum, mode))) throw denied();
    if (!(await this.contextReadable(reader))) throw denied();
    const after = this.who(reader);
    requireSameReader(before, after);
    if (after.member !== before.member) throw denied();
    return after;
  }
  row(name: string) {
    return this.store.db
      .query<Space, [string, string]>('SELECT id,name,owner,ready FROM board_spaces WHERE forum=? AND name=?')
      .get(this.forum, name);
  }
  async serial<T>(name: string, work: () => Promise<T>, kind:Mode|'maintenance'='maintenance'): Promise<T> {
    if (this.closed) throw denied();
    const count=this.operations[kind];
    count.queued++;
    return this.queues.run(name, async () => {
      count.queued--;
      count.active++;
      try { return await work(); } finally { count.active--; }
    });
  }
  nativeDir(id: string) {
    return join(this.dir, 'board', 'spaces', this.forum, id);
  }
  memberOwner(actor: string) {
    if (/^discord:\d{15,20}$/.test(actor)) return actor.slice(8);
    if (!actor.startsWith('agent:')) return undefined;
    return this.board.agentAccess.enabledWorker(actor.slice(6))?.owner;
  }
  async close() {
    this.closed = true;
    await this.watchers.close();
    await this.timers.close();
    await this.queues.settled();
  }
}
