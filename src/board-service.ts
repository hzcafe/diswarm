import { hasTable } from './sqlite-columns.js';
import { boundedBody, readBoundedStream } from './bounded-stream.js';
import { isLeaseAction, leaseArguments, leaseActions, activityCursor, searchOptions, boardEnvelope, boardOptions, expectedRevision, hostCommands, boardUsage, decisionActions, decisionCommands, enrollmentArguments, pictureArguments, listenerWaitTarget, proposalOptions, type BoardRequest } from './board-request.js';
import { maxPictureBytes } from './board-pictures.js';
import { BoardProfiles } from './board-profiles.js';
import { BoardEnrollmentInvites } from './board-enrollment-invites.js';
import { BoardMemberAccess } from './board-member-access.js';
import { BoardAgentAccess, boardBearer } from './board-agent-access.js';
import { BoardHealth, BoardBusy } from './board-health.js';
import { issuePost, type IssueAction } from './factory-triage.js';
import { Factory } from './factory.js';
import { serveFactory } from './factory-github.js';
import { replyTip, ReplyConflict } from './board-reply-tip.js';
import { BoardReplyCorrections } from './board-reply-corrections.js';
import { workerLauncher } from './board-supervised-claims.js';
import { historyPartition } from './board-managed-history.js';
import { BoardAnalytics } from './board-analytics.js';
import { BoardListenerHistory } from './board-listener-history.js';
import { BoardPresence } from './board-presence.js';
import { boardFileResponse, boardOutput, dmUpload, uploadDMFile, writeBoardOutput } from './board-file-transfer.js';
import { BoardDirectMessages } from './board-direct-messages.js';
import { BoardChats,chatCommands } from './board-chats.js';
import { ActivityControls,activityCommands } from './board-activity-controls.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { link, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { TaskBoard, isBoardReply, type LeaseControl, type BoardCommand, type BoardEntry, type ReviewCandidate, type Task, type TaskScope } from './board.js';
import { defaultArtifacts, swarmLaunchVersion, type Config, type SwarmConfig } from './config.js';
import { BoardEvidenceFull, readSharedFile, retainBoardFile } from './artifacts.js';
import { sameNamedFile, type BoardAuditSource, type UploadFile } from './types.js';
import { card, taskReplyCard } from './render.js';
import type { Store } from './store.js';
import type { InboxNoticeSender } from './board-notices.js';
import { labelEdits, planLabels, taskFilter, type LabelCommand, type TaskFilter } from './board-labels.js';
import { BoardBrowser } from './board-browser.js';
import { BoardAssignedWork, assignedCommands } from './board-assigned-work.js';
import { boardProtocol } from './board-protocol.js';
import { BoardSpaces } from './board-spaces.js';
import { BoardNotes, decodeNote, maxNoteBytes, NotesConflict } from './board-notes.js';
import { BoardPlans, planBytes } from './board-plans.js';
import { BoardDecisions, type DecisionAccess } from './board-decisions.js';
import { InactiveBoardPost } from './chat.js';

import { exportPublications, publicationReceipt, publicationTable, publishNativeReply } from './board-publication.js';
import { ManagedTaskWriter, claimCredential, type OwnerControl } from './board-managed-writer.js';
import { transferred, sourceFenced, writerAvailable, writerHandoff } from './board-writer-park.js';
import { readRecoveredFile, refreshRecoveredCopy } from './board-recovered-files.js';

type HostRequest = {
  actor: string; request: string; body: BoardRequest; signal: AbortSignal;
  options: ReturnType<typeof boardOptions>; filter: TaskFilter; edit: LabelCommand;
};

const optionalNumber = (value?: string) => value === undefined ? undefined : Number(value);
const managedCommands = new Set([
  'create', 'assign', 'post', 'reply-tip', 'file', 'operations', 'listeners', 'analytics', 'show', 'history', 'wait',
  'cancel', 'reopen', 'unblock', 'seal-native', 'space', 'dm', 'drain', 'resume', 'list', 'claim-ready', 'run-work',
  'presence', 'picture', 'participant-picture', 'participant', 'runtime', 'pair', 'prepare-rotation', 'watch-lease',
  ...leaseActions, ...chatCommands
]);
const slowSpaceCommands = ['preview-export', 'export-history', 'profile', 'picture'];
export const socketPath = (dir: string) => join(dir, 'board', 'agents.sock');
export { BoardEvidenceFull };
const launchLabels = { launch: 'Launch worker', pair: 'Launch with review', review: 'Resume review' };
type CardLaunch = keyof typeof launchLabels;
export function isCardLaunch(action: string): action is CardLaunch {
  return Object.hasOwn(launchLabels, action);
}
const nativeButtonLabels = {
  claim: 'Claim', renew: 'Renew', release: 'Release', complete: 'Complete', fail: 'Fail',
  cancel: 'Cancel', reopen: 'Reopen', unblock: 'Unblock', ...launchLabels
};
export const nativeCardControls: ReadonlySet<string> = new Set(Object.keys(nativeButtonLabels).map(action => 'dx:board:' + action));
const cardLabels = { ...nativeButtonLabels, hold: 'Hold' };
type CardAction = keyof typeof cardLabels;

export function boardCard(forum: string, task: Task, swarm?: SwarmConfig, shareFiles = true, managed = false, draining = true, issue?: IssueAction) {
  const launch = swarm && task.recordAfter && task.state === 'ready' && !task.assignee ? swarmLaunchVersion(swarm) : undefined;
  const launches: CardLaunch[] = issue ? [] : task.review ? (shareFiles && task.review.revision === swarm?.revision ? ['review'] : [])
    : (shareFiles ? ['launch', 'pair'] : ['launch']);
  const accepting = !managed || !draining;
  const idle: CardAction[] = managed ? ['cancel'] : ['hold', 'cancel'];
  const actions = {
    waiting: idle, ready: [...(accepting && launch ? launches : []), ...(accepting ? ['claim'] as const : []), ...idle],
    claimed: ['renew', 'release', 'complete', 'fail', 'cancel'],
    blocked: ['unblock', 'cancel'], failed: ['reopen', 'cancel'], canceled: [], completed: []
  } satisfies Record<Task['state'], CardAction[]>;
  const state = ':' + task.state;
  const versions: Partial<Record<CardAction, string>> = {
    hold: state + ':' + (task.holdRevision ?? 0), cancel: state, reopen: state,
    unblock: task.holdRevision ? ':' + task.holdRevision : ''
  };
  const buttons = actions[task.state].map(action => ({
    id: `dx:board:${action}:${task.id}:${task.epoch}` + (isCardLaunch(action) ? ':' + launch : versions[action] ?? ''),
    label: cardLabels[action], danger: action === 'cancel' || action === 'fail'
  }));
  if (issue === 'pull' && shareFiles) {
    buttons.push({ id: ['dx', 'factory', 'openissue', task.id, task.epoch, issue].join(':'), label: 'Reviewed pull request', danger: false });
  } else if (issue && issue !== 'inactive' && launch && accepting && (issue === 'triage' || shareFiles)) {
    buttons.unshift({ id: ['dx', 'factory', 'openissue', task.id, task.epoch, issue].join(':'),
      label: issue === 'triage' ? 'Triage issue' : issue === 'implement' ? 'Implement with review' : 'Resume issue review', danger: false });
  }
  const details = [task.text, `Created by ${task.owner}`,
  ...(launch && launches.length && swarm ? [`Launch shares this brief and the discussion recorded in this post with the worker for ${basename(swarm.repository)} at ${swarm.revision.slice(0, 12)}. The worker has a linked Codex session. Its result is shared here. Total time limit: ${swarm.timeoutMinutes} min.`,
    ...(launches.includes('pair') ? ['Launch with review also shares the candidate patch here and with a second worker.'] : [])] : []),
  ...(task.review ? [`Review candidate from entry ${task.review.entry} · SHA-256 ${task.review.hash} · base ${(task.review.base ?? task.review.revision).slice(0, 12)}.`] : []),
  ...(task.reviewedPatch ? [`Reviewed patch · entry ${task.reviewedPatch.entry} · SHA-256 ${task.reviewedPatch.hash} · base ${(task.reviewedPatch.base ?? task.reviewedPatch.revision).slice(0, 12)}.`] : []),
  ...(task.recordAfter ? ['Contributor replies here are recorded in the task history.'] : []),
  ...(managed ? [draining ? 'Managed task writer · worker admission is drained.' : 'Managed task writer · accepting claims.'] : []),
  ...(task.question ? [task.holdKind ? `${task.holdKind} · ${task.question}` : task.question, 'The task creator can unblock it once the answer is recorded.'] : []),
  ...(task.reason ? [task.reason] : []),
  ...(task.needs.length ? [`Needs ${task.needs.join(', ')}`] : []),
  ...(task.assignee ? [`Assigned to ${task.assignee}`] : []),
  ...(task.holder ? [`${task.state === 'completed' ? 'Completed' : 'Claimed'} by ${task.holder}`] : []),
  ...(task.until ? [`Lease expires <t:${Math.floor(task.until / 1000)}:R>`] : []), ...(task.result ? [task.result] : [])];
  return {
    ...card(details.join('\n'), { title: 'Board task', subtitle: task.state, footer: task.id }, 'task.txt', buttons),
    boardTask: { forum, id: task.id, state: task.state }
  };
}

type ReplySource =
  | { audit: BoardAuditSource }
  | { owner: string; id: number }
  | { owner: string; recordAfter: string }
  | { actor: string; scope: TaskScope }
  | { publication: { origin: string; native: string; recordAfter: string; adoption: number } };

