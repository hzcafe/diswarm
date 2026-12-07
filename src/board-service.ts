import { BoardPictures, maxPictureBytes } from './board-pictures.js';
import { BoardProfiles } from './board-profiles.js';
import { BoardEnrollmentInvites } from './board-enrollment-invites.js';
import { BoardMemberAccess } from './board-member-access.js';
import { BoardAgentAccess } from './board-agent-access.js';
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
import { boundedBody,dmUpload,uploadDMFile } from './board-dm-upload.js';
import { BoardDirectMessages } from './board-direct-messages.js';
import { BoardChats,chatCommands } from './board-chats.js';
import { ActivityControls,activityCommands } from './board-activity-controls.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { link, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { verifyHistoryFile } from './msgboard-bundle.js';
import { constants } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { TaskBoard, type BoardCommand, type BoardEntry, type ReviewCandidate, type Task, type TaskScope } from './board.js';
import { defaultArtifacts, swarmLaunchVersion, type Config, type SwarmConfig } from './config.js';
import { BoardEvidenceFull, readSharedFile } from './artifacts.js';
import type { Artifact, BoardAuditSource, UploadFile } from './types.js';
import { card } from './render.js';
import type { Store } from './store.js';
import type { InboxNoticeSender } from './board-notices.js';
import { labelEdits, planLabels, taskFilter, type LabelCommand, type TaskFilter } from './board-labels.js';
import { BoardBrowser } from './board-browser.js';
import { searchQuery } from './board-search.js';
import { BoardAssignedWork, assignedCommands } from './board-assigned-work.js';
import { boardProtocol } from './board-protocol.js';
import { BoardSpaces } from './board-spaces.js';
import { BoardNotes, decodeNote, maxNoteBytes, NotesConflict } from './board-notes.js';
import { BoardPlans, planBytes } from './board-plans.js';
import { BoardDecisions, type DecisionAccess } from './board-decisions.js';
import { InactiveBoardPost } from './chat.js';

import { exportPublications, publicationReceipt, publicationTable, publishNativeReply } from './board-publication.js';
import { ManagedTaskWriter, claimCredential, managedWorkerActions, type LeaseControl, type OwnerControl } from './board-managed-writer.js';
import { sourceFenced, writerHandoff } from './board-writer-park.js';
import { readRecoveredFile, refreshRecoveredCopy } from './board-recovered-files.js';