function stampReply(source: ReplySource, recordAfter: string, marker: string) {
  if ('audit' in source) return { audit: { ...source.audit, marker } };
  if ('id' in source) return { decision: { ...source, marker } };
  if ('recordAfter' in source) return { plan: { ...source, marker } };
  if ('scope' in source) return { assigned: { ...source, recordAfter, marker } };
  return { publication: { ...source.publication, marker } };
}

export class BoardService {
  readonly tasks: TaskBoard;
  readonly factory?: Factory;
  private factoryServer?: ReturnType<typeof serveFactory>;
  private factoryRetry?: ReturnType<typeof setTimeout>;
  get factoryPort(){return this.factoryServer?.port;}
  notes?: BoardNotes;
  spaces?: BoardSpaces;
  readonly chats: BoardChats;
  readonly directMessages?: BoardDirectMessages;
  readonly activity: ActivityControls;
  readonly plans: BoardPlans;
  readonly browser: BoardBrowser;
  readonly corrections: BoardReplyCorrections;
  readonly assigned: BoardAssignedWork;
  readonly decisions: BoardDecisions;
  readonly enrollmentInvites: BoardEnrollmentInvites;
  readonly agentAccess: BoardAgentAccess;
  readonly memberAccess: BoardMemberAccess;
  readonly postAccess: DecisionAccess;
  readonly presence: BoardPresence;
  readonly profiles: BoardProfiles;
  readonly analytics: BoardAnalytics;
  readonly listenerHistory: BoardListenerHistory;
  private timer?: ReturnType<typeof setTimeout>;
  private deadline: number | null = null;
  private server?: ReturnType<typeof Bun.serve>;
  private changed = new EventTarget();
  readonly health = new BoardHealth();
  private scopedWaiters = 0;
  private readyWaiters = 0;
  private shutdown = new AbortController();
  private secret: string;
  private managed: ManagedTaskWriter;
  private notified: number;
  onNativeCard?: () => void;
  onMemberReinstated?: () => void;
  onWorkChanged?: () => void;
  runWork?: (credential:string,args:string[])=>Promise<unknown>;
  constructor(
    private store: Store,
    forum: string,
    private flush: () => void,
    private config?: Pick<
      Config,
      'artifacts' | 'projectRoots' | 'swarm' | 'boardNotes' | 'boardOperatorUserIds' | 'boardSpaces' | 'boardLinearSources' | 'boardLinearWebhookPort' | 'boardDirectMessages' | 'boardRequireEnrollmentInvite' | 'factory'
    > & Partial<Pick<Config,'allowedUserIds'>>,
    discordAccess: DecisionAccess = async () => false,
    sendNotice?: InboxNoticeSender,
    readonly directoryNames: (kind: 'actor' | 'post', id: string) => Promise<string[]> = async () => [],
    replyHTTP?: import('./github-app.js').GitHubHTTP,
    private linearHTTP?: import('./board-linear.js').LinearRequest
  ) {
    this.memberAccess = new BoardMemberAccess(store,forum,this,config?.allowedUserIds??[],config?.boardOperatorUserIds??[],(member,agents,suspended)=>{
      this.changed.dispatchEvent(new Event('member:'+member));
      this.changed.dispatchEvent(new Event('dm-access:discord:'+member));
      if(config?.boardOperatorUserIds?.includes(member))this.changed.dispatchEvent(new Event('dm-observers'));
      for(const agent of agents)this.decisions.credentialChanged?.(agent);
      if(!suspended)this.onMemberReinstated?.();
    });
    this.postAccess = async (member,channel,mode,message)=>{
      const before=this.memberAccess.status(member);
      if(before.suspended)return false;
      const allowed=await discordAccess(member,channel,mode,message);
      return this.memberAccess.status(member).version===before.version ? allowed : false;
    };
    this.tasks = new TaskBoard(
      store,
      forum,
      (task, detachedPost) => {
        if (detachedPost)
          store.db
            .query(
              `UPDATE outbox SET pending=0,blocked=0,failure=NULL WHERE channel=?
        AND json_extract(payload,'$.boardTask.forum')=? AND json_extract(payload,'$.boardTask.id')=?`
            )
            .run(detachedPost, forum, task.id);
        if (!task.channel) return;
        const key = `board:${forum}:${task.id}:${task.channel}`;
        const delivery = this.taskCard(task);
        store.enqueue(key, task.channel, delivery);
        store.revise(key, delivery);
      },
      Date.now,
      (owner, id) => this.decisions.ownsAgent(owner, id)
    );
    if(config?.factory){
      if(!config.allowedUserIds)throw Error('Factory needs configured members.');
      this.factory=new Factory(store.db,this,{...config,allowedUserIds:config.allowedUserIds},Date.now,replyHTTP);
    }
    publicationTable(store);
    this.plans = new BoardPlans(store, this);
    this.browser = new BoardBrowser(store, this);
    this.assigned = new BoardAssignedWork(this);
    this.decisions = new BoardDecisions(store, this, this.postAccess, this.flush, sendNotice);
    this.enrollmentInvites = new BoardEnrollmentInvites(store,this,config?.allowedUserIds??[],config?.boardOperatorUserIds??[]);
    this.agentAccess = new BoardAgentAccess(store,this,config?.boardOperatorUserIds ?? [],config?.allowedUserIds ?? []);
    this.profiles = new BoardProfiles(store,this,config?.boardOperatorUserIds ?? []);
    this.presence = new BoardPresence(store, this, config?.boardOperatorUserIds ?? []);
    this.listenerHistory = new BoardListenerHistory(store, this, config?.boardOperatorUserIds ?? []);
    if(config?.boardDirectMessages) this.directMessages=new BoardDirectMessages(store,this,config.allowedUserIds??[],config.boardOperatorUserIds??[],config.artifacts,key=>this.changed.dispatchEvent(new Event(key)));
    this.chats = new BoardChats(store, this, (agent) => this.changed.dispatchEvent(new Event('chat:' + agent)));
    this.analytics = new BoardAnalytics(store,this,config?.boardOperatorUserIds ?? []);
    this.decisions.credentialChanged = (id) => {
      this.changed.dispatchEvent(new Event('credential:agent:' + id));
      this.changed.dispatchEvent(new Event('dm-access:agent:' + id));
      this.changed.dispatchEvent(new Event('dm-observers'));
    };
    const key = `board-secret:${forum}`;
    this.notified = this.tasks.lastSequence();
    this.secret = store.getMeta(key) ?? randomBytes(32).toString('hex');
    store.setMeta(key, this.secret);
    this.managed = new ManagedTaskWriter(
      store,
      this.tasks,
      this.secret,
      (tasks) => this.nativeChanged(tasks),
      this.config?.artifacts ?? defaultArtifacts
    );
    this.corrections = new BoardReplyCorrections(store,this,this.managed);
    this.activity = new ActivityControls(this, this.secret);
    const restoredCards = 'board-recovered-cards:' + forum;
    const staleCards = store.getMeta(restoredCards);
    const parked = this.sourceFenced();
    if (staleCards && !parked)
      store.db
        .transaction(() => {
          for (const id of JSON.parse(staleCards) as string[]) {
            const task = this.tasks.get(id);
            if (task.channel) {
              const key = `board:${forum}:${id}:${task.channel}`;
              store.revise(key, this.taskCard(task));
              // A managed edit can change Discord's copy while the archived source payload stays identical.
              store.db
                .query(
                  'UPDATE outbox SET pending=1,revision=revision+1,nextAttempt=0 WHERE key=? AND pending=0 AND message IS NOT NULL'
                )
                .run(key);
            }
          }
          store.db.query('DELETE FROM meta WHERE key=?').run(restoredCards);
        })
        .immediate();
    const controls = `board-outcome-controls:${forum}`;
    const layout =
      (this.factory ? 'factory-issue-controls-v1:' : 'assign-hold-v1:') +
      (this.config?.swarm
        ? `review-${this.config.artifacts?.enabled ?? true}-${swarmLaunchVersion(this.config.swarm)}`
        : '1');
    if (!parked && store.getMeta(controls) !== layout)
      store.db
        .transaction(() => {
          const rows = store.db.query<{ view: string }, [string]>(`SELECT view FROM board_tasks WHERE forum=?
        AND json_extract(view,'$.channel') IS NOT NULL AND json_extract(view,'$.state') NOT IN ('completed','canceled')`);
          for (const { view } of rows.all(forum)) {
            const task: Task = JSON.parse(view);
            store.revise(
              `board:${forum}:${task.id}:${task.channel}`,
              this.taskCard(task)
            );
          }
          store.setMeta(controls, layout);
        })
        .immediate();
    if (!parked)
      store.db
        .query(
          `UPDATE outbox SET blocked=0,nextAttempt=0,failure=NULL WHERE blocked=1
      AND failure=? AND json_extract(payload,'$.boardTask.forum')=?
      AND EXISTS (SELECT 1 FROM board_tasks WHERE forum=? AND id=json_extract(outbox.payload,'$.boardTask.id')
        AND json_extract(view,'$.channel')=outbox.channel)`
        )
        .run(InactiveBoardPost.code, forum, forum);
  }
  writerHandoff() {
    return writerHandoff(this.store.db, this.tasks.forum);
  }
  private activeNativeWriter() {
    const handoff = this.writerHandoff();
    if (handoff?.state === 'sealed') throw new Error('The native task writer is sealed for recovery.');
    return handoff?.state === 'native' ? handoff : undefined;
  }
  sourceFenced() {
    return sourceFenced(this.writerHandoff());
  }
  writerAvailable() {
    return writerAvailable(this.writerHandoff());
  }
  transferred() {
    return transferred(this.writerHandoff());
  }
  issueAction(task: Task): IssueAction | undefined {
    if (this.factory) return this.factory.issueAction(task);
    // Without Factory configuration an issue post stays inactive: an ordinary start would run it on the default repository.
    if (task.channel && task.channel === task.recordAfter &&
        this.store.db.query("SELECT 1 FROM pragma_table_info('board_factory_changes') WHERE name='triageScope'").get() &&
        issuePost(this.store.db, task)) return 'inactive';
  }
  taskCard(task: Task, managed = false, draining = true) {
    return boardCard(this.tasks.forum, task, this.config?.swarm, this.config?.artifacts?.enabled, managed, draining, this.issueAction(task));
  }
  inThread(channel: string) {
    const park = this.writerHandoff();
    return transferred(park)
      ? this.managed.linked(park.ticket, channel)
      : this.tasks.inThread(channel);
  }
  boundTask(id: string, channel: string, boundary: string | undefined) {
    const task = this.inThread(channel);
    if (task?.id === id && task.recordAfter === boundary) return task;
  }
  scopedTask(id: string) {
    const park = this.writerHandoff();
    return park?.state === 'native' ? this.managed.current(park.ticket, id) : this.tasks.get(id);
  }
  discussionPartition() {
    const park = this.writerHandoff();
    return park?.state === 'native' ? historyPartition(this.tasks.forum, park.ticket) : this.tasks.forum;
  }
  discussionSource(channel: string, message: string) {
    return this.tasks.source(channel, message, this.discussionPartition());
  }
  decisionEvidence(id: string, channel: string, seq: number, includeFiles=false) {
    if (!Number.isSafeInteger(seq) || seq < 1) return;
    const task = this.scopedTask(id);
    if (task.channel !== channel || seq <= this.snapshotDiscussion(task).after) return;
    const partition = this.discussionPartition();
    const [entry] = this.tasks.events(seq - 1, id, true, partition, seq + 1, task);
    if (entry?.seq !== seq || !isBoardReply(entry)) return;
    let current = seq;
    const original = entry.revises ?? seq;
    if (entry.source) {
      const latest = this.discussionSource(channel, entry.source.message);
      if (entry.source.channel !== channel || latest?.task !== id || latest.type === 'message.deleted') return;
      current = latest.seq;
    } else {
      const update = this.store.db.query<{seq:number},[string,string,string,number]>(
        "SELECT MAX(seq) AS seq FROM board_events WHERE forum IN (?,?) AND root=? AND json_extract(fact,'$.revises')=?"
      ).get(this.tasks.forum, partition, id, original);
      current = update?.seq ?? original;
    }
    const latest = current === seq ? entry : this.tasks.events(current - 1, id, true, partition, current + 1, task)[0];
    if (latest?.seq !== current || !isBoardReply(latest)) return;
    const message = entry.source?.message ?? this.store.messageId('board-entry:' + this.tasks.forum + ':' + original);
    const files=includeFiles ? (entry.files??[]).filter(f=>
      (latest.files??[]).some(current=>sameNamedFile(current, f) && current.discordId === f.discordId)
    ).map(({name,size,hash})=>({name,size,hash})) : undefined;
    return { seq, message, text: String(latest.text ?? ''), ...(files ? {files} : {}) };
  }
  recordingTasks() {
    const park = this.writerHandoff();
    return park?.state === 'native' ? this.managed.recording(park.ticket) : this.tasks.recording();
  }
  async recordDiscordReply(
    actor: string,
    request: string,
    input: unknown,
    task: Task,
    entry: BoardEntry & { source: NonNullable<BoardEntry['source']> },
    files: UploadFile[]
  ) {
    const park = this.writerHandoff();
    const mayRecord=()=>this.memberAccess.messagePolicy(actor.slice(8),entry.source.message,entry.source.editedAt)==='record';
    if(actor.startsWith('discord:') && !mayRecord())return 'deferred' as const;
    if (park?.state !== 'native') return this.post(actor, request, input, task.id, entry, files);
    const authorize = async () => {
      if (
        !this.boundTask(task.id, entry.source.channel, task.recordAfter) ||
        !actor.startsWith('discord:') || !mayRecord() ||
        !(await this.postAccess(actor.slice(8), entry.source.channel, 'write')) || !mayRecord()
      )
        throw new Error('The Discord contributor or task post is unavailable.');
      return undefined;
    };
    if (entry.source.editedAt && this.discussionSource(entry.source.channel, entry.source.message))
      return this.managed.editDiscord(park, actor, request, input, task.id, entry, files, authorize);
    return this.managed.post(
      park,
      actor,
      request,
      task.id,
      entry.text,
      input,
      this.config?.artifacts ?? defaultArtifacts,
      async () => files,
      authorize,
      { incoming: { source: entry.source, notices: entry.notices ?? [] } }
    );
  }
  snapshotDiscussion(task: Task) {
    return this.tasks.snapshotDiscussion(task, this.discussionPartition());
  }
  discussionLines(
    id: string, channel: string, snapshot: ReturnType<TaskBoard['snapshotDiscussion']>, guidance?: ReadonlyMap<number, string>
  ) {
    return this.tasks.discussionLines(id, channel, snapshot, this.discussionPartition(), guidance);
  }
  async deliverNativeCards(
    edit: (task: Task, message: string) => Promise<void>,
    first?: (task: Task, retry: boolean) => Promise<string>,
    reply?: Parameters<ManagedTaskWriter['deliver']>[2]
  ) {
    const live = this.writerHandoff();
    if (live?.state !== 'native') return;
    return this.managed.deliver(
      live,
      async (task) => {
        const key = [this.tasks.forum, live.ticket, task.id] as const;
        const receipt = this.store.db
          .query<
            { message: string | null; attempted: number },
            [string, string, string]
          >('SELECT message,attempted FROM board_managed_cards WHERE forum=? AND ticket=? AND id=?')
          .get(...key);
        if (receipt && !receipt.message) {
          if (!first) throw new Error('The new task card needs its first delivery.');
          if (
            !task.owner.startsWith('discord:') ||
            !task.channel ||
            !(await this.postAccess(task.owner.slice(8), task.channel, 'write'))
          )
            throw new Error('The task post is unavailable to its creator.');
          this.store.db
            .query('UPDATE board_managed_cards SET attempted=1 WHERE forum=? AND ticket=? AND id=?')
            .run(...key);
          const message = await first(task, !!receipt.attempted);
          if (!/^\d{1,20}$/.test(message) || BigInt(message) <= BigInt(task.recordAfter!))
            throw new Error('Invalid new task card receipt.');
          const payload = this.taskCard(task, true, this.managed.admission(live.ticket).draining);
          this.store.db
            .query('UPDATE board_managed_cards SET message=?,payload=? WHERE forum=? AND ticket=? AND id=?')
            .run(message, JSON.stringify(payload), ...key);
          return;
        }
        const message =
          receipt?.message ?? this.store.messageId(`board:${this.tasks.forum}:${task.id}:${task.channel}`);
        if (!message || !/^\d{1,20}$/.test(message)) throw new Error('Missing confirmed task card for ' + task.id);
        await edit(task, message);
      },
      reply
    );
  }
  async createTask(
    actor: string,
    request: string,
    create: Extract<BoardCommand, { action: 'create' }>,
    claim: boolean,
    guard?: () => Promise<void>
  ) {
    const park = this.activeNativeWriter();
    if (!park) {
      if (guard) await guard();
      return claim ? this.createClaimed(actor, request, create) : this.act(actor, request, create);
    }
    const authorize = create.channel
      ? async () => {
          if (!actor.startsWith('discord:') || !(await this.postAccess(actor.slice(8), create.channel!, 'write')))
            throw new Error('The task post is unavailable to its creator.');
          await guard?.();
        }
      : undefined;
    return this.managed.create(park, actor, request, create, claim, authorize);
  }
  async readTask(id: string) {
    const handoff = this.activeNativeWriter();
    return handoff ? this.managed.read(handoff, id) : this.tasks.get(id);
  }
  async history(after: number, id?: string, currentDiscussion = false, before?: number) {
    const park = this.activeNativeWriter();
    return park
      ? this.managed.history(park, after, id, currentDiscussion, before)
      : this.tasks.events(after, id, currentDiscussion, undefined, before);
  }
  async readReplyTip(id: string) {
    const park = this.activeNativeWriter();
    return park
      ? this.managed.replyTip(park, id)
      : replyTip(this.store.db, this.tasks.forum, this.tasks.get(id));
  }
  async postHistory(member: string, channel: string, id?: string, boundary?: string, before = Number.MAX_SAFE_INTEGER) {
    const original = this.inThread(channel);
    if (!original?.recordAfter || (id && original.id !== id) || (boundary && original.recordAfter !== boundary))
      throw new Error('Open history in its current task post.');
    const check = async () => {
      if (!(await this.postAccess(member, channel, 'read'))) throw new Error('This task post is unavailable.');
      if (!this.boundTask(original.id, channel, original.recordAfter))
        throw new Error('The task post changed. Open its history again.');
    };
    await check();
    const rows = await this.history(0, original.id, true, before);
    await check();
    return { id: original.id, boundary: original.recordAfter, entries: rows.slice(0, 8), older: rows.length > 8 };
  }
  ownerControl(actor: string, request: string, command: OwnerControl, authorize?: () => Promise<void>) {
    return this.taskControl(actor, request, command, authorize);
  }
  private async taskControl(actor: string, request: string, command: OwnerControl | LeaseControl, authorize?: () => Promise<void>) {
    const handoff = this.activeNativeWriter();
    if (!handoff) {
      if (authorize) await authorize();
      return this.act(actor, request, command);
    }
    try {
      return await this.managed.control(handoff, actor, request, command, authorize);
    } finally {
      this.schedule();
    }
  }
  checkOpen() {
    this.shutdown.signal.throwIfAborted();
  }
  act(actor: string, request: string, command: BoardCommand): Task {
    this.memberAccess.assertActor(actor);
    try {
      return this.tasks.execute(actor, request, command);
    } finally {
      this.updated();
    }
  }
  transaction<T>(work: () => T, leasesChanged = true): T {
    try {
      return this.store.db.transaction(work).immediate();
    } finally {
      this.updated(leasesChanged);
    }
  }
  async canDeliverManagedReply(id: string, event: string) {
    const park = this.writerHandoff();
    if (park?.state !== 'native') return false;
    const row = this.store.db
      .query<
        { actor: string },
        [string, string, string, string]
      >("SELECT actor FROM board_managed_requests WHERE forum=? AND ticket=? AND event=? AND json_extract(command,'$.id')=? AND json_extract(command,'$.action')='post'")
      .get(this.tasks.forum, park.ticket, event, id);
    if (!row) return false;
    return !row.actor.startsWith('swarm:') || this.workerCanPost(park.ticket, row.actor, id);
  }
  private async workerCanPost(ticket: string, actor: string, id: string) {
    const task = this.scopedTask(id);
    const member = workerLauncher(this.store.db, this.tasks.forum, ticket, actor, task);
    return !!(member && task.channel && this.config?.swarm?.launcherUserIds.includes(member) &&
      await this.postAccess(member, task.channel, 'write'));
  }
  reserveNativeWorker(id: string, prepare: (task: Task, ticket: string, draining: boolean) => void) {
    const park = this.writerHandoff();
    if (park?.state !== 'native') throw new Error('The native task writer is unavailable.');
    return this.managed.reserve(park, id, prepare);
  }
  postWorker(
    actor: string,
    request: string,
    input: unknown,
    id: string,
    text: string,
    files: () => Promise<UploadFile[]>,
    authorize?:()=>Promise<void>
  ) {
    const park = this.writerHandoff();
    if (park?.state !== 'native') throw new Error('The native task writer is unavailable.');
    return this.managed.post(park, actor, request, id, text, input, this.config?.artifacts ?? defaultArtifacts, files, async () => {
      if (!(await this.workerCanPost(park.ticket, actor, id))) throw new Error('The launcher or original task post is unavailable.');
      await authorize?.();
      return undefined;
    });
  }
  reserveWorker(
    actor: string,
    request: string,
    id: string,
    epoch: number,
    record: (task: Task) => void,
    predecessor?: string
  ): void {
    this.transaction(() => {
      // Only the already-admitted pair can replace its implementer with a reviewer during a drain.
      const handoff =
        predecessor !== undefined &&
        request === predecessor + '-review' &&
        Boolean(
          this.store.db
            .query(
              `
        SELECT 1 FROM board_workers w JOIN board_worker_reviews r ON r.implementer=w.id
        WHERE w.forum=? AND w.task=? AND w.epoch=? AND w.id=? AND w.stage='ended' AND r.reviewer IS NULL`
            )
            .get(this.tasks.forum, id, epoch, predecessor)
        );
      if (predecessor !== undefined && !handoff) throw new Error('This review handoff is no longer active.');
      const task = this.tasks.execute(
        actor,
        request,
        { action: 'claim', id, token: this.credential(actor, id), expectedEpoch: epoch },
        handoff
      );
      record(task);
    });
  }
  post(
    actor: string,
    request: string,
    input: unknown,
    id: string,
    entry: BoardEntry,
    files: UploadFile[] = [],
    source?: ReplySource
  ) {
    this.shutdown.signal.throwIfAborted();
    const limits = this.config?.artifacts ?? defaultArtifacts;
    this.memberAccess.assertActor(actor);
    const receipt = this.tasks.post(actor, request, input, id, entry, (seq, task) => {
      const key = `board-entry:${this.tasks.forum}:${seq}`;
      const at = Date.now();
      for (const file of files) retainBoardFile(this.store, key + ':' + file.hash, key, file, limits, at);
      if (entry.source?.editedAt)
        refreshRecoveredCopy(
          this.store.db,
          this.tasks.forum,
          entry.source.channel,
          entry.source.message,
          entry.files ?? [],
          entry.source.attachmentIds
        );
      if (!entry.source && task.channel && task.recordAfter) {
        const member = entry.after !== undefined && /^discord:\d{1,20}$/.test(actor) ? actor.slice(8) : undefined;
        const marker = source || member ? randomBytes(12).toString('hex') : '';
        this.store.enqueue(key, task.channel, taskReplyCard(actor, entry.text, entry.files, {
          forum: this.tasks.forum, id, state: task.state, entry: seq, scopedNonce: true,
          ...(member && { contributor: { member, recordAfter: task.recordAfter, marker } }),
          ...(source && stampReply(source, task.recordAfter, marker)),
          replyTo: entry.replyTo
        }));
      }
    });
    this.updated(false);
    return receipt;
  }
  async postLocal(
    actor: string,
    request: string,
    id: string,
    text: string,
    options: {
      path?: string;
      after?: number;
      withAccess?: <T>(work: () => T) => Promise<T>;
      scope?: () => TaskScope;
      audit?: BoardAuditSource;
    } = {}
  ) {
    const { path, after, withAccess = async (work) => work(), scope } = options;
    if(options.audit && actor!=='discord:'+options.audit.member) throw new Error('Invalid audit author.');
    const transfer = this.activeNativeWriter();
    const limits = this.config?.artifacts ?? defaultArtifacts;
    const readFiles = async () => {
      if (!path) return [];
      if (!limits.enabled) throw new Error('File sharing is disabled');
      const roots = [...(this.config?.projectRoots ?? []), ...limits.roots];
      const {
        result: { artifact },
        bytes
      } = await this.health.during('uploads',()=>readSharedFile(path, roots, Math.min(limits.maxFileBytes, limits.maxTotalBytes)));
      return [{ ...artifact, data: bytes }];
    };
    const condition = after === undefined ? {} : { after };
    const input = { action: 'post', id, text, path, ...condition };
    if (transfer)
      return this.managed.post(
        transfer,
        actor,
        request,
        id,
        text,
        input,
        limits,
        readFiles,
        () => withAccess(() => scope?.()),
        { after, audit:options.audit?.checkIn ?? (options.audit ? true : undefined) }
      );
    const source = () => options.audit ? {audit:options.audit} : scope ? { actor, scope: scope() } : undefined;
    const prior = await withAccess(() => {
      this.tasks.get(id);
      const receipt = this.tasks.receipt<{ seq: number }>(actor, request, input);
      return receipt ?? (path ? undefined : this.post(actor, request, input, id, { text, ...condition }, [], source()));
    });
    if (prior) return prior;
    const files = await readFiles();
    const { data, ...artifact } = files[0]!;
    return withAccess(() =>
      this.post(actor, request, input, id, { text, ...condition, files: [artifact] }, files, source())
    );
  }
  async readEvidence(id: string, seq: number, hash: string, scoped = false) {
    const park = this.activeNativeWriter();
    return park
      ? this.managed.file(park, id, seq, hash, scoped)
      : this.evidence(id, seq, hash, scoped);
  }
  evidence(id: string, seq: number, hash: string, scoped = false): Buffer {
    this.tasks.checkEvidence(id, seq, hash, scoped);
    const bytes = this.store.artifactBlob(hash);
    if (!bytes) throw new Error('The saved evidence has expired');
    return bytes;
  }
  async recoveredFile(
    origin: string,
    id: string,
    reader: { profile: string } | { credential: string } | { member: string }
  ) {
    const { forum } = this.tasks;
    if ('profile' in reader) {
      const actor = `local:${process.getuid!()}+${reader.profile}`;
      return readRecoveredFile(this.store.db, forum, origin, id, actor, true);
    }
    const caller = () => {
      if ('member' in reader) return { actor: 'discord:' + reader.member, member: reader.member };
      const pair = this.decisions.agentEnrollment(reader.credential);
      return { actor: 'agent:' + pair.agent, member: pair.owner };
    };
    const before = caller();
    if (!(await this.postAccess(before.member, forum, 'read'))) throw new Error('Recovered file unavailable.');
    const after = caller();
    if (before.actor !== after.actor || before.member !== after.member) throw new Error('Recovered file unavailable.');
    return readRecoveredFile(this.store.db, forum, origin, id, after.actor, false);
  }
  private credential(actor: string, id: string): string {
    return claimCredential(this.secret, actor, id);
  }
  private workCommand(
    actor: string,
    action: string,
    id: string,
    epoch?: number,
    result?: string,
    review?: ReviewCandidate
  ): LeaseControl | Extract<BoardCommand, { action: 'unblock' }> {
    const token = this.credential(actor, id);
    if (action === 'claim') return { action, id, token, expectedEpoch: epoch };
    if (epoch === undefined || !Number.isSafeInteger(epoch) || epoch < (action === 'unblock' ? 0 : 1))
      throw new Error('Supply the epoch returned by claim');
    if (action === 'unblock') return { action, id, epoch };
    if (!isLeaseAction(action))
      throw new Error('Unknown task action');
    return { action, id, epoch, token, result, review };
  }
  work(
    actor: string,
    request: string,
    action: string,
    id: string,
    epoch?: number,
    result?: string,
    review?: ReviewCandidate
  ): Task {
    return this.act(actor, request, this.workCommand(actor, action, id, epoch, result, review));
  }
  async workerControl(
    actor: string,
    request: string,
    action: string,
    id: string,
    epoch?: number,
    result?: string,
    authorize?: () => Promise<void>,
    review?: ReviewCandidate
  ) {
    const command = this.workCommand(actor, action, id, epoch, result, review);
    return this.taskControl(actor, request, command, authorize);
  }
  private nativeChanged(tasks: readonly Task[] = []) {
    if (this.shutdown.signal.aborted) return;
    this.schedule();
    this.changed.dispatchEvent(new Event('worker-progress'));
    if (tasks.length) this.changed.dispatchEvent(new Event('commit'));
    for (const task of tasks) this.changed.dispatchEvent(new Event('commit:' + task.id));
    for (const task of tasks) this.changed.dispatchEvent(new Event('managed:' + task.id));
    if (tasks.some((task) => task.state === 'ready')) this.changed.dispatchEvent(new Event('native-ready'));
    if (tasks.length) this.onWorkChanged?.();
    this.onNativeCard?.();
  }
  async changeAdmission(actor: string, request: string, draining: boolean, expected?: number) {
    const park = this.writerHandoff();
    if (park?.state !== 'native') return this.admission(actor, request, draining, expected);
    const result = await this.managed.changeAdmission(park, actor, request, draining, expected);
    this.changed.dispatchEvent(new Event('admission'));
    this.nativeChanged();
    return result;
  }
  private schedule(): void {
    if (this.shutdown.signal.aborted) return;
    const park = this.writerHandoff();
    let next = park?.state === 'native' ? this.managed.leases(park.ticket).next : this.tasks.nextDeadline();
    if (park?.state === 'native' && this.managed.status(park.ticket).requests)
      next = Math.min(next ?? Infinity, Date.now() + 1000);
    if (next === this.deadline) return;
    clearTimeout(this.timer);
    this.deadline = next;
    if (next !== null)
      this.timer = setTimeout(
        () => {
          this.deadline = null;
          if (park?.state === 'native') {
            void this.managed.tick(park).then(
              () => this.nativeChanged(),
              (error) => {
                if (this.shutdown.signal.aborted) return;
                console.error('Native lease recovery:', error);
                this.timer = setTimeout(() => this.schedule(), 1000);
              }
            );
          } else {
            this.tasks.expire();
            this.updated();
          }
        },
        Math.max(0, next - Date.now())
      );
  }
  unlink(channel: string): void {
    this.tasks.unlink(channel);
    this.updated();
  }
  async recordDiscordRemoval(task: Task, channel: string, message: string) {
    if (!this.boundTask(task.id, channel, task.recordAfter)) return;
    const park = this.writerHandoff();
    if (park?.state === 'native') return this.managed.removeDiscord(park, task, message);
    if (this.sourceFenced()) return 'deferred' as const;
    this.removeMessage(channel, message);
  }
  removeMessage(channel: string, message: string): void {
    this.store.db
      .transaction(() => {
        this.tasks.removeMessage(channel, message);
        refreshRecoveredCopy(this.store.db, this.tasks.forum, channel, message, []);
      })
      .immediate();
    this.updated(false);
  }
  private updated(leasesChanged = true): void {
    if (this.store.db.inTransaction) return;
    if (leasesChanged) {
      this.schedule();
      this.changed.dispatchEvent(new Event('worker-progress'));
    }
    const latest = this.tasks.lastSequence();
    if (latest === this.notified) return;
    const roots = this.scopedWaiters ? this.tasks.changedRoots(this.notified) : [];
    const owners = this.readyWaiters ? this.tasks.newlyReadyOwners(this.notified) : [];
    this.notified = latest;
    this.changed.dispatchEvent(new Event('commit'));
    for (const id of roots) this.changed.dispatchEvent(new Event(`commit:${id}`));
    for (const owner of owners) this.changed.dispatchEvent(new Event(`ready:${owner}`));
    if (leasesChanged) this.onWorkChanged?.();
    this.flush();
  }
  async serviceHealth(member?:string) {
    const forum = this.tasks.forum;
    if (member !== undefined && (!this.config?.boardOperatorUserIds?.includes(member) || !await this.postAccess(member,forum,'read')))
      throw Error('Service health requires a configured operator with Board access.');
    const resources=await this.health.resources(this.store.db);
    if (member!==undefined && !resources.registryReadable) {
      if (!await this.postAccess(member,forum,'read')) throw Error('Board access changed.');
      return {...resources,ready:false,reports:this.analytics.queue.status(),visibleHeldAgents:null};
    }
    const load=member===undefined ? {host:{...this.health.hostLoad(),namedBoards:this.spaces?.queueStatus()??null}} : {visibleHeldAgents:await this.presence.visibleHeld(member)};
    const ready=!!this.server && !this.shutdown.signal.aborted && resources.registryReadable &&
      (resources.storage.kind==='memory' || resources.storage.databaseBytes!==null);
    return {...resources,ready,reports:this.analytics.queue.status(),...load};
  }
  operations() {
    const { forum } = this.tasks;
    return this.store.db
      .transaction(() => {
        const handoff = this.writerHandoff();
        const native = transferred(handoff);
        const admission = native ? this.managed.admission(handoff.ticket) : this.tasks.admission();
        const leases = native
          ? this.managed.leases(handoff.ticket)
          : this.store.db
              .query<{ n: number; next: number | null }, [string]>(
                `
        SELECT COUNT(*) AS n, MIN(json_extract(view,'$.until')) AS next FROM board_tasks
        WHERE forum=? AND json_extract(view,'$.state')='claimed'`
              )
              .get(forum)!;
        const workers = hasTable(this.store.db, 'board_workers')
          ? this.store.db
              .query<
                { stage: string; n: number },
                [string]
              >("SELECT stage,COUNT(*) AS n FROM board_workers WHERE forum=? AND stage!='ended' GROUP BY stage ORDER BY stage")
              .all(forum)
          : [];
        const deliveries = this.store.db
          .query<{ pending: number; blocked: number }, [string]>(
            `
        SELECT COUNT(*) FILTER (WHERE pending=1 AND blocked=0) AS pending, COUNT(*) FILTER (WHERE blocked=1) AS blocked
        FROM outbox WHERE COALESCE(json_extract(payload,'$.boardTask.forum'),json_extract(payload,'$.swarmRun.forum'))=?`
          )
          .get(forum)!;
        const managed = native ? this.managed.status(handoff.ticket) : undefined;
        deliveries.pending += managed?.pendingReplies ?? 0;
        return {
          ...admission,
          ...(handoff ? { writer: handoff.state, generation: handoff.generation } : {}),
          ...(managed ? { managed } : {}),
          activeClaims: leases.n,
          nextExpiry: leases.next,
          workers,
          deliveries,
          drained: admission.draining && leases.n === 0 && workers.length === 0 && !managed?.requests
        };
      })
      .deferred();
  }
  admission(actor: string, request: string, draining: boolean, expected?: number) {
    this.checkOpen();
    if (this.sourceFenced()) throw new Error('The task writer is parked for handoff.');
    const previous = this.tasks.admission().revision;
    const receipt = this.tasks.setAdmission(actor, request, draining, expected);
    if (this.tasks.admission().revision !== previous) this.changed.dispatchEvent(new Event('admission'));
    return receipt;
  }
  async waitForDrain(revision: number, signal: AbortSignal) {
    return this.watch(['worker-progress', 'admission'], signal, async () => {
      const status = this.operations();
      if (status.revision !== revision || !status.draining)
        throw new Error('This drain has been superseded. Refresh its status.');
      return status.drained ? status : undefined;
    });
  }
  createClaimed(actor: string, request: string, create: Extract<BoardCommand, { action: 'create' }>) {
    return this.transaction(() => this.tasks.createClaimed(actor, request, create, (id) => this.credential(actor, id)));
  }
  takeReady(actor: string, request: string, owners: string[], id: string | undefined, filter: TaskFilter) {
    return this.tasks.claimReady(actor, request, owners, (task) => this.credential(actor, task), id, filter);
  }
  spaceChanged(id: string) {
    this.spaces?.wakeWatchers(id);
    this.changed.dispatchEvent(new Event('space:' + id));
  }
  async watch<T>(keys: string[], signal: AbortSignal, check: () => T | undefined | Promise<T | undefined>): Promise<T> {
    const aborted = AbortSignal.any([signal, this.shutdown.signal]);
    const ready = keys.some((key) => key.startsWith('ready:'));
    const scoped = keys.some((key) => key.startsWith('commit:'));
    if (ready) this.readyWaiters++;
    if (scoped) this.scopedWaiters++;
    try {
      for (;;) {
        aborted.throwIfAborted();
        const wake = Promise.withResolvers<void>();
        const notify = () => wake.resolve();
        for (const key of keys) this.changed.addEventListener(key, notify);
        aborted.addEventListener('abort', notify);
        try {
          const value = await check();
          if (value !== undefined) return value;
          aborted.throwIfAborted();
          await this.health.during('waits',()=>wake.promise);
        } finally {
          for (const key of keys) this.changed.removeEventListener(key, notify);
          aborted.removeEventListener('abort', notify);
        }
      }
    } finally {
      if (ready) this.readyWaiters--;
      if (scoped) this.scopedWaiters--;
    }
  }
  async watchLease(actor: string, id: string, epoch: number, signal: AbortSignal, authorize?: () => Promise<void>) {
    if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error('Supply the epoch returned by claim');
    return this.watch(['commit:' + id, 'managed:' + id, 'credential:' + actor], signal, async () => {
      await authorize?.();
      const task = await this.readTask(id);
      await authorize?.();
      return task.holder === actor && task.epoch === epoch && task.state === 'claimed'
        ? undefined
        : { state: task.state };
    });
  }
  private async claimReady(caller: { actor: string } | { credential: string }, request: string, from: string[],
    wait: boolean, signal: AbortSignal, filter: TaskFilter) {
    const { actor, assigned } = 'credential' in caller
      ? this.assigned.readyQueue(caller.credential, from, request, signal, filter)
      : { actor: caller.actor, assigned: undefined };
    if (from.some(owner => !/^(discord:\d+|local:\d+\+[a-zA-Z0-9._-]{1,80})$/.test(owner)))
      throw new Error('Use the exact task owner ID with --from');
    const owners = [...new Set([actor, ...from])].sort();
    const park = this.writerHandoff();
    if (park?.state === 'sealed') throw new Error('The native task writer is unavailable.');
    const poll = async () => {
      assigned?.check();
      if (park?.state === 'native') {
        try {
          return await this.managed.ready(park, actor, request, owners, filter, signal, assigned?.allows);
        } finally {
          this.schedule();
        }
      }
      if (assigned) return assigned.next();
      this.checkOpen();
      signal.throwIfAborted();
      try {
        return this.takeReady(actor, request, owners, undefined, filter);
      } finally {
        this.updated();
      }
    };
    const keys = park?.state === 'native' ? ['native-ready'] : owners.map(owner => 'ready:' + owner);
    if (assigned || park?.state === 'native') keys.push('credential:' + actor);
    const task = wait ? await this.watch([...keys, 'admission'], signal, poll) : await poll();
    if (!task) throw new Error(assigned ? 'No ready task assigned to this agent' : 'No ready task from the selected owners');
    return task;
  }
  private async wait(after: number, signal: AbortSignal, id?: string) {
    return this.watch([id ? 'commit:' + id : 'commit', 'writer-sealed'], signal, async () => {
      const page = await this.history(after, id);
      return page.length ? page : undefined;
    });
  }
  private publishReply(actor: string, task: string, stage: string, writer: string, reply: string, revision?: string) {
    if (revision !== undefined && !/^[1-9]\d{0,14}$/.test(revision)) throw Error('Select the current native revision.');
    return publishNativeReply(this.store, this, this.config?.artifacts ?? defaultArtifacts,
      this.secret, actor, task, stage, writer, reply, optionalNumber(revision));
  }
  private async admissionRequest({ actor, request, options, signal }: HostRequest, draining: boolean, raw?: string) {
    const expected = optionalNumber(raw);
    if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0))
      throw Error('Supply the displayed admission revision.');
    const receipt = await this.changeAdmission(actor, request, draining, expected);
    return options.waitForDrain ? this.waitForDrain(receipt.revision, signal) : { receipt, status: this.operations() };
  }
  private readonly decisionRoutes = decisionCommands<{ bearer: string; body: BoardRequest }>({
    'prepare-rotation': ({ bearer }, [id]) => this.decisions.prepareRotation(bearer, id),
    pair: ({ bearer }, [id, key]) => this.decisions.pair(bearer, id, key, this.config?.boardRequireEnrollmentInvite),
    decision: ({ bearer }, [task, key]) => this.decisions.proposal(bearer, task, key),
    propose: ({ bearer, body }, [task, key, title, ...choices]) =>
      this.decisions.proposal(bearer, task, key, { ...proposalOptions(body), title, choices })
  });
  private readonly host = hostCommands<HostRequest>({
    'watch-lease': ({ actor, signal }, [id, epoch]) => this.watchLease(actor, id, epoch, signal),
    'seal-native': async (_, [ticket]) => {
      const sealed = await this.managed.seal(ticket);
      this.changed.dispatchEvent(new Event('writer-sealed'));
      return sealed;
    },
    'publish-reply': ({ actor }, args) => this.publishReply(actor, ...args),
    'publish-edit': ({ actor }, args) => this.publishReply(actor, ...args),
    'publication-receipts': (_, [subject]) => exportPublications(this.store, this.tasks.forum, subject),
    'publication-status': (_, [subject, key]) => {
      const receipt = publicationReceipt(this.store, this.tasks.forum, subject, key);
      if (!receipt) throw Error('No matching native publication.');
      return receipt;
    },
    'recovery-map': (_, args) => this.tasks.recoveredRecord('task', ...args),
    'recovery-message': (_, args) => this.tasks.recoveredRecord('message', ...args),
    'recovery-receipt': (_, args) => this.tasks.recoveredRecord('receipt', ...args),
    analytics: ({ body, signal }) => this.analytics.command(body.args, signal),
    listeners: ({ body }) => this.listenerHistory.command(body.args),
    operations: () => this.operations(),
    resume: (ctx, [revision]) => this.admissionRequest(ctx, false, revision),
    drain: (ctx, [revision]) => this.admissionRequest(ctx, true, revision),
    plan: ({ actor, body }, [id]) => {
      if (body.plan === undefined) throw Error(boardUsage);
      return this.plans.apply(actor, id, body.plan);
    },
    'plan-status': ({ actor }, [id]) => this.plans.receipt(actor, id),
    needs: ({ actor, request, body }, [id, ...needs]) =>
      this.act(actor, request, { action: 'needs', id, needs, expectedRevision: expectedRevision(body.version, 'prerequisites') }),
    hold: ({ actor, request, options }, [id, reason]) => this.act(actor, request, { action: 'hold', id, reason, kind: options.kind }),
    assign: ({ actor, request, body, options }, [id, assignee]) => {
      if (!!options.pool === (assignee !== undefined)) throw Error(boardUsage);
      return this.ownerControl(actor, request, { action: 'assign', id, assignee: assignee ?? null,
        expectedRevision: expectedRevision(body.version, 'assignment') });
    },
    'reply-tip': (_, [id]) => this.readReplyTip(id),
    post: ({ actor, request, options }, [id, text]) => this.postLocal(actor, request, id, text, { path: options.file, after: options.after }),
    file: async (_, [id, entry, hash]) => boardFileResponse(await this.readEvidence(id, entry, hash)),
    list: ({ filter }, [after]) => {
      const handoff = this.activeNativeWriter();
      return handoff ? this.managed.list(handoff, after, filter) : this.tasks.list(after, 100, filter);
    },
    reactions: ({ actor, edit }, [id]) => this.tasks.reactionGroups(actor, id, edit.entry),
    react: ({ actor, request, options, edit }, [id, emoji]) =>
      this.transaction(() => this.tasks.react(actor, request, id, edit.entry, emoji, !options.remove), false),
    labels: ({ edit }, [id]) => this.tasks.labels(id, edit.entry),
    label: ({ actor, request, edit }, [id]) => this.transaction(() => this.tasks.label(actor, request, id, edit.entry, edit.changes, edit.expected)),
    show: (_, [id]) => this.readTask(id),
    history: (_, [id, after]) => this.history(after, id),
    wait: ({ signal }, [after, id]) => this.wait(after, signal, id),
    create: ({ actor, request, body, options }, [text, ...needs]) =>
      this.createTask(actor, request, { action: 'create', text, needs, assignee: options.assignee,
        labels: body.labels === undefined ? undefined : planLabels(labelEdits(body.labels)) }, !!options.createClaim),
    cancel: ({ actor, request }, [id, reason]) => this.ownerControl(actor, request, { action: 'cancel', id, reason }),
    reopen: ({ actor, request }, [id]) => this.ownerControl(actor, request, { action: 'reopen', id }),
    unblock: ({ actor, request }, [id, epoch]) => this.workerControl(actor, request, 'unblock', id, epoch)
  });
  private listenFactory(): void {
    if (!this.factory || !this.config?.factory || this.shutdown.signal.aborted) return;
    try {
      this.factoryServer = serveFactory(this.factory, this.config.factory);
      this.factory.receiverOnline = true;
      if (this.factoryRetry) console.info('Factory webhook listener recovered.');
      this.factoryRetry = undefined;
    } catch {
      // Keep the Board socket and ordinary session bridge available while the port is occupied.
      this.factory.receiverOnline = false;
      if (!this.factoryRetry) console.warn('Factory webhook listener unavailable. Retrying the configured loopback port.');
      this.factoryRetry = setTimeout(() => this.listenFactory(), 3_000);
      this.factoryRetry.unref();
    }
  }
  listen(dir: string): void {
    if (this.config?.boardSpaces)
      this.spaces = new BoardSpaces(this.store, this, dir, this.config.boardOperatorUserIds ?? [], this.config.allowedUserIds ?? [], this.config.boardLinearSources, this.linearHTTP, this.config.boardLinearWebhookPort);
    if (this.config?.boardNotes !== false) this.notes = new BoardNotes(this.store, this, dir);
    const unix = socketPath(dir);
    mkdirSync(dirname(unix), { recursive: true, mode: 0o700 });
    chmodSync(dirname(unix), 0o700);
    if (lstatSync(unix, { throwIfNoEntry: false })?.isSocket()) unlinkSync(unix);
    this.server = Bun.serve({
      // Bun honors the listener timeout on Unix sockets but declares it only for TCP.
      ...({ unix, idleTimeout: 0 } as { unix: string }),
      maxRequestBodySize: Math.max(4 * 1024 * 1024,this.directMessages?.fileLimit??0),
      fetch: req => this.health.handle(async () => {
        const path = new URL(req.url).pathname;
        if(path==='/dm/attachment' && this.directMessages)
          return this.health.during('uploads',()=>dmUpload(req,this.directMessages!));
        // Keep the original limit for command and SDK traffic when the DM upload limit is larger.
        if((this.directMessages?.fileLimit??0)>4*1024*1024 && req.body) {
          const length=req.headers.get('content-length');
          if(length && Number(length)>4*1024*1024)return new Response(null,{status:413});
          if(!length){
            try {req=new Request(req,{body:new Uint8Array(await boundedBody(req,4*1024*1024))});}
            catch{return new Response(null,{status:413});}
          }
        }
        if (path.startsWith('/sdk/')) {
          if (!this.spaces) return new Response(null, { status: 404 });
          return boardProtocol(this, this.spaces, req);
        }
        if (req.method !== 'POST' || path !== '/board') return new Response(null, { status: 404 });
        const authorization = req.headers.get('authorization');
        const bearer = boardBearer(authorization);
        const observed = bearer && this.agentAccess.enrollment(bearer, 'worker');
        if (observed) this.presence.seen(observed.agent);
        let deadline: { signal: AbortSignal; target: string } | undefined;
        const dispatch = async () => {
          const payload = await req.text();
          const size = Buffer.byteLength(payload);
          if (size > planBytes + 32 * 1024) return new Response(null, { status: 413 });
          const body = boardEnvelope(payload, size);
          const { args, profile, request, pictureUpload, noteBody, labels, state, by, post, unset, conditions, absent } = body;
          const [action = '', id, epoch] = args;
          const actor = `local:${process.getuid!()}+${profile}`;
          if (bearer && !observed && !['pair','space','dm'].includes(action) && this.agentAccess.enrollment(bearer, 'reader'))
            throw Error('This command is unavailable to a read-only observer.');
          const options = boardOptions(body);
          const { waitForWork, waitSeconds, after, file, assignee, remove, entry } = options;
          const waiting = waitForWork === true || waitSeconds !== undefined;
          if (waitSeconds !== undefined)
            deadline = { signal: AbortSignal.timeout(waitSeconds * 1000), target: listenerWaitTarget(action, id) ?? 'a ready task' };
          const signal = deadline ? AbortSignal.any([req.signal, deadline.signal]) : req.signal;
          // Keep the diagnostics available when a normal Board table is unreadable.
          if (action === 'health' || action === 'ready') {
            if(authorization !== null)throw Error('This command is unavailable to an assigned agent');
            if(action==='ready' && args.length!==1)throw Error('Use board ready.');
            if(args.length>2)throw Error('Use board health [OPERATOR_DISCORD_ID].');
            const health=await this.serviceHealth(id);
            if(action==='health')return health;
            return health.ready ? {ready:true} : Response.json({error:'The Board registry is unavailable.'},{status:503,headers:{'retry-after':'2'}});
          }
          const filter = taskFilter(
            action === 'create' ? undefined : labels,
            state,
            by,
            action === 'list' ? assignee : undefined,
            post
          );
          const edit: LabelCommand = {
            entry,
            changes: labelEdits(action === 'label' ? args.slice(2) : undefined, unset),
            expected: labelEdits(conditions, absent, true)
          };
          if (this.transferred() && !managedCommands.has(action))
            throw new Error('The managed task writer does not support this task command yet.');
          if(action==='inbox') {
            if(!bearer || !observed)throw Error('Use an enrolled credential with board inbox.');
            return this.decisions.workerInbox(bearer, args.slice(1), request);
          }
          if (action === 'presence') {
            if (!observed || !bearer || args.length !== 1) throw new Error('Use board presence with your enrolled credential.');
            return this.presence.detail(observed.owner, observed.agent, bearer);
          }
          if (action==='dm') {
            if (!bearer || !this.directMessages || !(observed || this.agentAccess.enrollment(bearer, 'reader'))) throw Error('Board direct messages are unavailable.');
            return this.directMessages.command(bearer,args.slice(1),request,signal);
          }
          if (chatCommands.includes(action)) {
            if (!bearer) throw new Error('Use an enrolled agent credential for private chat.');
            return this.chats.command(bearer, args, request, signal);
          }
          if (activityCommands.includes(action)) {
            const cursor = activityCursor(action, body.cursor);
            if (authorization !== null && !bearer) throw new Error('Invalid agent credential');
            const reader = bearer ? { credential: bearer } : { localActor: actor };
            return this.activity.command({ ...reader, context: id ?? '', signal }, args, request, cursor);
          }
          if(action==='participant' || action==='participant-picture') {
            if(!bearer || !id || !epoch || args.length!==3)throw Error('Use board participant TASK ACTOR|me --credential-file PATH.');
            const result = await this.analytics.assignedProfile(bearer,id,epoch,req.signal);
            return action==='participant-picture' ? this.profiles.pictures.response(result) : result;
          }
          if (action === 'search' || action === 'directory') {
            const { id, query, cursor } = searchOptions(body);
            if (authorization !== null) {
              if (!bearer || id === 'all') throw new Error('An enrolled worker searches one assigned task.');
              return action === 'directory'
                  ? await this.assigned.directory(bearer, id, query.text, cursor, req.signal)
                  : await this.assigned.search(bearer, id, query, cursor, req.signal);
            }
            if (action === 'directory')
              return this.browser.directory(actor, id, query.text, cursor, { signal: req.signal });
            await this.browser.prepareSearch(req.signal);
            return this.browser.searchLocal(actor, id, query, cursor);
          }
          if (action === 'recovery-file' && args.length === 3 && id && epoch) {
            if (authorization !== null && !bearer) throw new Error('Recovered file unavailable.');
            const file = await this.recoveredFile(id, epoch, bearer ? { credential: bearer } : { profile });
            return boardFileResponse(file.bytes);
          }
          if (['notes', 'note-history', 'save-notes'].includes(action)) {
            if (!this.notes) throw new Error('Task notes are unavailable.');
            return this.notes.command(actor, authorization, args, request, noteBody);
          }
          if(action==='run-work'){
            if(!bearer || !this.runWork)throw new Error('Run work requires an enrolled credential and a running swarm.');
            return this.runWork(bearer,args.slice(1));
          }
          if (action === 'claim-ready') {
            if (authorization !== null && !bearer) throw new Error('Invalid agent credential');
            return this.claimReady(bearer ? { credential: bearer } : { actor }, request, args.slice(1), waiting, signal, filter);
          }
          if (authorization !== null && assignedCommands.includes(action)) {
            if (!bearer) throw new Error('Invalid agent credential');
            return this.assigned.handle(bearer, args, request, signal, edit, file, remove, after);
          }
          if (action === 'space') {
            if (!this.spaces || !bearer)
              throw new Error('Named Boards require an enabled forum and an enrolled agent credential.');
            return this.spaces.command({ credential: bearer }, args.slice(1), request, body.cursor, req.signal);
          }
          if (action === 'picture') {
            if (!bearer) throw Error('Use your enrolled worker credential.');
            const target = 'agent:' + this.decisions.agentIdentity(bearer), who = { credential:bearer };
            const command = pictureArguments(args.slice(1));
            if (command?.[0] === 'set' && typeof pictureUpload==='string' && pictureUpload.length<=4*Math.ceil(maxPictureBytes/3)) {
              const bytes = Buffer.from(pictureUpload,'base64');
              if (bytes.toString('base64')!==pictureUpload) throw Error('Invalid picture encoding.');
              return this.profiles.edit(target,{kind:'upload',editor:who,bytes},request);
            }
            if (command?.[0] === 'pattern') return this.profiles.edit(target,{kind:'pattern',editor:who,seed:command[1]},request);
            if (command?.[0] === 'remove') return this.profiles.edit(target,{kind:'remove',editor:who},request);
            throw Error('Use picture set --file IMAGE, picture remove, or picture pattern SEED.');
          }
          if (action === 'runtime') {
            if (!bearer || id!=='set' || typeof epoch!=='string' || args.length!==3) throw Error('Use board runtime set JSON|null --credential-file PATH.');
            return this.profiles.edit('agent:'+this.decisions.agentIdentity(bearer),{kind:'runtime',editor:{credential:bearer},raw:epoch},request);
          }
          if (action === 'enrollment') {
            if (!bearer) throw Error('Supply a private credential file.');
            const command = enrollmentArguments(args.slice(1));
            if (command?.[0] === 'prepare') {
              const [, ...invite] = command;
              return this.enrollmentInvites.prepare(bearer, ...invite);
            }
            const invite=req.headers.get('x-diswarm-enrollment');
            if (command?.[0] === 'join' && invite) return this.enrollmentInvites.join(invite, bearer, command[1]);
            throw Error('Use board enrollment prepare or board enrollment join.');
          }
          const decision = this.decisionRoutes.get(action);
          if (decision) {
            if (!bearer) throw new Error('Use --credential-file with agent commands.');
            return decision({ bearer, body }, args.slice(1));
          }
          if (authorization !== null) throw new Error('This command is unavailable to an assigned agent');
          const host = this.host.get(action);
          if (host) return host({ actor, request, body, signal, options, filter, edit }, args.slice(1));
          const lease = leaseArguments(args);
          if (!lease) throw Error(boardUsage);
          const [operation, task, term, result] = lease;
          return this.workerControl(actor, request, operation, task, term, result);
        };
        try {
          const result = await dispatch();
          return result instanceof Response ? result : Response.json(result);
        } catch (error) {
          if (error instanceof BoardBusy) return Response.json({error:error.message},{status:503,headers:{'retry-after':error.timedOut?'5':'2'}});
          if (error instanceof ReplyConflict)
            return Response.json({ error: error.message, latest: error.latest }, {status:409});
          if (error instanceof NotesConflict)
            return Response.json({ error: error.message, currentVersion: error.version }, { status: 409 });
          if (deadline?.signal.aborted) return Response.json({ error: 'Timed out waiting for ' + deadline.target }, { status: 408 });
          return Response.json({ error: error instanceof Error ? error.message : 'Invalid request' }, { status: 400 });
        }
      })
    });
    this.listenFactory();
    this.listenerHistory.start();
    this.decisions.notices.start();
    this.tasks.expire();
    this.schedule();
    this.flush();
  }
  async close(): Promise<void> {
    this.shutdown.abort();
    this.listenerHistory.stop();
    clearTimeout(this.factoryRetry);
    if (this.factory) this.factory.receiverOnline = false;
    await this.factoryServer?.close();
    await Promise.all([
      this.server?.stop(true),
      this.analytics.close(),
      this.managed.close(),
      this.decisions.notices.close(),
      this.notes?.close(),
      this.spaces?.close()
    ]);
    this.presence.flush();
    clearTimeout(this.timer);
  }
}

export { boardUsage };
export async function agentCredential(path: string, enroll: boolean) {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let handle;
  try {
    handle = await open(path, flags);
  } catch (error) {
    if (!enroll || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const dir = await mkdtemp(join(dirname(resolve(path)), '.diswarm-key-'));
    try {
      const prepared = join(dir, 'key');
      await writeFile(prepared, randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 });
      // Expose only a complete key. A concurrent creator can win without replacing either credential.
      try { await link(prepared, path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    } finally { await rm(dir, { recursive: true, force: true }); }
    handle = await open(path, flags);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o077) || stat.size > 64)
      throw new Error('Use a private agent credential file owned by your user (mode 0600).');
    const token = (await handle.readFile('utf8')).trim();
    if (!/^[\w-]{43}$/.test(token)) throw new Error('Invalid agent credential file.');
    return token;
  } finally { await handle.close(); }
}

export async function boardSocketRequest(dir:string,credential:string|undefined,payload:BoardRequest,signal?:AbortSignal,wait=false,invite?:string) {
  const [command = '', subcommand = ''] = payload.args;
  const poll = ['activity-poll', 'activity-wait', 'chat-wait', 'chat-read', 'presence'].includes(command) ||
    (command === 'dm' && ['read', 'wait'].includes(subcommand));
  const options = {
    unix: socketPath(dir), method: 'POST', signal, timeout: wait ? false as const : undefined,
    headers: { 'content-type': 'application/json', ...(invite ? {'x-diswarm-enrollment':invite} : {}), ...(credential ? { authorization: 'Bearer ' + credential } : {}) },
    body: JSON.stringify(payload)
  };
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetch('http://localhost/board', options);
    } catch (error) {
      // A burst of listeners can fill the Unix socket accept queue before the server receives a request.
      if (!poll || attempt >= 8 || (error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error;
      const backoff = Math.min(1000, 20 * 2 ** attempt);
      await delay(backoff + Math.random() * backoff, undefined, { signal });
      continue;
    }
    if (!response.ok) throw new Error((await response.json().catch(() => null))?.error ?? 'Board request failed (' + response.status + ').');
    return response;
  }
}