export const socketPath = (dir: string) => join(dir, 'board', 'agents.sock');
export { BoardEvidenceFull };
export function boardCard(forum: string, task: Task, swarm?: SwarmConfig, shareFiles = true, managed = false, draining = true, issue?: IssueAction) {
  const launch = swarm && task.recordAfter && task.state === 'ready' && !task.assignee ? swarmLaunchVersion(swarm) : undefined;
  const launches = issue ? [] : task.review ? (shareFiles && task.review.revision === swarm?.revision ? ['review'] : [])
    : (shareFiles ? ['launch', 'pair'] : ['launch']);
  const actions = {
    waiting: ['hold', 'cancel'], ready: [...(launch ? launches : []), 'claim', 'hold', 'cancel'],
    claimed: ['renew', 'release', 'complete', 'fail', 'cancel'],
    blocked: ['unblock', 'cancel'], failed: ['reopen', 'cancel'], canceled: [], completed: []
  }[task.state];
  const buttons = actions.filter(action => !managed || action === 'cancel' || action === 'reopen' || action==='unblock' || (!draining && launches.includes(action)) || (managedWorkerActions.includes(action) && (action!=='claim'||!draining))).map(action => ({
    id: `dx:board:${action}:${task.id}:${task.epoch}${launches.includes(action) ? ':' + launch : action === 'hold' ? ':' + task.state + ':' + (task.holdRevision ?? 0) :
      action === 'unblock' && task.holdRevision ? ':' + task.holdRevision : action === 'cancel' || action === 'reopen' ? ':' + task.state : ''}`,
    label: action === 'launch' ? 'Launch worker' : action === 'pair' ? 'Launch with review' : action === 'review' ? 'Resume review' : action[0]!.toUpperCase() + action.slice(1), danger: action === 'cancel' || action === 'fail'
  }));
  if (issue === 'pull' && shareFiles) {
    buttons.push({ id: ['dx', 'factory', 'openissue', task.id, task.epoch, issue].join(':'), label: 'Reviewed pull request', danger: false });
  } else if (issue && issue !== 'inactive' && launch && (!managed || !draining) && (issue === 'triage' || shareFiles)) {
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
  readonly pictures: BoardPictures;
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
    this.assigned = new BoardAssignedWork(store, this);
    this.decisions = new BoardDecisions(store, this, this.postAccess, this.flush, sendNotice);
    this.enrollmentInvites = new BoardEnrollmentInvites(store,this,config?.allowedUserIds??[],config?.boardOperatorUserIds??[]);
    this.agentAccess = new BoardAgentAccess(store,this,config?.boardOperatorUserIds ?? [],config?.allowedUserIds ?? []);
    this.profiles = new BoardProfiles(store,this);
    this.pictures = new BoardPictures(store,this,config?.boardOperatorUserIds ?? []);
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
  sourceFenced() {
    return sourceFenced(this.writerHandoff());
  }
  transferred() {
    const state = this.writerHandoff()?.state;
    return state === 'native' || state === 'sealed';
  }
  issueAction(task: Task): IssueAction | undefined {
    if (this.factory) return this.factory.issueAction(task);
    // Removing host credentials withdraws issue work. An old task must never start on the default repository.
    if (task.channel && task.channel === task.recordAfter &&
        this.store.db.query("SELECT 1 FROM pragma_table_info('board_factory_changes') WHERE name='triageScope'").get() &&
        issuePost(this.store.db, task)) return 'inactive';
  }
  taskCard(task: Task, managed = false, draining = true) {
    return boardCard(this.tasks.forum, task, this.config?.swarm, this.config?.artifacts?.enabled, managed, draining, this.issueAction(task));
  }
  inThread(channel: string) {
    const park = this.writerHandoff();
    return park && (park.state === 'native' || park.state === 'sealed')
      ? this.managed.linked(park.ticket, channel)
      : this.tasks.inThread(channel);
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
    if (entry?.seq !== seq || !['message.replied','message.edited'].includes(entry.type)) return;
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
    if (latest?.seq !== current || !['message.replied','message.edited'].includes(latest.type)) return;
    const message = entry.source?.message ?? this.store.messageId('board-entry:' + this.tasks.forum + ':' + original);
    const files=includeFiles ? (entry.files??[]).filter((f:Artifact)=>
      (latest.files??[]).some((current:Artifact)=>current.hash===f.hash && current.name===f.name && current.discordId===f.discordId)
    ).map(({name,size,hash}:Artifact)=>({name,size,hash})) : undefined;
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
      const current = this.inThread(entry.source.channel);
      if (
        current?.id !== task.id ||
        current.recordAfter !== task.recordAfter ||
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
    const park = this.writerHandoff();
    if (park?.state === 'sealed') throw new Error('The native task writer is sealed for recovery.');
    if (park?.state !== 'native') {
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
    const handoff = this.writerHandoff();
    if (handoff?.state === 'sealed') throw new Error('The native task writer is sealed for recovery.');
    return handoff?.state === 'native' ? this.managed.read(handoff, id) : this.tasks.get(id);
  }
  async history(after: number, id?: string, currentDiscussion = false, before?: number) {
    const park = this.writerHandoff();
    if (park?.state === 'sealed') throw new Error('The native task writer is sealed for recovery.');
    return park?.state === 'native'
      ? this.managed.history(park, after, id, currentDiscussion, before)
      : this.tasks.events(after, id, currentDiscussion, undefined, before);
  }
  async readReplyTip(id: string) {
    const park = this.writerHandoff();
    if (park?.state === 'sealed') throw new Error('The native task writer is sealed for recovery.');
    return park?.state === 'native'
      ? this.managed.replyTip(park, id)
      : replyTip(this.store.db, this.tasks.forum, this.tasks.get(id));
  }
  async postHistory(member: string, channel: string, id?: string, boundary?: string, before = Number.MAX_SAFE_INTEGER) {
    const original = this.inThread(channel);
    if (!original?.recordAfter || (id && original.id !== id) || (boundary && original.recordAfter !== boundary))
      throw new Error('Open history in its current task post.');
    const check = async () => {
      if (!(await this.postAccess(member, channel, 'read'))) throw new Error('This task post is unavailable.');
      const current = this.inThread(channel);
      if (current?.id !== original.id || current.recordAfter !== original.recordAfter)
        throw new Error('The task post changed. Open its history again.');
    };
    await check();
    const rows = await this.history(0, original.id, true, before);
    await check();
    return { id: original.id, boundary: original.recordAfter, entries: rows.slice(0, 8), older: rows.length > 8 };
  }
  async ownerControl(actor: string, request: string, command: OwnerControl, authorize?: () => Promise<void>) {
    const handoff = this.writerHandoff();
    if (handoff?.state === 'sealed') throw new Error('The native task writer is sealed for recovery.');
    if (handoff?.state !== 'native') {
      await authorize?.();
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
    if (!row.actor.startsWith('swarm:')) return true;
    const task = this.scopedTask(id),
      member = workerLauncher(this.store.db, this.tasks.forum, park.ticket, row.actor, task);
    return Boolean(
      member &&
        task.channel &&
        this.config?.swarm?.launcherUserIds.includes(member) &&
        (await this.postAccess(member, task.channel, 'write'))
    );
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
    return this.managed.post(
      park,
      actor,
      request,
      id,
      text,
      input,
      this.config?.artifacts ?? defaultArtifacts,
      files,
      async () => {
        const task = this.scopedTask(id),
          member = workerLauncher(this.store.db, this.tasks.forum, park.ticket, actor, task);
        if (
          !member ||
          !task.channel ||
          !this.config?.swarm?.launcherUserIds.includes(member) ||
          !(await this.postAccess(member, task.channel, 'write'))
        )
          throw new Error('The launcher or original task post is unavailable.');
        await authorize?.();
        return undefined;
      }
    );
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
    source?:
      | { audit: BoardAuditSource }
      | { owner: string; id: number }
      | { owner: string; recordAfter: string }
      | { actor: string; scope: TaskScope }
      | { publication: { origin: string; native: string; recordAfter: string; adoption: number } }
  ) {
    this.shutdown.signal.throwIfAborted();
    const limits = this.config?.artifacts ?? defaultArtifacts;
    this.memberAccess.assertActor(actor);
    const receipt = this.tasks.post(actor, request, input, id, entry, (seq, task) => {
      const key = `board-entry:${this.tasks.forum}:${seq}`;
      const retainUntil = Date.now() + limits.retentionDays * 86_400_000;
      for (const file of files) {
        if (
          !this.store.saveArtifact(
            `${key}:${file.hash}`,
            key,
            JSON.stringify({ name: file.name }),
            file.hash,
            file.data,
            limits.cacheBytes,
            retainUntil
          )
        )
          throw new BoardEvidenceFull('Board evidence storage is full');
      }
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
        const marker = source || member ? randomBytes(12).toString('hex') : undefined;
        const audit = source && 'audit' in source ? { ...source.audit,marker:marker! } : undefined;
        const decision = source && 'id' in source ? { ...source, marker } : undefined;
        const plan = source && 'recordAfter' in source ? { ...source, marker } : undefined;
        const assigned = source && 'scope' in source ? { ...source, recordAfter: task.recordAfter, marker } : undefined;
        const publication = source && 'publication' in source ? { ...source.publication, marker } : undefined;
        this.store.enqueue(key, task.channel, {
          ...card(
            entry.text || 'Attached evidence',
            {
              title: 'Task reply',
              subtitle: actor,
              footer:
                marker &&
                (publication || member || audit ? 'Board reply ' : plan ? 'Plan ' : assigned ? 'Worker entry ' : 'Decision ') +
                  seq +
                  ' · ' +
                  marker
            },
            'reply.txt'
          ),
          artifacts: entry.files,
          boardTask: {
            forum: this.tasks.forum,
            id,
            state: task.state,
            entry: seq,
            scopedNonce: true,
            ...(member && marker ? { contributor: { member, recordAfter:task.recordAfter, marker } } : {}),
            audit,
            decision,
            plan,
            assigned,
            publication,
            replyTo: entry.replyTo
          }
        });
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
    const transfer = this.writerHandoff();
    if (transfer?.state === 'sealed') throw new Error('The native task writer is sealed for recovery.');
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
    if (transfer?.state === 'native')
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
    const park = this.writerHandoff();
    if (park?.state === 'sealed') throw new Error('The native task writer is sealed for recovery.');
    return park?.state === 'native'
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
  ): BoardCommand {
    const token = this.credential(actor, id);
    if (action === 'claim') return { action, id, token, expectedEpoch: epoch };
    if (epoch === undefined || !Number.isSafeInteger(epoch) || epoch < (action === 'unblock' ? 0 : 1))
      throw new Error('Supply the epoch returned by claim');
    if (action === 'unblock') return { action, id, epoch };
    if (action !== 'renew' && action !== 'release' && action !== 'complete' && action !== 'fail' && action !== 'ask')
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
    const park = this.writerHandoff();
    if (park?.state === 'sealed') throw new Error('The native task writer is sealed for recovery.');
    if (park?.state !== 'native') return this.work(actor, request, action, id, epoch, result, review);
    const command = this.workCommand(actor, action, id, epoch, result, review);
    if (command.action === 'unblock') return this.ownerControl(actor, request, command, authorize);
    if (!managedWorkerActions.includes(action))
      throw new Error('This worker control is unavailable on the native writer.');
    try {
      return await this.managed.control(park, actor, request, command as LeaseControl, authorize);
    } finally {
      this.schedule();
    }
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
    const current = this.inThread(channel);
    if (current?.id !== task.id || current.recordAfter !== task.recordAfter) return;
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
        const native = handoff?.state === 'native' || handoff?.state === 'sealed';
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
        const workers = this.store.db
          .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='board_workers'")
          .get()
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
  takeReady(actor: string, request: string, owners: string[], id: string, filter: TaskFilter) {
    return this.tasks.claimReady(actor, request, owners, (task) => this.credential(actor, task), id, filter);
  }
  spaceChanged(id: string) {
    this.spaces?.wakeWatchers(id);
    this.changed.dispatchEvent(new Event('space:' + id));
  }
  async watch<T>(keys: string[], signal: AbortSignal, check: () => Promise<T | undefined>): Promise<T> {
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
  async nativeReady(
    actor: string,
    request: string,
    owners: string[],
    wait: boolean,
    signal: AbortSignal,
    filter: TaskFilter,
    access?: (id: string) => Promise<boolean>,
    verifyCaller?: () => void
  ) {
    const park = this.writerHandoff();
    if (park?.state !== 'native') throw new Error('The native task writer is unavailable.');
    const poll = async () => {
      verifyCaller?.();
      try {
        return await this.managed.ready(park, actor, request, owners, filter, signal, access);
      } finally {
        this.schedule();
      }
    };
    const result = wait
      ? await this.watch(['native-ready', 'admission', 'credential:' + actor], signal, poll)
      : await poll();
    if (!result)
      throw new Error(access ? 'No ready task assigned to this agent' : 'No ready task from the selected owners');
    return result;
  }
  private async claimReady(
    actor: string,
    request: string,
    from: string[],
    wait: boolean,
    signal: AbortSignal,
    filter: TaskFilter
  ) {
    if (from.some((owner) => !/^(discord:\d+|local:\d+\+[a-zA-Z0-9._-]{1,80})$/.test(owner)))
      throw new Error('Use the exact task owner ID with --from');
    const owners = [...new Set([actor, ...from])].sort();
    if (this.transferred()) return this.nativeReady(actor, request, owners, wait, signal, filter);
    const aborted = AbortSignal.any([signal, this.shutdown.signal]);
    for (;;) {
      aborted.throwIfAborted();
      let task: Task | undefined;
      try {
        task = this.tasks.claimReady(actor, request, owners, (id) => this.credential(actor, id), undefined, filter);
      } finally {
        this.updated();
      }
      if (task) return task;
      if (!wait) throw new Error('No ready task from the selected owners');
      const wake = new AbortController();
      const listening = AbortSignal.any([aborted, wake.signal]);
      this.readyWaiters++;
      try {
        await this.health.during('waits',()=>Promise.race(
          [...owners.map((owner) => `ready:${owner}`), 'admission'].map((key) =>
            once(this.changed, key, { signal: listening })
          )
        ));
      } finally {
        wake.abort();
        this.readyWaiters--;
      }
    }
  }
  private async wait(after: number, signal: AbortSignal, id?: string) {
    return this.watch([id ? 'commit:' + id : 'commit', 'writer-sealed'], signal, async () => {
      const page = await this.history(after, id);
      return page.length ? page : undefined;
    });
  }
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
      // Bun 1.4.4 honors idleTimeout on Unix sockets but declares it only for TCP.
      // Long polls own their deadlines. Per-request timeout(0) alone still drops an idle Unix connection.
      ...({ unix, idleTimeout: 0 } as { unix: string }),
      maxRequestBodySize: Math.max(4 * 1024 * 1024,this.directMessages?.fileLimit??0),
      fetch: (req, server) => this.health.handle(async () => {
        if(new URL(req.url).pathname==='/dm/attachment' && this.directMessages)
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
        if (new URL(req.url).pathname.startsWith('/sdk/')) {
          if (!this.spaces) return new Response(null, { status: 404 });
          server.timeout(req, 0);
          return boardProtocol(this, this.spaces, req);
        }
        if (req.method !== 'POST' || new URL(req.url).pathname !== '/board') return new Response(null, { status: 404 });
        const bearer = req.headers.get('authorization')?.match(/^Bearer ([\w-]{43})$/)?.[1];
        const observed = bearer && this.decisions.knownEnrollment(bearer);
        if (observed) this.presence.seen(observed.agent);
        let timeout: AbortSignal | undefined,
          waitingFor = 'a ready task';
        try {
          const payload = await req.text();
          if (Buffer.byteLength(payload) > planBytes + 32 * 1024) return new Response(null, { status: 413 });
          const {
            args,
            profile,
            request,
            file,
            waitForWork,
            waitForDrain,
            version,
            evidence,
            decisionDetails,
            pictureUpload,
            replyTo,
            after,
            multiple,
            plan,
            noteBody,
            assignee,
            pool,
            kind,
            createClaim,
            waitSeconds,
            remove,
            labels,
            unset,
            conditions,
            absent,
            entry,
            state,
            by,
            post,
            sort,
            cursor
          } = JSON.parse(payload);
          const pictureSet = args?.[0] === 'picture' && args[1] === 'set';
          const schemaUpload = args?.[0] === 'space' && args[1] === 'register-schema';
          if (
            Buffer.byteLength(payload) > (pictureSet ? 352 : schemaUpload ? 96 : args?.[0] === 'propose' ? 160 : 32) * 1024 &&
            !['plan', 'save-notes'].includes(args?.[0])
          )
            throw new Error('Board request exceeds 32 KiB');
          if (
            !Array.isArray(args) ||
            !args.every((a) => typeof a === 'string') ||
            typeof profile !== 'string' ||
            !/^[a-zA-Z0-9._-]{1,80}$/.test(profile) ||
            typeof request !== 'string'
          )
            throw new Error('Invalid board request');
          const actor = `local:${process.getuid!()}+${profile}`;
          const [action, id, epoch, ...extra] = args as string[];
          if (bearer && !observed && !['pair','space','dm'].includes(action ?? '') && this.decisions.readerEnrollment(bearer))
            throw Error('This command is unavailable to a read-only observer.');
          if (
            (sort !== undefined && action !== 'search') ||
            (cursor !== undefined &&
              action !== 'search' &&
              action !== 'directory' &&
              action !== 'space' &&
              !activityCommands.includes(action ?? ''))
          )
            throw new Error('Use --sort with search and --cursor with search, directory, Activity or named Boards.');
          if (waitForDrain !== undefined && (waitForDrain !== true || action !== 'drain'))
            throw new Error('Use drain --wait to wait for current workers.');
          if (waitForWork !== undefined && (typeof waitForWork !== 'boolean' || action !== 'claim-ready'))
            throw new Error('Use --wait with claim --ready');
          if (
            waitSeconds !== undefined &&
            ((!['claim-ready', 'activity-wait', 'chat-wait'].includes(action ?? '') && !(action==='dm' && id==='wait')) ||
              !Number.isSafeInteger(waitSeconds) ||
              waitSeconds < 1 ||
              waitSeconds > 2147483)
          )
            throw new Error(
              'Use a positive --wait-seconds with claim --ready, activity-wait, chat-wait or dm wait (up to 2147483 seconds)'
            );
          const waiting = waitForWork === true || waitSeconds !== undefined;
          timeout = waitSeconds === undefined ? undefined : AbortSignal.timeout(waitSeconds * 1000);
          const signal = timeout ? AbortSignal.any([req.signal, timeout]) : req.signal;
          if (createClaim !== undefined && (action !== 'create' || createClaim !== true))
            throw new Error('Use --claim with create');
          if (after !== undefined && (action !== 'post' || !Number.isSafeInteger(after) || after < 1))
            throw new Error('Use a positive --after entry with board post.');
          if (file !== undefined && (action !== 'post' || typeof file !== 'string' || !file.startsWith('/')))
            throw new Error('Supply --file with board post');
          if (kind !== undefined && (action !== 'hold' || typeof kind !== 'string'))
            throw new Error('Use --kind with hold');
          if (
            assignee !== undefined &&
            (!['create', 'list'].includes(action!) || typeof assignee !== 'string' || !assignee)
          )
            throw new Error('Use --for with create or list');
          if (pool !== undefined && (action !== 'assign' || pool !== true)) throw new Error('Use --pool with assign');
          if (labels !== undefined && !['create', 'list', 'claim-ready'].includes(action!))
            throw new Error('Use --label with create, list or claim --ready');
          if ([state, by, post].some((v) => v !== undefined) && action !== 'list')
            throw new Error('Use --state, --by and --post with list');
          if ([unset, conditions, absent].some((v) => v !== undefined) && action !== 'label')
            throw new Error('Use label conditions with board label');
          if (remove !== undefined && (action !== 'react' || typeof remove !== 'boolean'))
            throw new Error('Use --remove with react');
          if (
            entry !== undefined &&
            (!['react', 'reactions', 'labels', 'label'].includes(action!) || !Number.isSafeInteger(entry) || entry < 1)
          )
            throw new Error('Supply a positive --entry sequence with react, reactions, label or labels');
          // Keep the diagnostics available when a normal Board table is unreadable.
          if (action === 'health' || action === 'ready') {
            if(req.headers.has('authorization'))throw Error('This command is unavailable to an assigned agent');
            if(action==='ready' && args.length!==1)throw Error('Use board ready.');
            if(args.length>2)throw Error('Use board health [OPERATOR_DISCORD_ID].');
            const health=await this.serviceHealth(id);
            if(action==='health')return Response.json(health);
            return health.ready ? Response.json({ready:true}) : Response.json({error:'The Board registry is unavailable.'},{status:503,headers:{'retry-after':'2'}});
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
          if (
            this.transferred() &&
            ![
              'create',
              'assign',
              'post',
              'reply-tip',
              'file',
              'operations',
              'listeners',
              'analytics',
              'show',
              'history',
              'wait',
              'cancel',
              'reopen',
              'unblock',
              'seal-native',
              'space',
              'dm',
              'drain',
              'resume',
              'list',
              'claim-ready',
              'run-work',
              'presence',
              'picture',
              'participant-picture',
              'participant',
              'runtime',
              'pair',
              'prepare-rotation',
              'watch-lease',
              ...managedWorkerActions,
              ...chatCommands
            ].includes(action ?? '')
          )
            throw new Error('The managed task writer does not support this task command yet.');
          if(action==='inbox') {
            if(!bearer || !observed)throw Error('Use an enrolled credential with board inbox.');
            const result=await this.decisions.workerInbox(bearer,args.slice(1),request);
            return result instanceof Response ? result : Response.json(result);
          }
          if (action === 'presence') {
            if (!observed || !bearer || args.length !== 1) throw new Error('Use board presence with your enrolled credential.');
            return Response.json(await this.presence.detail(observed.owner, observed.agent, bearer));
          }
          if (action==='dm') {
            if (!bearer || !this.directMessages || !(observed || this.decisions.readerEnrollment(bearer))) throw Error('Board direct messages are unavailable.');
            if(args[1]==='file' && args.length===4) {
              const file=await this.directMessages.download({credential:bearer},args[2]!,Number(args[3]));
              return new Response(new Uint8Array(file.bytes),{headers:{'x-diswarm-sha256':file.hash,'x-diswarm-size':String(file.bytes.length),'cache-control':'private, no-store'}});
            }
            if(args[1]==='wait'){waitingFor='a Board DM';server.timeout(req,0);}
            return Response.json(await this.directMessages.command(bearer,args.slice(1),request,signal));
          }
          if (chatCommands.includes(action ?? '')) {
            const token = req.headers.get('authorization')?.match(/^Bearer ([\w-]{43})$/)?.[1];
            if (!token) throw new Error('Use an enrolled agent credential for private chat.');
            if (action === 'chat-wait') {
              waitingFor = 'agent chat';
              server.timeout(req, 0);
            }
            return Response.json(await this.chats.command(token, args, request, signal));
          }
          if (activityCommands.includes(action ?? '')) {
            waitingFor = 'Activity';
            if (
              cursor !== undefined &&
              (typeof cursor !== 'string' ||
                !(
                  action === 'activity-wait' || action === 'activity-poll'
                    ? /^a1\.[a-z]{3,9}\.\d{1,16}\.[A-Za-z0-9_-]{43}$/
                    : /^[a-f0-9-]{36}$/
                ).test(cursor))
            )
              throw new Error('Supply the Activity cursor from the previous response.');
            const header = req.headers.get('authorization'),
              credential = header?.match(/^Bearer ([\w-]{43})$/)?.[1];
            if (header !== null && !credential) throw new Error('Invalid agent credential');
            const reader = credential ? { credential } : { localActor: actor };
            server.timeout(req, 0);
            return Response.json(
              await this.activity.command({ ...reader, context: id ?? '', signal }, args, request, cursor)
            );
          }
          if(action==='participant' || action==='participant-picture') {
            if(!bearer || !id || !epoch || args.length!==3)throw Error('Use board participant TASK ACTOR|me --credential-file PATH.');
            server.timeout(req,0);
            const result = await this.analytics.assignedProfile(bearer,id,epoch,req.signal);
            return action==='participant-picture' ? this.pictures.response(result) : Response.json(result);
          }
          if (action === 'search' || action === 'directory') {
            server.timeout(req, 0);
            if (
              !id ||
              args.length !== 3 ||
              (cursor !== undefined && (typeof cursor !== 'string' || !/^[a-f0-9-]{36}$/.test(cursor)))
            )
              throw new Error('Use board search TASK_ID|all "query" [--sort ORDER] [--cursor TOKEN].');
            const query = searchQuery(epoch, sort),
              credential = req.headers.get('authorization');
            if (credential !== null) {
              const token = credential.match(/^Bearer ([\w-]{43})$/)?.[1];
              if (!token || id === 'all') throw new Error('An enrolled worker searches one assigned task.');
              return Response.json(
                action === 'directory'
                  ? await this.assigned.directory(token, id, query.text, cursor, req.signal)
                  : await this.assigned.search(token, id, query, cursor, req.signal)
              );
            }
            if (action === 'directory')
              return Response.json(await this.browser.directory(actor, id, query.text, cursor, { signal: req.signal }));
            await this.browser.prepareSearch(req.signal);
            return Response.json(this.browser.searchLocal(actor, id, query, cursor));
          }
          if (action === 'recovery-file' && args.length === 3 && id && epoch) {
            const auth = req.headers.get('authorization'),
              token = auth?.match(/^Bearer ([\w-]{43})$/)?.[1];
            if (auth !== null && !token) throw new Error('Recovered file unavailable.');
            const file = await this.recoveredFile(id, epoch, token ? { credential: token } : { profile });
            return new Response(new Uint8Array(file.bytes), {
              headers: { 'content-type': 'application/octet-stream' }
            });
          }
          if (action === 'notes' || action === 'note-history' || action === 'save-notes') {
            if (!this.notes) throw new Error('Task notes are unavailable.');
            return Response.json(
              await this.notes.command(actor, req.headers.get('authorization'), args, request, noteBody)
            );
          }
          if(action==='run-work'){
            const token=req.headers.get('authorization')?.match(/^Bearer ([\w-]{43})$/)?.[1];
            if(!token || !this.runWork)throw new Error('Run work requires an enrolled credential and a running swarm.');
            return Response.json(await this.runWork(token,args.slice(1)));
          }
          if (req.headers.has('authorization') && assignedCommands.includes(action ?? '')) {
            const token = req.headers.get('authorization')?.match(/^Bearer ([\w-]{43})$/)?.[1];
            if (!token) throw new Error('Invalid agent credential');
            if (waiting || action === 'wait' || action === 'watch-lease') server.timeout(req, 0);
            return await this.assigned.handle(token, args, request, waiting, signal, filter, edit, file, remove, after);
          }
          if (action === 'space') {
            const token = req.headers.get('authorization')?.match(/^Bearer ([\w-]{43})$/)?.[1];
            if (!this.spaces || !token)
              throw new Error('Named Boards require an enabled forum and an enrolled agent credential.');
            if (['preview-export','export-history','profile','picture'].includes(args[1]??'')) server.timeout(req, 0);
            if((args[1]==='profile' || args[1]==='picture') && args.length===4) {
              const result = await this.spaces.profile({credential:token},args[2]!,args[3]!,undefined,undefined,req.signal);
              return args[1]==='picture' ? this.pictures.response(result) : Response.json(result);
            }
            if (args[1] === 'export-history') {
              if (args.length !== 5) throw Error('Use space export-history BOARD CHANNEL CONFIRMATION --output PATH.');
              return await this.spaces.exportResponse({ credential:token }, args[2]!, args[3]!, args[4]!);
            }
            if (args[1] === 'file') {
              if (args.length !== 6) throw Error('Use space file BOARD CHANNEL MESSAGE FILE --output PATH.');
              return await this.spaces.fileResponse({ credential:token }, args[2]!, args[3]!, args[4]!, args[5]!);
            }
            return Response.json(await this.spaces.command({ credential: token }, args.slice(1), request, cursor));
          }
          if (action === 'picture') {
            if (!bearer) throw Error('Use your enrolled worker credential.');
            const target = 'agent:' + this.decisions.agentIdentity(bearer), who = { credential:bearer };
            if (id==='set' && args.length===2 && typeof pictureUpload==='string' && pictureUpload.length<=4*Math.ceil(maxPictureBytes/3)) {
              const bytes = Buffer.from(pictureUpload,'base64');
              if (bytes.toString('base64')!==pictureUpload) throw Error('Invalid picture encoding.');
              return Response.json(await this.pictures.change(who,target,{bytes},request));
            }
            if (id==='pattern' && args.length===3 && /^[0-9]{1,10}$/.test(epoch!))
              return Response.json(await this.pictures.change(who,target,{seed:Number(epoch)},request));
            if (id==='remove' && args.length===2) return Response.json(await this.pictures.change(who,target,{remove:true},request));
            throw Error('Use picture set --file IMAGE, picture remove, or picture pattern SEED.');
          }
          if (action === 'runtime') {
            if (!bearer || id!=='set' || typeof epoch!=='string' || args.length!==3) throw Error('Use board runtime set JSON|null --credential-file PATH.');
            return Response.json(await this.profiles.change({credential:bearer}, 'agent:'+this.decisions.agentIdentity(bearer),epoch,request));
          }
          if (action === 'enrollment') {
            if (!bearer) throw Error('Supply a private credential file.');
            if (id === 'prepare' && (args.length === 5 || args.length === 6)) return Response.json(await this.enrollmentInvites.prepare(bearer,args[2]!,args[3]!,args[4]!,args[5]));
            const invite=req.headers.get('x-diswarm-enrollment');
            if (id === 'join' && invite && (args.length === 2 || args.length === 3)) return Response.json(await this.enrollmentInvites.join(invite,bearer,args[2]));
            throw Error('Use board enrollment prepare or board enrollment join.');
          }
          if (action === 'pair' || action === 'prepare-rotation' || action === 'propose' || action === 'decision') {
            const token = req.headers.get('authorization')?.match(/^Bearer ([\w-]{43})$/)?.[1];
            if (!token) throw new Error('Use --credential-file with agent commands.');
            if (action === 'prepare-rotation' && id && args.length === 2)
              return Response.json(this.decisions.prepareRotation(token, id));
            if (action === 'pair' && id && epoch && args.length === 3)
              return Response.json(this.decisions.pair(token, id, epoch, this.config?.boardRequireEnrollmentInvite));
            if (action === 'decision' && id && epoch && args.length === 3)
              return Response.json(await this.decisions.proposal(token, id, epoch));
            if (action !== 'propose' || !id || !epoch || !extra.length) throw new Error(boardUsage);
            if (version !== undefined && (!Number.isSafeInteger(version) || version < 1))
              throw new Error('Supply a positive --version.');
            if (evidence !== undefined && (!Array.isArray(evidence) || !evidence.every(Number.isSafeInteger)))
              throw new Error('Use a recorded sequence with --evidence.');
            if (multiple !== undefined && typeof multiple !== 'boolean')
              throw new Error('Use --multiple with propose.');
            if (replyTo !== undefined && (!Number.isSafeInteger(replyTo) || replyTo < 1))
              throw new Error('Use a recorded sequence with --reply-to.');
            return Response.json(
              await this.decisions.proposal(token, id, epoch, {
                multiple,
                replyTo,
                title: extra[0]!,
                choices: extra.slice(1),
                sources: evidence ?? [],
                details: decisionDetails,
                version
              })
            );
          }
          if (req.headers.has('authorization')) throw new Error('This command is unavailable to an assigned agent');
          if (action === 'watch-lease' && id && epoch && args.length === 3) {
            server.timeout(req, 0);
            return Response.json(await this.watchLease(actor, id, Number(epoch), signal));
          }
          if (action === 'seal-native' && id && args.length === 2) {
            const sealed = await this.managed.seal(id);
            this.changed.dispatchEvent(new Event('writer-sealed'));
            return Response.json(sealed);
          }
          if (
            (action === 'publish-reply' || action === 'publish-edit') &&
            id &&
            epoch &&
            extra.length === (action === 'publish-edit' ? 3 : 2)
          ) {
            if (action === 'publish-edit' && !/^[1-9]\d{0,14}$/.test(extra[2]!))
              throw new Error('Select the current native revision.');
            server.timeout(req, 0);
            return Response.json(
              await publishNativeReply(
                this.store,
                this,
                this.config?.artifacts ?? defaultArtifacts,
                this.secret,
                actor,
                id,
                epoch,
                extra[0]!,
                extra[1]!,
                extra[2] === undefined ? undefined : Number(extra[2])
              )
            );
          }
          if (action === 'publication-receipts' && id && args.length === 2)
            return Response.json(exportPublications(this.store, this.tasks.forum, id));
          if (action === 'publication-status' && id && epoch && !extra.length) {
            const result = publicationReceipt(this.store, this.tasks.forum, id, epoch);
            if (!result) throw new Error('No matching native publication.');
            return Response.json(result);
          }
          if (
            ['recovery-map', 'recovery-receipt', 'recovery-message'].includes(action ?? '') &&
            id &&
            epoch &&
            args.length === 3
          )
            return Response.json(
              this.tasks.recoveredRecord(
                action === 'recovery-map' ? 'task' : action === 'recovery-message' ? 'message' : 'receipt',
                id,
                epoch
              )
            );
          if (action === 'analytics') return Response.json(await this.analytics.command(args, signal));
          if (action === 'listeners') return Response.json(await this.listenerHistory.command(args));
          if (action === 'operations' && args.length === 1) return Response.json(this.operations());
          if ((action === 'drain' || action === 'resume') && args.length <= 2) {
            const expected = id === undefined ? undefined : Number(id);
            if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0))
              throw new Error('Supply the displayed admission revision.');
            const receipt = await this.changeAdmission(actor, request, action === 'drain', expected);
            if (waitForDrain) {
              server.timeout(req, 0);
              return Response.json(await this.waitForDrain(receipt.revision, signal));
            }
            return Response.json({ receipt, status: this.operations() });
          }
          if (action === 'plan' && id && args.length === 2 && plan !== undefined)
            return Response.json(await this.plans.apply(actor, id, plan));
          if (action === 'plan-status' && id && args.length === 2) return Response.json(this.plans.receipt(actor, id));
          if (action === 'needs' && id) {
            if (version !== undefined && (!Number.isSafeInteger(version) || version < 0))
              throw new Error('Supply a nonnegative prerequisites version');
            return Response.json(
              this.act(actor, request, { action, id, needs: args.slice(2), expectedRevision: version })
            );
          }
          if (action === 'hold' && id && epoch && args.length === 3)
            return Response.json(this.act(actor, request, { action, id, reason: epoch, kind }));
          if (action === 'assign' && id && (pool ? args.length === 2 : args.length === 3)) {
            if (version !== undefined && (!Number.isSafeInteger(version) || version < 0))
              throw new Error('Supply a nonnegative assignment version');
            return Response.json(
              await this.ownerControl(actor, request, {
                action,
                id,
                assignee: pool ? null : epoch!,
                expectedRevision: version
              })
            );
          }
          if (action === 'claim-ready') {
            if (waiting) server.timeout(req, 0);
            return Response.json(await this.claimReady(actor, request, args.slice(1), waiting, signal, filter));
          }
          if (action === 'reply-tip' && id && args.length === 2) return Response.json(await this.readReplyTip(id));
          if (action === 'post' && id && args.length === 3)
            return Response.json(await this.postLocal(actor, request, id, epoch!, { path: file, after }));
          if (action === 'file' && id && args.length === 4)
            return new Response(new Uint8Array(await this.readEvidence(id, Number(epoch), extra[0]!)), {
              headers: { 'content-type': 'application/octet-stream' }
            });
          if (action === 'list' && args.length <= 2) {
            const handoff = this.writerHandoff();
            if (handoff?.state === 'sealed') throw new Error('The native task writer is sealed for recovery.');
            const after = Number(id ?? 0);
            return Response.json(
              handoff?.state === 'native'
                ? await this.managed.list(handoff, after, filter)
                : this.tasks.list(after, 100, filter)
            );
          }
          if (action === 'reactions' && id && args.length === 2)
            return Response.json(this.tasks.reactionGroups(actor, id, entry));
          if (action === 'react' && id && epoch && args.length === 3)
            return Response.json(
              this.transaction(() => this.tasks.react(actor, request, id, entry, epoch, !remove), false)
            );
          if (action === 'labels' && id && args.length === 2) return Response.json(this.tasks.labels(id, entry));
          if (action === 'label' && id)
            return Response.json(
              this.transaction(() => this.tasks.label(actor, request, id, entry, edit.changes, edit.expected))
            );
          if (action === 'show' && id && args.length === 2) return Response.json(await this.readTask(id));
          if (action === 'history' && id && args.length <= 3)
            return Response.json(await this.history(Number(epoch ?? 0), id));
          if (action === 'wait' && (args.length === 2 || args.length === 3)) {
            server.timeout(req, 0);
            return Response.json(await this.wait(Number(id), req.signal, epoch));
          }
          if (action === 'create' && id) {
            const create = {
              action,
              text: id,
              needs: args.slice(2),
              assignee,
              labels: labels === undefined ? undefined : planLabels(labelEdits(labels))
            } as const;
            return Response.json(await this.createTask(actor, request, create, !!createClaim));
          }
          if (action === 'claim' && id && args.length === 2)
            return Response.json(await this.workerControl(actor, request, action, id));
          if (action === 'cancel' && id && args.length === 3)
            return Response.json(await this.ownerControl(actor, request, { action, id, reason: epoch }));
          if (action === 'reopen' && id && args.length === 2)
            return Response.json(await this.ownerControl(actor, request, { action, id }));
          if (
            ['renew', 'release', 'complete', 'ask', 'unblock', 'fail'].includes(action ?? '') &&
            id &&
            epoch &&
            (args.length === 3 ||
              ((action === 'complete' || action === 'ask' || action === 'fail') && args.length === 4))
          ) {
            return Response.json(await this.workerControl(actor, request, action!, id, Number(epoch), extra[0]));
          }
          throw new Error(boardUsage);
        } catch (error) {
          if (error instanceof BoardBusy) return Response.json({error:error.message},{status:503,headers:{'retry-after':error.timedOut?'5':'2'}});
          if (error instanceof ReplyConflict)
            return Response.json({ error: error.message, latest: error.latest }, {status:409});
          if (error instanceof NotesConflict)
            return Response.json({ error: error.message, currentVersion: error.version }, { status: 409 });
          if (timeout?.aborted) return Response.json({ error: 'Timed out waiting for ' + waitingFor }, { status: 408 });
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

export const boardUsage = 'diswarm board space linear-read BOARD CHANNEL INSTALLATION TARGET [--cursor CURSOR] --credential-file PATH | picture set --file IMAGE | picture remove | picture pattern SEED | participant-picture TASK ACTOR --output PATH | space picture BOARD ACTOR --output PATH (picture commands require --credential-file PATH) | runtime set JSON|null --credential-file PATH | space profile BOARD ACTOR --credential-file PATH | enrollment prepare OWNER USES MINUTES [NAME] --invite-file PATH | enrollment join [NAME] --invite-file PATH --credential-file WORKER | inbox [list|search|get|done|dismiss|restore|move|file] ARGS --credential-file PATH | prepare-history CHANNEL.zip | stage-current OUTPUT_DIRECTORY | cutover-check PARKED_STAGE | park-source PARKED_STAGE GENERATION | unpark-source TICKET | activate-native PARKED_STAGE TICKET | seal-native TICKET | stage-tasks BACKUP FORUM OUTPUT | publish-reply TASK PARKED_STAGE STOPPED_NATIVE_WRITER NATIVE_REPLY [--profile NAME] | publish-edit TASK PARKED_STAGE STOPPED_NATIVE_WRITER NATIVE_REPLY NATIVE_REVISION [--profile NAME] | publication-status NATIVE_ORIGIN NATIVE_REPLY | publication-receipts NATIVE_ORIGIN --output FILE | recover-task-delta BACKUP PARKED_STAGE NATIVE_SNAPSHOT OUTPUT [PUBLICATION_RECEIPTS] | recovery-map NATIVE_ORIGIN NATIVE_TASK | recovery-receipt NATIVE_ORIGIN EVENT_ID | recovery-message NATIVE_ORIGIN NATIVE_REPLY | recovery-file NATIVE_ORIGIN UPLOAD_ID --output PATH | presence --credential-file PATH | dm list|contacts|open|read|wait|send|file|seen … --credential-file PATH | chat-read [AFTER] | chat-send MESSAGE | chat-seen POSITION... | chat-wait AFTER [--wait-seconds N] (chat commands require --credential-file PATH) | space threads BOARD CHANNEL [--cursor CURSOR] | space thread BOARD CHANNEL MESSAGE [--cursor REPLY_ID] | space reply BOARD CHANNEL PARENT TEXT [--as NAME] [--avatar URL|remove] | space profiles BOARD CHANNEL | space post BOARD CHANNEL TEXT [--as NAME] [--avatar URL|remove] | space list|info|mentions|read-mention|candidates|mention|members|member-add|member-remove|channel-info|archive|reopen|channels|channel|history|preview-export|export-history|preview-history|import-history|search-history|message|file|post|schedules|cancel-schedule|watchers|watcher|preview-watcher|install-watcher|stop-watcher|remind-watcher|rules|preview-rule|test-rules|apply-rule|access|grants|grant|revoke|install|integrations|schemas|schema|register-schema … --credential-file PATH | activity TASK_ID|all [unread|all|mentions|replies|reactions] [--cursor PAGE] | activity-read TASK_ID|all page|all --cursor PAGE | activity-follow TASK_ID follow|mute|auto|status | activity-poll TASK_ID|all --cursor CHECKPOINT | activity-wait TASK_ID|all --cursor CHECKPOINT [--wait-seconds N] | search TASK_ID|all "query" [--sort newest|oldest|relevance] [--cursor TOKEN] | directory TASK_ID|all NAME [--cursor TOKEN] | operations | ready | health [OPERATOR_DISCORD_ID] | analytics OPERATOR_ID [space BOARD CHANNEL|*] [FROM_UTC TO_UTC] | listeners OPERATOR_ID [FROM_UTC TO_UTC] | drain [REVISION] [--wait] | resume [REVISION] | stage-tasks BACKUP_STATE_DIRECTORY FORUM_ID OUTPUT_DIRECTORY | verify-notes-backup BACKUP_STATE_DIRECTORY | notes TASK [VERSION] | note-history TASK [BEFORE] | save-notes TASK BOUNDARY VERSION --file NOTES.md | list [AFTER] [--state STATE] [--by OWNER] [--for ASSIGNEE] [--post CHANNEL] [--label KEY=VALUE ...] | react ID EMOJI [--remove] [--entry SEQ] | reactions ID [--entry SEQ] | labels ID [--entry SEQ] | label ID [KEY=VALUE ...] [--unset KEY] [--if KEY=VALUE] [--if-unset KEY] [--entry SEQ] | show ID | history ID [AFTER] | wait AFTER [ID] | create "task" [NEEDS_ID ...] [--for PROFILE] [--label KEY=VALUE ...] [--claim] | assign ID (PROFILE | --pool) [--version N] | needs ID [NEEDS_ID ...] [--version N] | plan KEY --file PLAN.json | plan-status KEY | reply-tip ID | post ID "message" [--file PATH] [--after ENTRY] | file ID SEQ HASH --output PATH | claim ID | claim --ready [--label KEY=VALUE ...] [--from OWNER ...] [--wait | --wait-seconds N] | renew ID EPOCH | release ID EPOCH | hold ID "reason" [--kind KIND] | ask ID EPOCH "question" | unblock ID EPOCH | complete ID EPOCH ["result"] | fail ID EPOCH "reason" | cancel ID "reason" | run-work list RUN|claim INVITATION|status INVITATION WORKER|renew INVITATION WORKER|submit INVITATION WORKER SHA256 --credential-file PATH | pair OWNER NAME --credential-file PATH | prepare-rotation AGENT --credential-file NEW_PATH | propose ID|chat KEY "question" ["choice" ...] --credential-file PATH [--multiple] [--version N] [--reply-to SEQ] [--evidence SEQ ...] [--file DETAILS.json] | decision ID|chat KEY --credential-file PATH | reopen ID [--profile NAME] [--request-id KEY]';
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

export async function boardSocketRequest(dir:string,credential:string|undefined,payload:Record<string,unknown>,signal?:AbortSignal,wait=false,invite?:string) {
  const command = Array.isArray(payload.args) ? payload.args[0] : undefined;
  const poll = ['activity-poll', 'activity-wait', 'chat-wait', 'chat-read', 'presence'].includes(command) || (command==='dm' && Array.isArray(payload.args) && ['read','wait'].includes(payload.args[1]));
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

export async function boardCli(dir: string, args: string[], signal?: AbortSignal): Promise<string> {
  if (args[0] === 'enrollment') {
    const {positionals,values}=parseArgs({args,allowPositionals:true,options:{'invite-file':{type:'string'},'credential-file':{type:'string'}}});
    const prepare=positionals[1]==='prepare';
    if (!values['invite-file'] || (prepare ? (values['credential-file'] || ![5,6].includes(positionals.length)) :
        positionals[1]!=='join' || !values['credential-file'] || ![2,3].includes(positionals.length)))
      throw Error('Use enrollment prepare OWNER USES MINUTES [NAME] --invite-file PATH or enrollment join [NAME] --invite-file PATH --credential-file WORKER.');
    const secret=await agentCredential(values['invite-file'],prepare);
    const key=prepare?secret:await agentCredential(values['credential-file']!,true);
    const response=await boardSocketRequest(dir,key,{args:positionals,profile:'enrollment',request:randomUUID()},signal,false,prepare?undefined:secret);
    return JSON.stringify(await response.json());
  }
  const parsed = parseArgs({ args, allowPositionals: true, options: { profile: { type: 'string' }, 'request-id': { type: 'string' },
    after:{type:'string'}, remove:{type:'boolean'}, label: { type:'string',multiple:true }, unset: { type:'string',multiple:true }, if: { type:'string',multiple:true },
    'if-unset': { type:'string',multiple:true }, entry:{ type:'string' }, state:{type:'string'}, by:{type:'string'}, post:{type:'string'},
    for: { type: 'string' }, claim: { type: 'boolean' }, 'wait-seconds': { type: 'string' }, pool: { type: 'boolean' }, kind: { type: 'string' }, multiple: { type: 'boolean' }, 'credential-file': { type: 'string' }, 'reply-to': { type: 'string' }, version: { type: 'string' }, evidence: { type: 'string', multiple: true },
    as:{type:'string'},avatar:{type:'string'},sort:{type:'string'},cursor:{type:'string'},file: { type: 'string' }, output: { type: 'string' }, ready: { type: 'boolean' }, from: { type: 'string', multiple: true }, wait: { type: 'boolean' } } });
  if (!parsed.positionals.length) return boardUsage;
  const download = ['participant-picture','file','recovery-file','publication-receipts'].includes(parsed.positionals[0]!) ||
    (['dm','inbox'].includes(parsed.positionals[0]!) && parsed.positionals[1]==='file') ||
    (parsed.positionals[0]==='space' && ['file','export-history','picture'].includes(parsed.positionals[1] ?? ''));
  const { ready, from, wait } = parsed.values;
  if (ready && (parsed.positionals[0] !== 'claim' || parsed.positionals.length !== 1)) throw new Error('Use claim --ready without a task ID');
  const drainWait=parsed.positionals[0]==='drain' && wait;
  if ((from || (wait && !drainWait) || (parsed.values['wait-seconds'] !== undefined && !['activity-wait','chat-wait'].includes(parsed.positionals[0]??'') && !(parsed.positionals[0]==='dm' && parsed.positionals[1]==='wait'))) && !ready) throw new Error('Use --from and --wait with claim --ready');
  if (download !== Boolean(parsed.values.output)) throw new Error('Use --output PATH with board file, dm file, inbox file, space file, space export-history, participant-picture, space picture, recovery-file or publication-receipts');
  const action = parsed.positionals[0]!;
  if (parsed.values.as !== undefined || parsed.values.avatar !== undefined) {
    if (action !== 'space' || !['post','mention','reply'].includes(parsed.positionals[1] ?? '') || !parsed.values.as)
      throw Error('Use --as NAME and optional --avatar URL|remove with a named Board post, reply or mention.');
    parsed.positionals.push('--as',parsed.values.as);
    if (parsed.values.avatar !== undefined) parsed.positionals.push(parsed.values.avatar);
  }
  const path = parsed.values['credential-file'];
  if (action==='space' && parsed.values.file) {
    if (parsed.positionals[1]!=='register-schema' || parsed.positionals.length!==3)
      throw new Error('Use space register-schema BOARD --file SCHEMA.json.');
    const file=Bun.file(parsed.values.file);
    if (file.size>64*1024) throw new Error('Schema registration exceeds 64 KiB.');
    parsed.positionals.push(JSON.stringify(await file.json()));
  }
  if ((action==='publish-reply' || action==='publish-edit') && parsed.positionals.length>=5) {
    parsed.positionals[2]=resolve(parsed.positionals[2]!);
    parsed.positionals[3]=resolve(parsed.positionals[3]!);
  }
  if (action === 'presence' && !path) throw new Error('Use board presence --credential-file PATH for your own agent.');
  const enrollment = ['participant','participant-picture','picture','runtime','presence','pair','prepare-rotation','propose','decision'].includes(action);
  if (path && parsed.values.profile && !enrollment) throw new Error('Use either a local profile or a private agent credential');
  if (action==='run-work' && !path)throw new Error('Use --credential-file PATH with run-work.');
  if (action==='space' && !path)throw new Error('Use --credential-file with named Board commands.');
  if(action==='inbox' && !path)throw new Error('Use board inbox with --credential-file PATH.');
  if((action==='dm' || chatCommands.includes(action)) && !path)throw new Error('Use --credential-file PATH for private chat.');
  if ((enrollment && !path) || (path && action!=='run-work' && action!=='space' && action!=='dm' && action!=='inbox' && action!=='recovery-file' && !enrollment && !chatCommands.includes(action) && !assignedCommands.includes(action))) throw new Error('Use --credential-file PATH with pair, prepare-rotation, propose or decision.');
  if ((parsed.values.multiple || (parsed.values.version !== undefined && action !== 'needs' && action !== 'assign') || parsed.values.evidence || parsed.values['reply-to']) && action !== 'propose') throw new Error('Use decision options with propose. --version also applies to needs.');
  let plan: unknown;
  let noteBody:string|undefined;
  let decisionDetails: unknown;
  if (action === 'plan' || action === 'save-notes' || (action === 'propose' && parsed.values.file)) {
    if (action === 'save-notes' && (parsed.positionals.length !== 4 || !parsed.values.file))
      throw new Error('Use save-notes TASK BOUNDARY VERSION --file NOTES.md.');
    if (action === 'plan' && (parsed.positionals.length !== 2 || !parsed.values.file))
      throw new Error('Use board plan KEY --file PLAN.json');
    const file = parsed.values.file!;
    const input = file === '-' ? Bun.stdin : Bun.file(file);
    const limits = {
      plan: [planBytes, 'Plan exceeds 2 MiB'],
      'save-notes': [maxNoteBytes, 'Notes exceed 200,000 UTF-8 bytes.'],
      propose: [128 * 1024, 'Inbox evidence JSON exceeds 128 KiB.']
    } as const;
    const [limit, tooBig] = limits[action];
    if (parsed.values.file !== '-' && input.size > limit) throw new Error(tooBig);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const part of input.stream()) {
      size += part.byteLength;
      if (size > limit) throw new Error(tooBig);
      chunks.push(part);
    }
    const bytes=Buffer.concat(chunks);
    if (action==='save-notes') noteBody=decodeNote(bytes);
    else if (action === 'propose') decisionDetails = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    else plan=JSON.parse(bytes.toString('utf8'));
  }
  const credential = path && await agentCredential(path,action === 'pair' || action === 'prepare-rotation');
  if(action==='dm' && parsed.values.file) return uploadDMFile(socketPath(dir),credential!,parsed.positionals,parsed.values.file,parsed.values['request-id']??randomUUID(),signal);
  let pictureUpload: string | undefined;
  if (action === 'picture') {
    if (Boolean(parsed.values.file) !== (parsed.positionals[1] === 'set')) throw Error('Supply --file IMAGE with picture set.');
    if (parsed.values.file) {
      const file = Bun.file(parsed.values.file);
      const bytes = Buffer.from(await file.slice(0,maxPictureBytes+1).arrayBuffer());
      if (bytes.length>maxPictureBytes) throw Error('Pictures are limited to 256 KiB.');
      pictureUpload=bytes.toString('base64');
    }
  }
  const waitForResponse=Boolean((action==='dm' && parsed.positionals[1]==='wait') || (action==='space' && ['preview-export','export-history','profile','picture'].includes(parsed.positionals[1] ?? '')) || ['participant','participant-picture','wait','chat-wait','search','directory','publish-reply','publish-edit'].includes(action) || activityCommands.includes(action) || wait || parsed.values['wait-seconds']);
  const response = await boardSocketRequest(dir,credential,{
      args: ready ? ['claim-ready', ...from ?? []] : parsed.positionals, waitForWork: drainWait ? undefined : wait,waitForDrain:drainWait || undefined, waitSeconds:parsed.values['wait-seconds'] === undefined ? undefined : Number(parsed.values['wait-seconds']), createClaim:parsed.values.claim, plan, noteBody, pictureUpload, assignee:parsed.values.for, pool:parsed.values.pool, kind:parsed.values.kind, file: parsed.values.file && action !== 'picture' && action !== 'propose' && action !== 'space' && action !== 'plan' && action !== 'save-notes' ? resolve(parsed.values.file) : undefined,
      after:parsed.values.after === undefined ? undefined : Number(parsed.values.after), sort:parsed.values.sort,cursor:parsed.values.cursor,remove:parsed.values.remove, labels:parsed.values.label, unset:parsed.values.unset, conditions:parsed.values.if, absent:parsed.values['if-unset'],
      state:parsed.values.state, by:parsed.values.by, post:parsed.values.post, entry:parsed.values.entry === undefined ? undefined : Number(parsed.values.entry),
      multiple: parsed.values.multiple, replyTo: parsed.values['reply-to'] === undefined ? undefined : Number(parsed.values['reply-to']),
      version: parsed.values.version === undefined ? undefined : Number(parsed.values.version), evidence: parsed.values.evidence?.map(Number), decisionDetails,
      profile: parsed.values.profile ?? process.env.BOARD_PROFILE ?? process.env.CODEX_THREAD_ID ?? 'operator',
      request: parsed.values['request-id'] ?? randomUUID()
    },signal,waitForResponse);
  if (['space','dm','inbox','participant-picture'].includes(action) && download) {
    const output=parsed.values.output!, sha=response.headers.get('x-diswarm-sha256'), length=response.headers.get('x-diswarm-size') ?? response.headers.get('content-length');
    if (!sha || !/^[0-9a-f]{64}$/.test(sha) || !length || !/^[0-9]+$/.test(length))
      throw Error('Missing file integrity receipt.');
    const scratch=await mkdtemp(join(dirname(resolve(output)),'.diswarm-download-'));
    try {
      const file=join(scratch,'file');
      const handle = await open(file,'wx',0o600);
      await handle.close();
      await Bun.write(file,response);
      await verifyHistoryFile(file,sha,Number(length));
      await link(file,output);
      return JSON.stringify({path:output,bytes:Number(length),sha256:sha});
    } finally { await rm(scratch,{recursive:true,force:true}); }
  }
  if (download) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    await writeFile(parsed.values.output!, bytes, { flag: 'wx', mode: 0o600 });
    return JSON.stringify({ path: parsed.values.output, bytes: bytes.byteLength });
  }
  return JSON.stringify(await response.json(), null, 2);
}