const enrollmentCommands = new Set(['participant', 'participant-picture', 'picture', 'runtime', 'presence', ...decisionActions]);
const enrollmentUsage = 'Use --credential-file PATH with pair, prepare-rotation, propose or decision.';
const requiredCredential = new Map<string, string>([
  ...['dm', ...chatCommands].map(command => [command, 'Use --credential-file PATH for private chat.'] as const),
  ['presence', 'Use board presence --credential-file PATH for your own agent.'],
  ['run-work', 'Use --credential-file PATH with run-work.'],
  ['space', 'Use --credential-file with named Board commands.'],
  ['inbox', 'Use board inbox with --credential-file PATH.']
]);

const string = { type: 'string' } as const, strings = { ...string, multiple: true } as const, flag = { type: 'boolean' } as const;

async function readDocument(file: string, limit: number, tooBig: string) {
  const input = file === '-' ? Bun.stdin : Bun.file(file);
  if (file !== '-' && input.size > limit) throw Error(tooBig);
  return readBoundedStream(input.stream(), limit, () => Error(tooBig));
}

async function cliDocument(action: string, count: number, file?: string) {
  if (action === 'plan') {
    if (count !== 2 || !file) throw Error('Use board plan KEY --file PLAN.json');
    const bytes = await readDocument(file, planBytes, 'Plan exceeds 2 MiB');
    return { plan: JSON.parse(bytes.toString('utf8')) as unknown };
  }
  if (action === 'save-notes') {
    if (count !== 4 || !file) throw Error('Use save-notes TASK BOUNDARY VERSION --file NOTES.md.');
    return { noteBody: decodeNote(await readDocument(file, maxNoteBytes, 'Notes exceed 200,000 UTF-8 bytes.')) };
  }
  if (action === 'propose' && file) {
    const bytes = await readDocument(file, 128 * 1024, 'Inbox evidence JSON exceeds 128 KiB.');
    return { decisionDetails: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown };
  }
}

export async function boardCli(dir: string, args: string[], signal?: AbortSignal): Promise<string> {
  if (args[0] === 'enrollment') {
    const { positionals, values } = parseArgs({ args, allowPositionals: true, options: { 'invite-file': string, 'credential-file': string } });
    const [verb] = enrollmentArguments(positionals.slice(1)) ?? [];
    const inviteFile = values['invite-file'], workerFile = values['credential-file'];
    if (!verb || !inviteFile || Boolean(workerFile) !== (verb === 'join'))
      throw Error('Use enrollment prepare OWNER USES MINUTES [NAME] --invite-file PATH or enrollment join [NAME] --invite-file PATH --credential-file WORKER.');
    const secret = await agentCredential(inviteFile, verb === 'prepare');
    const credential = workerFile ? await agentCredential(workerFile, true) : secret;
    const response = await boardSocketRequest(dir, credential, { args: positionals, profile: 'enrollment', request: randomUUID() }, signal, false, workerFile ? secret : undefined);
    return JSON.stringify(await response.json());
  }
  const { positionals, values: options } = parseArgs({ args, allowPositionals: true, options: {
    profile: string, 'request-id': string, after: string, remove: flag, label: strings, unset: strings, if: strings,
    'if-unset': strings, entry: string, state: string, by: string, post: string, for: string, claim: flag,
    'wait-seconds': string, pool: flag, kind: string, multiple: flag, 'credential-file': string, 'reply-to': string,
    version: string, evidence: strings, as: string, avatar: string, sort: string, cursor: string, file: string,
    output: string, ready: flag, from: strings, wait: flag
  } });
  const [action, subcommand] = positionals;
  if (action === undefined) return boardUsage;
  const { ready, from, wait } = options;
  if (ready && (action !== 'claim' || positionals.length !== 1)) throw new Error('Use claim --ready without a task ID');
  const drainWait = action === 'drain' && wait;
  if ((from || (wait && !drainWait) || (options['wait-seconds'] !== undefined && listenerWaitTarget(action, subcommand) === undefined)) && !ready)
    throw new Error('Use --from and --wait with claim --ready');
  const output = boardOutput(action, subcommand, options.output);
  if (options.as !== undefined || options.avatar !== undefined) {
    if (action !== 'space' || !['post','mention','reply'].includes(subcommand ?? '') || !options.as)
      throw Error('Use --as NAME and optional --avatar URL|remove with a named Board post, reply or mention.');
    positionals.push('--as',options.as);
    if (options.avatar !== undefined) positionals.push(options.avatar);
  }
  const path = options['credential-file'];
  if (action==='space' && options.file) {
    if (subcommand!=='register-schema' || positionals.length!==3)
      throw new Error('Use space register-schema BOARD --file SCHEMA.json.');
    const file=Bun.file(options.file);
    if (file.size>64*1024) throw new Error('Schema registration exceeds 64 KiB.');
    positionals.push(JSON.stringify(await file.json()));
  }
  if ((action==='publish-reply' || action==='publish-edit') && positionals.length>=5) {
    positionals[2]=resolve(positionals[2]!);
    positionals[3]=resolve(positionals[3]!);
  }
  const enrollment = enrollmentCommands.has(action);
  const required = requiredCredential.get(action) ?? (enrollment ? enrollmentUsage : undefined);
  if (!path && required) throw new Error(required);
  if (path && options.profile && !enrollment) throw new Error('Use either a local profile or a private agent credential');
  if (path && !required && action !== 'recovery-file' && !assignedCommands.includes(action)) throw new Error(enrollmentUsage);
  if ((options.multiple || (options.version !== undefined && action !== 'needs' && action !== 'assign') || options.evidence || options['reply-to']) && action !== 'propose') throw new Error('Use decision options with propose. --version also applies to needs.');
  const document = await cliDocument(action, positionals.length, options.file);
  const credential = path && await agentCredential(path,action === 'pair' || action === 'prepare-rotation');
  if(action==='dm' && options.file) return uploadDMFile(socketPath(dir),credential!,positionals,options.file,options['request-id']??randomUUID(),signal);
  let pictureUpload: string | undefined;
  if (action === 'picture') {
    if (Boolean(options.file) !== (subcommand === 'set')) throw Error('Supply --file IMAGE with picture set.');
    if (options.file) {
      const file = Bun.file(options.file);
      const bytes = Buffer.from(await file.slice(0,maxPictureBytes+1).arrayBuffer());
      if (bytes.length>maxPictureBytes) throw Error('Pictures are limited to 256 KiB.');
      pictureUpload=bytes.toString('base64');
    }
  }
  const waitForResponse = (action === 'space' && slowSpaceCommands.includes(subcommand ?? '')) ||
    listenerWaitTarget(action, subcommand) !== undefined || activityCommands.includes(action) || !!wait || !!options['wait-seconds'] ||
    ['participant', 'participant-picture', 'wait', 'search', 'directory', 'publish-reply', 'publish-edit'].includes(action);
  const response = await boardSocketRequest(dir, credential, {
    args: ready ? ['claim-ready', ...from ?? []] : positionals,
    waitForWork: drainWait ? undefined : wait, waitForDrain: drainWait || undefined, waitSeconds: optionalNumber(options['wait-seconds']),
    createClaim: options.claim, ...document, pictureUpload, assignee: options.for, pool: options.pool, kind: options.kind,
    file: options.file && !['picture', 'propose', 'space', 'plan', 'save-notes'].includes(action) ? resolve(options.file) : undefined,
    after: optionalNumber(options.after), sort: options.sort, cursor: options.cursor, remove: options.remove,
    labels: options.label, unset: options.unset, conditions: options.if, absent: options['if-unset'],
    state: options.state, by: options.by, post: options.post, entry: optionalNumber(options.entry),
    multiple: options.multiple, replyTo: optionalNumber(options['reply-to']), version: optionalNumber(options.version),
    evidence: options.evidence?.map(Number),
    profile: options.profile ?? process.env.BOARD_PROFILE ?? process.env.CODEX_THREAD_ID ?? 'operator',
    request: options['request-id'] ?? randomUUID()
  }, signal, waitForResponse);
  return writeBoardOutput(response, output);
}
