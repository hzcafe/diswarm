import { matchesFields } from './validation.js';
import { addColumns } from './sqlite-columns.js';
import { connectedAt } from './types.js';
import { outputSchema, readWorkerReport, workerReport } from './worker-report.js';
import { sha256Hex } from './digest.js';
import { UnmeteredRun } from './run-budgets.js';
import { SwarmRuns, type RunWorkerMode } from './swarm-runs.js';
import { InvalidPipelinePlan, UnconfirmedPlanPost, planSchema, taskLimit, type PipelineForum } from './pipeline-planner.js';
import { InvalidReview, reviewInstructions, reviewSchema, roleName, type ReviewRole } from './review-evidence.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { BoardEvidenceFull, type BoardService } from './board-service.js';
import { checkAdmission, holdsLeaseAtEpoch, type DiscussionSnapshot, type ReviewCandidate, type Task } from './board.js';
import { readSharedFile } from './artifacts.js';
import type { Bridge } from './bridge.js';
import { defaultArtifacts, swarmForLauncher, swarmLaunchVersion } from './config.js';
import { pagedItems, readThread } from './codex.js';
import { visibleMessage } from './render.js';
import { candidateFile, discussionFile, openWorkerSession, ownsWorker, prepareWorkerCheckout, reviewerFile, workerSpec, WorkerSettingsMismatch, type WorkerSpec } from './swarm-provider.js';
import type { RpcNotification, Thread, Turn } from './types.js';
import { codexWorkers, type WorkerLauncher } from './worker-launcher.js';
import { ClaudeWorkers, claudeWorkerSdk, type ClaudeWorkerSdk } from './claude-workers.js';

export type WorkerSession =
  | { stage: 'admitting' | 'external'; thread: null; turn: null }
  | { stage: 'reserved' | 'starting'; thread: null; turn: null }
  | { stage: 'bound'; thread: string; turn: string | null }
  | { stage: 'sent'; thread: string; turn: string | null }
  | { stage: 'ended'; thread: string | null; turn: string | null };

/**
 * The stages of a worker job and where each may go. A job is admitted, reserves its task, then
 * either waits for an enrolled external agent or starts a managed session, binds it and sends the
 * turn. One failed dispatch returns `sent` to `bound` for a single retry. `ended` is final and
 * reachable from every stage. `test/harness-parity.test.ts` checks every stage write in this file
 * against the table.
 */
export const jobStages = {
  admitting: ['reserved', 'ended'],
  reserved: ['starting', 'external', 'ended'],
  starting: ['bound', 'ended'],
  bound: ['sent', 'ended'],
  sent: ['bound', 'ended'],
  external: ['ended'],
  ended: [],
} as const satisfies Record<WorkerSession['stage'], ReadonlyArray<WorkerSession['stage']>>;
type Job = WorkerSession & {
  id: string; request: string; forum: string; task: string; epoch: number; actor: string; channel: string; spec: string; deadline: number; renewAt: number;
  stop: string | null; ticket: string | null; retriedDispatch: number;
};
interface Review { implementer: string; reviewer: string | null; hash: string | null; candidate: string | null }
type Prerequisite = ReviewCandidate & { task: string; post?: {channel:string;recordAfter:string} };
type LaunchSpec = WorkerSpec & { discussion?: DiscussionSnapshot; candidate?: ReviewCandidate; prerequisites?: Prerequisite[]; checkoutRevision?: string; planner?: number; reviewRole?: ReviewRole; reviewFormat?: 2 };
function resultMessage(turn: Turn, spec: LaunchSpec) {
  return turn.items?.findLast(item => item.type === 'agentMessage' &&
    (spec.planner || spec.reviewRole ? item.phase === 'final_answer' : item.phase !== 'commentary'));
}
const resultSchema = outputSchema(workerReport);
const principal = (id: string) => 'swarm:' + id;
function holdsLease(job: Job, task: Task) {
  return holdsLeaseAtEpoch(task, principal(job.id), job.epoch);
}
const renewAt = (until: number) => Math.floor((Date.now() + until) / 2);

function workerAssignment(spec: LaunchSpec, submission: ReviewCandidate | undefined,
  review: Review | undefined, id: string, base: string) {
  if (spec.reviewRole) {return {
    instructions: reviewInstructions(spec.reviewRole, spec.reviewFormat),
    schema: reviewSchema(spec.reviewRole, spec.reviewFormat),
  };}
  if (spec.planner) {return {
    instructions: 'Act as the planner. Inspect this checkout and split the goal into 1 to '+taskLimit(spec.planner)+' independently implementable changes. Return tasks with a distinct short title and self-contained brief including an acceptance check that can be repeated against the submitted patch in a fresh checkout. The standard worker checkout allows working-tree edits and protects Git metadata. Give the reviewer acceptance checks that work within those permissions. Implementers check their changes before writing the separate patch file for handoff. Diswarm publishes each as a forum post and assigns an implementer and an independent reviewer. For a blocked or failed plan return an empty tasks array.',
    schema: planSchema(spec.planner),
  };}
  const instructions = submission
    ? `Independently review the submitted patch in ${reviewerFile(submission.hash,spec.reviewInMetadata)} (SHA-256 ${submission.hash}). Your checkout starts at ${base}. Check that the patch applies, inspect it against the task and run relevant checks in this checkout. Under the standard worker profile, use the working tree for patch application and testing. Git metadata is protected. Report completed only if the submitted candidate passes as supplied. Report failed with findings if it needs changes.`
    : review
      ? `Prepare a code change against ${base}. Complete the repository acceptance checks, including checks for unintended files, before creating the handoff file. Then save the full Git patch, including intended new files and binary changes, as ${candidateFile(id)} in the checkout root. This file carries the submission and stays outside the patch. Keep the repository’s ignore settings intact. Diswarm shares the file and your summary for independent review.`
      : '';
  return { instructions, schema: resultSchema };
}

export class Swarm {
  readonly runs: SwarmRuns;
  private readonly running = new Map<string, Promise<void>>();
  private readonly dirty = new Set<string>();
  private readonly retryAt = new Map<string,number>();
  private threads = new Set<string>();
  private readonly liveTurns = new Map<string, Pick<Turn, 'id' | 'status'>>();
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private readonly codexWorkers: WorkerLauncher;
  private readonly claudeWorkers?: ClaudeWorkers;
  private readonly unregisterClaude?: () => void;
  private readonly boardChange = () => this.wake();
  private readonly reconnect = () => { this.liveTurns.clear(); this.wake(); };
  private readonly notification = (p: RpcNotification) => {
    const thread = p.params?.threadId;
    if(p.method==='thread/tokenUsage/updated'){
      if(this.closed || !this.board.writerAvailable())return;
      const run=this.runs.budgets.observe(thread,p.params?.turnId,p.params?.tokenUsage?.total?.totalTokens);
      if(run)this.runs.budgetStop(run);
      return;
    }
    if (!this.threads.has(thread)) return;
    if (p.method === 'turn/completed' || p.method === 'turn/started') {
      this.liveTurns.set(thread, { id: p.params!.turn.id, status: p.params!.turn.status });
      this.wake(thread);
    } else if (p.method === 'thread/status/changed') {
      if (p.params?.status?.type !== 'active') this.liveTurns.delete(thread);
      this.wake(thread);
    } else if (p.method === 'item/completed') {
      const { item, turnId } = p.params!;
      if (item?.type === 'userMessage' && typeof item.clientId === 'string' && typeof turnId === 'string') {
        const matched = this.db.query("UPDATE board_workers SET turn=? WHERE id=? AND thread=? AND stage='sent' AND turn IS NULL")
          .run(turnId, item.clientId, thread);
        if (matched.changes) this.wake(thread);
      } else if (item?.type === 'agentMessage' && item.phase !== 'commentary') this.wake(thread);
    }
  };
  constructor(private readonly bridge: Bridge, private readonly board: BoardService, forumPublisher?: PipelineForum, workerSdk?: ClaudeWorkerSdk) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS board_workers(id TEXT PRIMARY KEY, request TEXT NOT NULL, forum TEXT NOT NULL,
      task TEXT NOT NULL, epoch INTEGER NOT NULL, actor TEXT NOT NULL, channel TEXT NOT NULL, spec TEXT NOT NULL, deadline INTEGER NOT NULL,
      renewAt INTEGER NOT NULL, stage TEXT NOT NULL, thread TEXT, turn TEXT, stop TEXT, UNIQUE(forum,request));
      CREATE INDEX IF NOT EXISTS board_workers_open ON board_workers(forum,stage);
      CREATE INDEX IF NOT EXISTS board_workers_thread ON board_workers(thread) WHERE thread IS NOT NULL;
      CREATE TABLE IF NOT EXISTS board_worker_reviews(implementer TEXT PRIMARY KEY, reviewer TEXT UNIQUE, hash TEXT);`);
    addColumns(this.db, 'board_workers', { retriedDispatch: 'INTEGER NOT NULL DEFAULT 0', ticket: 'TEXT' });
    addColumns(this.db, 'board_worker_reviews', { candidate: 'TEXT' });
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS board_workers_admitting ON board_workers(forum,ticket,task) WHERE stage='admitting'");
    this.runs = new SwarmRuns(bridge,board,(...args)=>this.launch(...args),()=>this.wake(),async worker=>{
      const job=this.db.query<Job,string[]>('SELECT * FROM board_workers WHERE forum=? AND id=?').get(board.tasks.forum,worker);
      return !!job && job.stage==='sent' && !(await this.dispatchStop(job));
    }, forumPublisher, { of: thread => this.launcherOf(thread), all: () => this.launchers() });
    board.onWorkChanged = this.boardChange;
    bridge.resumeWorkerBinding = async (binding) => {
      const worker = this.db.query<{ id:string; spec:string },string[]>(
        'SELECT id,spec FROM board_workers WHERE forum=? AND thread=?'
      ).get(board.tasks.forum,binding.threadId);
      if (!worker) return;
      const spec: LaunchSpec = JSON.parse(worker.spec);
      const thread = await readThread(bridge.codex, binding.threadId);
      if (spec.id !== worker.id || spec.cwd !== binding.cwd || !ownsWorker(spec,thread))
        {throw new Error('The stored worker identity differs from the linked session.');}
      return openWorkerSession(bridge.codex, spec, binding.threadId);
    };
    bridge.workerApprovalStopped = (threadId, turnId) => {
      const job = this.db.query<Job, [string, string]>('SELECT * FROM board_workers WHERE forum=? AND thread=?').get(board.tasks.forum, threadId);
      if (!job) return false;
      if (turnId && job.turn && turnId !== job.turn) return false;
      if (job.stage === 'ended') return Boolean(turnId && turnId === job.turn);
      return this.stopping(job) !== null;
    };
    board.runWork=(token,args)=>this.runs.participation.command(token,args);
    this.codexWorkers = codexWorkers(bridge);
    const sdk = bridge.config.harnesses?.claudeSdk;
    if ((bridge.config.swarm?.reviewProvider === 'claude' || bridge.config.swarm?.implementerProvider === 'claude') && sdk) {
      this.claudeWorkers = new ClaudeWorkers(bridge, workerSdk ?? claudeWorkerSdk(sdk), (thread, turn) => bridge.workerApprovalStopped?.(thread, turn) ?? false);
      this.unregisterClaude = bridge.runtimes.register(this.claudeWorkers.harness);
    }
    for (const launcher of this.launchers()) {
      launcher.on('ready', this.reconnect);
      launcher.on('notification', this.notification);
    }
    // Codex worker turns outlive the bridge in the daemon. Claude's are picked up again here.
    void this.claudeWorkers?.recover().catch(error => console.error('Claude worker recovery: ' + error));
    this.wake();
  }
  private get db() { return this.bridge.store.db; }
  private launchers(): WorkerLauncher[] { return [this.codexWorkers, ...this.claudeWorkers ? [this.claudeWorkers] : []]; }
  /** The provider that runs this worker. Only read-only Review workers can run on Claude. */
  private launcher(spec: WorkerSpec): WorkerLauncher {
    if (spec.provider !== 'claude') return this.codexWorkers;
    if (!this.claudeWorkers) throw new Error('Claude Review workers are not configured in this bridge.');
    return this.claudeWorkers;
  }
  /** The provider that runs the worker session with this thread ID. */
  launcherOf(threadId: string): WorkerLauncher {
    const launcher = this.launchers().find(l => l.owns(threadId));
    if (!launcher) throw new Error('No configured worker provider runs this session.');
    return launcher;
  }
  private jobs(): Job[] {
    return this.db.query<Job, [string]>("SELECT * FROM board_workers WHERE forum=? AND stage!='ended'").all(this.board.tasks.forum);
  }
  private review(id: string): Review | undefined {
    return this.db.query<Review, [string, string]>('SELECT * FROM board_worker_reviews WHERE implementer=? OR reviewer=?').get(id, id) ?? undefined;
  }
  private previousReviewedPatch(task: Task): ReviewCandidate | undefined {
    if (!task.holder?.startsWith('swarm:')) return;
    const reviewer = this.db.query<Job, [string, string, string]>("SELECT * FROM board_workers WHERE forum=? AND task=? AND id=? AND stage='ended'")
      .get(this.board.tasks.forum, task.id, task.holder.slice('swarm:'.length));
    if (!reviewer) return;
    const spec: LaunchSpec = JSON.parse(reviewer.spec);
    if (spec.candidate) return spec.candidate;
    const pair = this.review(reviewer.id);
    if (pair?.reviewer !== reviewer.id || !pair.hash) return;
    const entry = this.candidateEntry(pair.implementer, pair.hash);
    if (!entry) throw new Error('The prerequisite review is missing its candidate receipt.');
    return { entry: entry.seq, hash: pair.hash, revision: spec.revision };
  }
  private prerequisites(task: Task, revision: string, scopePosts = this.board.transferred()): Prerequisite[] {
    const inputs: Prerequisite[] = [];
      const seen = new Set<string>();
    const visit = (id: string) => {
      if (seen.has(id)) return;
      seen.add(id);
      const need = this.board.scopedTask(id);
      if (need.state !== 'completed') throw new Error('A prerequisite is incomplete.');
      for (const ancestor of need.needs) visit(ancestor);
      const patch = need.reviewedPatch ?? this.previousReviewedPatch(need);
      if (patch) {
        if (revision !== patch.revision)
          {throw new Error('A prerequisite was reviewed against another registered Git revision.');}
        const post =
          scopePosts && need.channel && need.recordAfter
            ? { channel: need.channel, recordAfter: need.recordAfter }
            : undefined;
        if (scopePosts && !post)
          {throw new Error('The reviewed prerequisite no longer has its original forum post.');}
        inputs.push({ task: need.id, ...patch, ...(post ? { post } : {}) });
      }
    };
    for (const id of task.needs) visit(id);
    return inputs;
  }
  launch(
    user: string,
    request: string,
    channel: string,
    taskId: string,
    epoch: number,
    version: string | undefined,
    mode: RunWorkerMode | 'launch' = 'launch',
    runId?: string,
    attachGuest?: (id:string)=>void
  ): void | Promise<void> {
    const config = swarmForLauncher(this.bridge.config, user);
    if (!config)
      {throw new Error('Only a configured swarm launcher can start a worker');}
    if (version !== swarmLaunchVersion(config))
      {throw new Error('Worker settings have changed. Use the current task card.');}
    if (mode !== 'launch' && mode !== 'inspect' && this.bridge.config.artifacts?.enabled === false)
      {throw new Error('A paired review requires file sharing');}
    const prepare = (task: Task | undefined, ticket?: string, draining = false) => {
      if (this.closed || task?.id !== taskId || !task.recordAfter)
        {throw new Error('Launch workers from the recorded forum task');}
      const prior = this.db
        .query<Job, [string, string]>('SELECT * FROM board_workers WHERE forum=? AND request=?')
        .get(this.board.tasks.forum, request);
      if (prior) {
        const priorSpec: LaunchSpec = JSON.parse(prior.spec);
        const priorMode = priorSpec.candidate ? 'review' : priorSpec.reviewRole ? 'inspect' : priorSpec.planner ? 'plan' : this.review(prior.id) ? 'pair' : 'launch';
        if (
          !matchesFields(prior, { actor: user, task: taskId, channel, epoch: epoch + 1 }) ||
          this.runs.ownerOf(prior.id)?.id !== runId ||
          mode !== priorMode
        )
          {throw new Error('Interaction already used');}
        return;
      }
      if ((mode === 'review') !== Boolean(task.review))
        {throw new Error('Use the current task card to launch its worker');}
      if (task.review && config.revision !== task.review.revision)
        {throw new Error('Review requires the original registered Git revision');}
      checkAdmission(draining);
      if (this.runs.workerLoad(taskId).total >= config.maxWorkers) throw new Error('All configured worker slots are in use');
      this.board.transaction(() => {
        // Earlier review candidates were produced directly against the registered revision.
        const prerequisites =
          mode === 'inspect' || (task.review && !task.review.base)
            ? []
            : this.prerequisites(task, config.revision, Boolean(runId) || this.board.transferred());
        const plannerRun = mode === 'plan' && runId && this.runs.planner.plan(runId) &&
          this.db.query<{slots:number},string[]>('SELECT slots FROM board_runs WHERE id=? AND task=? AND forum=?').get(runId,taskId,this.board.tasks.forum);
        if (mode === 'plan' && !plannerRun) throw new Error('This task is not the run’s planner.');
        const reviewRole = mode === 'inspect' && runId ? this.runs.reviewRole(runId, taskId) : undefined;
        if (mode === 'inspect' && !reviewRole) throw new Error('The read-only worker requires an active Review task.');
        const spec = {
          ...workerSpec(config, randomUUID(), Boolean(reviewRole)),
          discussion: this.board.snapshotDiscussion(task),
          candidate: task.review,
          ...(task.review ? {reviewInMetadata:true as const} : {}),
          prerequisites,
          ...(plannerRun ? {planner:plannerRun.slots} : {}),
          ...(reviewRole ? {reviewRole,reviewFormat:2 as const} : {})
        };
        const deadline = this.runs.admit(task, user, runId, Boolean(reviewRole)) ?? Date.now() + config.timeoutMinutes * 60000;
        if (this.runs.workerLoad(taskId).total >= config.maxWorkers) throw new Error('All configured worker slots are in use');
        if (ticket && (task.state !== 'ready' || task.epoch !== epoch || task.assignee))
          {throw new Error('This launch control is out of date.');}
        this.reserve(spec, { actor: user, task: taskId, channel, epoch, deadline, ticket: ticket ?? null }, request);
        this.runs.attach(runId, spec.id);
        attachGuest?.(spec.id);
        if (mode === 'pair') this.db.query('INSERT INTO board_worker_reviews(implementer) VALUES (?)').run(spec.id);
      });
    };
    if (this.board.transferred()) {
      return this.board
        .postAccess(user, channel, 'write')
        .then((access) => {
          if (!access) throw new Error('The launcher or original task post is unavailable.');
          return this.board.reserveNativeWorker(taskId, (task, ticket, draining) => {
            if (task.channel !== channel) throw new Error('Launch workers from the recorded forum task');
            prepare(task, ticket, draining);
          });
        })
        .then(() => this.wake());
    }
    prepare(this.board.inThread(channel));
  }
  private reserve(spec: LaunchSpec, job: Pick<Job, 'actor' | 'task' | 'channel' | 'epoch' | 'deadline' | 'ticket'>,
    request: string, predecessor?: string): void {
    const fields = [spec.id, request, this.board.tasks.forum, job.task, job.actor, job.channel, JSON.stringify(spec), job.deadline] as const;
    if (job.ticket) {
      this.db.query(`INSERT INTO board_workers(id,request,forum,task,actor,channel,spec,deadline,epoch,ticket,renewAt,stage)
        VALUES(?,?,?,?,?,?,?,?,?,?,0,'admitting')`).run(...fields, job.epoch + 1, job.ticket);
      return;
    }
    this.board.reserveWorker(principal(spec.id), request, job.task, job.epoch, claim => {
      this.db.query(`INSERT INTO board_workers(id,request,forum,task,actor,channel,spec,deadline,epoch,renewAt,stage)
        VALUES(?,?,?,?,?,?,?,?,?,?,'reserved')`).run(...fields, claim.epoch, renewAt(claim.until!));
    }, predecessor);
  }
  private wake(thread?: string): void {
    if (this.closed) return;
    this.runs.wake();
    const jobs = this.jobs();
    this.threads = new Set(jobs.flatMap(j => j.thread ? [j.thread] : []));
    for (const j of jobs) {
      if (thread && thread !== j.thread) continue;
      this.queue(j);
    }
    this.schedule();
  }
  private queue(j: Job): void {
    if ((this.retryAt.get(j.id) ?? 0) > Date.now() &&
        (j.stop || (j.deadline > Date.now() && !this.runs.stopping(j.id)))) return;
    this.retryAt.delete(j.id);
    if (this.running.has(j.id)) {
      this.dirty.add(j.id);
      return;
    }
    const work = Promise.resolve()
      .then(() => this.advance(j))
      .catch((error) => {
        this.retryAt.set(j.id, Date.now() + (error instanceof UnconfirmedPlanPost ? 30000 : 1000));
        console.error('Swarm reconciliation:', j.id, error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        this.running.delete(j.id);
        if (this.dirty.delete(j.id) && !this.closed) {
          const current = this.db
            .query<Job, [string]>("SELECT * FROM board_workers WHERE id=? AND stage!='ended'")
            .get(j.id);
          if (current) this.queue(current);
        }
        this.schedule();
      });
    this.running.set(j.id, work);
  }
  private schedule(): void {
    clearTimeout(this.timer);
    if (this.closed) return;
    let next = Infinity;
    for (const j of this.jobs()) {
      const retry = this.retryAt.get(j.id);
      if (retry) next = Math.min(next, retry);
      const guest=this.runs.participation.guest(j.id);
      if(guest && guest.heartbeat>Date.now())next=Math.min(next,guest.heartbeat);
      if (j.deadline > Date.now()) next = Math.min(next, j.deadline);
      if (j.renewAt > Date.now()) next = Math.min(next, j.renewAt);
    }
    if (Number.isFinite(next)) this.timer = setTimeout(() => this.wake(), Math.max(1, next - Date.now()));
  }
  private note(j: Job, key: string, text: string) {
    const current=this.board.scopedTask(j.task); const spec=JSON.parse(j.spec) as LaunchSpec;
    if (current.channel !== j.channel || (spec.discussion && current.recordAfter !== spec.discussion.recordAfter)) return;
    const actor = principal(j.id);
      const request = j.id + '-' + key;
      const input = { key, run: j.id };
    if (j.ticket) return this.board.postWorker(actor, request, input, j.task, text, async () => []);
    this.board.post(actor, request, input, j.task, { text });
  }
  private stopping(j: Job): string | null {
    const config = swarmForLauncher(this.bridge.config, j.actor);
      const task = this.board.scopedTask(j.task);
    const { discussion, candidate, reviewInMetadata, prerequisites, checkoutRevision, planner, reviewRole, reviewFormat, ...spec }: LaunchSpec = JSON.parse(j.spec);
    if (j.stop) return j.stop;
    const stoppedRun=this.runs.stopping(j.id,task);
    if(stoppedRun) return stoppedRun;
    if (
      !config ||
      JSON.stringify(workerSpec(config, j.id, Boolean(reviewRole))) !== JSON.stringify(spec)
    )
      {return 'Worker launch permission or repository configuration changed.';}
    if (candidate && candidate.revision !== spec.revision) return 'Review candidate requires a different Git revision.';
    if (j.deadline <= Date.now()) return 'Worker reached its time limit.';
    if (j.stage !== 'admitting' && !holdsLease(j, task)) return 'Worker no longer holds this task.';
    if (task.channel !== j.channel || (discussion && task.recordAfter !== discussion.recordAfter))
      {return 'Task was detached from its launch post.';}
    return null;
  }
  private finish(
    j: Job,
    action: 'complete' | 'fail' | 'ask',
    text: string,
    review?: ReviewCandidate,
    authorize?: () => Promise<void>
  ): void | Promise<void> {
    const task = this.board.scopedTask(j.task);
    if (j.ticket) {
      if (!holdsLease(j, task)) return this.end(j);
      return this.board
        .workerControl(principal(j.id), j.id + '-outcome', action, j.task, j.epoch, text, authorize, review)
        .then(() => this.end(j));
    }
    this.board.transaction(() => {
      if (holdsLease(j, task))
        {this.board.work(principal(j.id), j.id + '-outcome', action, j.task, j.epoch, text, review);}
      this.end(j);
    });
  }
  private end(j: Job): void {
    this.retryAt.delete(j.id);
    this.db.query("UPDATE board_workers SET stage='ended' WHERE id=?").run(j.id);
    this.runs.wake();
    if (j.thread) { this.liveTurns.delete(j.thread); this.threads.delete(j.thread); }
  }
  private externalAgent(worker:string){
    return this.db.query<{agent:string},string[]>('SELECT i.agent FROM board_run_guests g JOIN board_run_invites i ON i.id=g.invitation WHERE g.worker=?').get(worker)!.agent;
  }
  private async handoff(j: Job, spec: LaunchSpec, summary: string, submittedHash?:string): Promise<void> {
    const limits = this.bridge.config.artifacts ?? defaultArtifacts;
    if (!limits.enabled) return this.finish(j, 'fail', 'Review requires file sharing.');
    const actor = principal(j.id); const request = j.id + '-candidate';
    const base = spec.checkoutRevision ?? spec.revision;
    const sizeLimit = Math.min(limits.maxFileBytes, limits.maxTotalBytes, j.ticket ? 4 * 1024 * 1024 : Infinity);
    const readCandidate = async () => {
      const snapshot = await readSharedFile(join(spec.cwd, candidateFile(j.id)), [spec.cwd], sizeLimit).catch(() => undefined);
      if (snapshot?.bytes.length) return snapshot;
    };
    const digestError = (hash: string) => submittedHash && submittedHash !== hash
      ? 'The checkout patch no longer matches the digest submitted by the enrolled worker.' : undefined;
    if (j.ticket) {
      const authorize = async () => {
        const reason = await this.dispatchStop(j);
        if (reason) throw new Error(reason);
      };
      await this.board.postWorker(actor, request, { run: j.id, key: 'candidate' }, j.task,
        `Candidate for independent review at base ${base}.\n${summary}`,
        async () => {
          const snapshot = await readCandidate();
          if (!snapshot) throw new BoardEvidenceFull('The implementer did not supply a readable candidate patch within the attachment limit.');
          const error = digestError(snapshot.result.artifact.hash);
          if (error) throw new BoardEvidenceFull(error);
          return [{ ...snapshot.result.artifact, data: snapshot.bytes }];
        }, submittedHash ? authorize : undefined
      ).catch(error => {
        if (error instanceof BoardEvidenceFull || (error instanceof Error && error.message === 'Board evidence storage is full'))
          {return this.finish(j, 'fail', error.message);}
        throw error;
      });
      this.dirty.add(j.id);
      return;
    }
    const snapshot = await readCandidate();
    if (!snapshot) return this.finish(j, 'fail', 'The worker did not provide a readable, nonempty candidate patch within the attachment limit.');
    if (this.closed) return;
    if (await this.stopIfNeeded(j)) return;
    const file = snapshot.result.artifact;
    const error = digestError(file.hash);
    if (error) return this.finish(j, 'fail', error);
    try {
      this.board.transaction(() => {
        const pair = this.review(j.id);
        if (!pair || pair.candidate || pair.reviewer || this.stopping(j)) return;
        const { seq } = this.board.post(
          actor,
          request,
          { hash: file.hash },
          j.task,
          {
            text: `Candidate for independent review at base ${base}. SHA-256 ${file.hash}.\n${summary}`,
            files: [file]
          },
          [{ ...file, data: snapshot.bytes }]
        );
        const candidate: ReviewCandidate = {
          entry: seq,
          hash: file.hash,
          revision: spec.revision,
          ...(base === spec.revision ? {} : { base })
        };
        this.db
          .query('UPDATE board_worker_reviews SET candidate=?,hash=? WHERE implementer=? AND reviewer IS NULL')
          .run(JSON.stringify(candidate), file.hash, j.id);
      });
      this.dirty.add(j.id);
    } catch (error) {
      if (!(error instanceof BoardEvidenceFull)) throw error;
      await this.finish(j, 'fail', 'The board could not retain the candidate patch for independent review.');
    }
  }
  private candidateEntry(implementer: string, hash: string | null) {
    const saved = this.board.tasks.savedResponse({ actor: principal(implementer), request: implementer + '-candidate' }, { hash });
    const entry: { seq: number } | undefined = saved === undefined ? undefined : JSON.parse(saved);
    return entry;
  }
  private reserveReviewer(j: Job, spec: LaunchSpec, review: Review) {
    const candidate = JSON.parse(review.candidate!) as ReviewCandidate;
    const receiptMatches = Boolean(j.ticket) || this.candidateEntry(j.id, review.hash)?.seq === candidate.entry;
    if (!receiptMatches || candidate.hash !== review.hash || candidate.revision !== spec.revision ||
        (candidate.base ?? candidate.revision) !== (spec.checkoutRevision ?? spec.revision))
      {return this.finish(j, 'fail', j.ticket ? 'The accepted patch has a different checkout base.'
        : 'The accepted candidate no longer matches its review receipt.');}
    this.board.transaction(() => {
      const pair = this.review(j.id);
      if (pair?.candidate !== review.candidate || pair.reviewer || this.stopping(j)) return;
      if (!j.ticket) {
        this.board.work(principal(j.id), j.id + '-handoff', 'release', j.task, j.epoch);
        this.end(j); // The local replacement claim verifies that its predecessor has ended.
      }
      const next: LaunchSpec = {
        ...workerSpec({ ...this.bridge.config.swarm!, repository: spec.repository, revision: spec.revision }, randomUUID()),
        reviewInMetadata: true,
        discussion: this.runs.ownerOf(j.id) ? this.board.snapshotDiscussion(this.board.scopedTask(j.task)) : spec.discussion,
        prerequisites: spec.prerequisites, candidate
      };
      this.reserve(next, j, j.id + '-review', j.id);
      this.runs.inherit(j.id, next.id);
      this.db.query('UPDATE board_worker_reviews SET reviewer=? WHERE implementer=?').run(next.id, j.id);
      if (j.ticket) this.end(j);
    });
    if (j.ticket) this.wake();
  }
  private async observedTurn(j: Job & { stage: 'sent' }): Promise<Turn | 'empty' | 'unmatched' | undefined> {
    const spec: LaunchSpec = JSON.parse(j.spec);
    if (j.turn) {
      const cached = this.bridge.store.turnState(j.thread, j.turn)?.turn;
      if (cached && cached.status !== 'inProgress' && (cached.status !== 'completed' ||
          resultMessage(cached, spec))) return cached;
    }
    const launcher = this.launcher(spec); const epoch = launcher.epoch;
    let idle = false;
    if (!j.turn) {
      // Codex serializes this read with turn/start. The paginated history read alone can overtake dispatch.
      const thread = await launcher.read(spec, j.thread);
      if (thread.id !== j.thread || !ownsWorker(spec, thread)) return;
      idle = thread.status.type === 'idle' || thread.status.type === 'notLoaded';
    }
    const history = pagedItems(cursor => launcher.turns(j.thread, cursor, !j.turn));
    let empty = true;
    for await (const turn of history) {
      empty = false;
      if (turn.status === 'inProgress') idle = false;
      const matches = j.turn ? turn.id === j.turn : turn.items?.some(i => i.type === 'userMessage' && i.clientId === j.id);
      if (matches) {
        if (!j.turn) this.db.query('UPDATE board_workers SET turn=? WHERE id=? AND turn IS NULL').run(turn.id, j.id);
        return turn;
      }
    }
    if (!idle || this.closed || !connectedAt(launcher, epoch)) return;
    // A notification can supply the matching turn while a history page is in flight.
    if (this.db.query("SELECT 1 FROM board_workers WHERE id=? AND turn IS NULL AND stage='sent'").get(j.id))
      {return empty ? 'empty' : 'unmatched';}
  }
  private async dispatchStop(j: Job) {
    const stopped = this.stopping(j);
    if (stopped) return stopped;
    const guest=this.runs.participation.guest(j.id);
    if(guest && !await this.runs.participation.canWork(guest))return 'The joined worker lost its invitation, audience or heartbeat.';
    return (j.ticket || this.runs.ownerOf(j.id)) && !(await this.launcherAccess(j))
      ? 'The launcher no longer has access to the original task or prerequisite post.'
      : null;
  }
  private async stopIfNeeded(j: Job) {
    const reason = await this.dispatchStop(j);
    if (reason) await this.stopJob(j, reason);
    return !!reason;
  }
  private async stopReceipt(j: Job, reason: string, key: string, message: string) {
    if (j.ticket || this.runs.ownerOf(j.id)) {
      if (await this.launcherAccess(j)) await this.note(j, key, message);
      await this.finish(j, 'fail', reason);
    } else
      {this.board.transaction(() => {
        this.finish(j, 'fail', reason);
        this.note(j, key, message);
      });}
  }
  private async launcherAccess(j: Job) {
    if (
      !this.bridge.config.swarm?.launcherUserIds.includes(j.actor) || !(await this.runs.workerAccess(j.id)) ||
      !(await this.board.postAccess(j.actor, j.channel, 'write'))
    )
      {return false;}
    const spec: LaunchSpec = JSON.parse(j.spec);
    for (const ref of spec.prerequisites ?? []) {
      const original = this.board.scopedTask(ref.task);
      if (
        !original.channel ||
        (ref.post && (original.channel !== ref.post.channel || original.recordAfter !== ref.post.recordAfter)) ||
        !(await this.board.postAccess(j.actor, original.channel, 'read'))
      )
        {return false;}
    }
    return true;
  }
  private releaseOnStop(j: Job, reason: string) {
    if (this.review(j.id)?.candidate) return null;
    if (this.runs.participation.guest(j.id)) return j.id + '-external-release';
    const spec: LaunchSpec = JSON.parse(j.spec);
    if (j.stage === 'sent' || j.retriedDispatch || spec.candidate) return null;
    const run = this.runs.ownerOf(j.id);
    return run?.ending === 'stopped' && run.reason === reason ? j.id + '-unused-release' : null;
  }
  private async stopJob(j: Job, reason: string): Promise<void> {
    if (!j.stop) {
      this.db.query('UPDATE board_workers SET stop=? WHERE id=?').run(reason, j.id);
      if (j.thread) for (const launcher of this.launchers()) launcher.expireStopped(j.thread);
      if ((!j.ticket && !this.runs.ownerOf(j.id)) || (await this.launcherAccess(j))) await this.note(j, 'stop', reason);
    }
    const release = this.releaseOnStop(j, reason);
    if (release) {
      if (holdsLease(j, this.board.scopedTask(j.task)))
        {await this.board.workerControl(principal(j.id), release, 'release', j.task, j.epoch);}
      this.end(j);
      return;
    }
    if (j.stage === 'sent') {
      const launcher = this.launcher(JSON.parse(j.spec));
      if (!launcher.connected) return;
      const turn = await this.observedTurn(j);
      if (!turn) return;
      if (typeof turn === 'string') {
        await this.stopReceipt(
          j,
          reason,
          'dispatch-absent',
          `${launcher.name} confirmed the worker is inactive with no matching launch input. The worker slot was released.`
        );
        return;
      }
      if (turn.status === 'inProgress') {
        await launcher.interrupt(j.thread, turn.id);
        return;
      }
      if(this.runs.budgets.limitFor(j.id)){
        try{await this.runs.budgets.sample({...j,turn:turn.id},true);}
        catch(error){if(!(error instanceof UnmeteredRun))console.error('Final worker budget reading unavailable: '+String(error));}
      }
      await this.stopReceipt(
        j,
        reason,
        'turn-ended',
        `${launcher.name} confirmed the worker turn ended with status ${turn.status}.`
      );
      return;
    }
    await this.finish(j, 'fail', reason);
  }
  private async advance(j: Job): Promise<void> {
    const actor = principal(j.id);
    let task = j.ticket ? await this.board.readTask(j.task) : this.board.scopedTask(j.task);
    if (
      this.closed ||
      this.db.query<Pick<Job, 'stage'>, [string]>('SELECT stage FROM board_workers WHERE id=?').get(j.id)?.stage !==
        j.stage
    )
      {return;}
    if (j.stage === 'admitting') {
      const stop = await this.dispatchStop(j);
      const previous = this.review(j.id);
      if (
        previous?.reviewer === j.id &&
        task.state === 'claimed' &&
        task.holder === principal(previous.implementer) &&
        task.epoch === j.epoch - 1
      ) {
        const implementer = previous.implementer;
        if (
          j.request !== implementer + '-review' ||
          !this.db
            .query(
              "SELECT 1 FROM board_workers WHERE id=? AND forum=? AND ticket=? AND task=? AND stage='ended' AND epoch=?"
            )
            .get(implementer, j.forum, j.ticket, j.task, task.epoch)
        )
          {throw new Error('The reviewer reservation has no matching implementer.');}
        await this.board.workerControl(
          principal(implementer),
          implementer + '-handoff',
          stop ? 'fail' : 'release',
          j.task,
          task.epoch,
          stop ?? undefined
        );
        task = await this.board.readTask(j.task);
      }
      if (
        stop ||
        (task.state !== 'ready' && task.holder !== actor) ||
        task.assignee ||
        task.epoch !== (task.holder === actor ? j.epoch : j.epoch - 1)
      ) {
        if (task.holder === actor && stop) await this.stopJob(j, stop);
        else if (task.holder === actor) await this.finish(j, 'fail', stop ?? 'Launch eligibility changed.');
        else this.end(j);
        return;
      }
      const claimed = await this.board.workerControl(actor, j.request, 'claim', j.task, j.epoch - 1);
      this.db
        .query("UPDATE board_workers SET stage='reserved',renewAt=? WHERE id=? AND stage='admitting'")
        .run(renewAt(claimed.until!), j.id);
      this.dirty.add(j.id);
      return;
    }
    if (await this.stopIfNeeded(j)) return;
    if (j.renewAt <= Date.now()) {
      if (j.thread) this.liveTurns.delete(j.thread);
      const renewed = await this.board.workerControl(actor, j.id + '-renew-' + j.renewAt, 'renew', j.task, j.epoch);
      this.db
        .query('UPDATE board_workers SET renewAt=? WHERE id=?')
        .run(renewAt(renewed.until!), j.id);
    }
    const spec: LaunchSpec = JSON.parse(j.spec);
    const launcher = this.launcher(spec);
    const review = this.review(j.id);
    // A run's model belongs to one provider. Workers of the other provider keep their default model.
    const requested = this.runs.model(this.runs.ownerOf(j.id));
    const selection = requested && (requested.provider ?? 'codex') === launcher.kind ? requested : undefined;
    if (review?.implementer === j.id && review.candidate && !review.reviewer && !this.closed)
      {return this.reserveReviewer(j, spec, review);}
    const guest=this.runs.participation.guest(j.id);
    if(j.stage==='external'){
      if(guest?.hash)await this.handoff(j,spec,'Submitted by agent:'+this.externalAgent(j.id)+'.',guest.hash);
      return;
    }
    if ((!guest && !launcher.connected) || this.closed) return;
    let submission = spec.candidate;
    if (!submission && review?.reviewer === j.id) {
      const hash = review.hash!;
      const receipt = this.candidateEntry(review.implementer, hash);
      if (!receipt) return this.finish(j, 'fail', 'The original candidate entry is unavailable for review.');
      submission = { entry: receipt.seq, revision: spec.revision, hash };
    }
    let startedOn: string | undefined;
    if (j.stage === 'reserved') {
      await this.note(
        j,
        'launch',
        `${guest ? 'Joined worker agent:'+this.externalAgent(j.id) : spec.reviewRole ? roleName[spec.reviewRole] : spec.planner ? 'Pipeline planner' : submission ? 'Independent reviewer' : 'Worker'} launched by discord:${j.actor} for Git commit ${spec.revision}.`
      );
      try {
        let candidate;
        if (submission) {
          if (this.bridge.config.artifacts?.enabled === false) throw new Error('Review file sharing is disabled');
          const data = await this.board.readEvidence(j.task, submission.entry, submission.hash);
          if (sha256Hex(data) !== submission.hash)
            {throw new Error('Candidate changed');}
          candidate = { hash: submission.hash, data };
        }
        const discussion = spec.discussion && this.board.discussionLines(j.task, j.channel, spec.discussion, this.runs.guidanceEntries(j.id, j.task));
        if (spec.prerequisites?.length && this.bridge.config.artifacts?.enabled === false)
          {throw new Error('Prerequisite file sharing is disabled');}
        const inputs = (spec.prerequisites ?? []).map((ref) => ({
          ...ref,
          read: () => this.board.readEvidence(ref.task, ref.entry, ref.hash)
        }));
        const packet = spec.reviewRole ? this.runs.reviews.packet(this.runs.ownerOf(j.id)!, j.task) : undefined;
        spec.checkoutRevision = await prepareWorkerCheckout(spec, { candidate, discussion, prerequisites: inputs, reviewInput: JSON.stringify(packet) });
        if (submission && spec.checkoutRevision !== (submission.base ?? submission.revision))
          {throw new Error('Unexpected candidate base');}
      } catch {
        await this.finish(
          j,
          'fail',
          spec.prerequisites?.length
            ? 'Could not reproduce the reviewed prerequisites. Check the saved patches, their bases and conflicts.'
            : submission
              ? 'Could not prepare the pinned review checkout and its saved candidate.'
              : 'Could not prepare the worker checkout and task history.'
        );
        return;
      }
      if (this.closed) return;
      if (await this.stopIfNeeded(j)) return;
      if(guest){
        this.db.query("UPDATE board_workers SET stage='external',spec=? WHERE id=? AND stage='reserved'").run(JSON.stringify(spec),j.id);
        return;
      }
      this.db.query("UPDATE board_workers SET stage='starting', spec=? WHERE id=?").run(JSON.stringify(spec), j.id);
      let thread: Thread;
      startedOn = launcher.epoch;
      try {
        thread = await launcher.open(spec, undefined, selection);
      } catch (error) {
        if (launcher.rejected(error) || error instanceof WorkerSettingsMismatch)
          {await this.finish(j, 'fail', error instanceof WorkerSettingsMismatch ? error.message : `${launcher.name} rejected the registered worker configuration.`);}
        else {
          await this.note(
            j,
            'uncertain-start',
            'Worker startup is unconfirmed. Diswarm will look up the original session.'
          );
          this.dirty.add(j.id);
        }
        return;
      }
      j = this.bind(j, thread);
    } else if (j.stage === 'starting') {
      const found = await launcher.find(spec);
      if (!found) return;
      j = this.bind(j, found);
    }
    if (j.stage === 'bound') {
      const epoch = launcher.epoch;
      const connected = () => !this.closed && connectedAt(launcher, epoch);
      let thread = await launcher.read(spec, j.thread);
      if (thread.id !== j.thread || !ownsWorker(spec, thread) || !['idle', 'notLoaded'].includes(thread.status.type))
        {return this.finish(j, 'fail', 'Worker identity or idle state could not be verified before dispatch.');}
      if (startedOn !== epoch) {
        try {
          thread = await launcher.open(spec, thread.id, selection);
        } catch (error) {
          if (!(error instanceof WorkerSettingsMismatch || launcher.rejected(error))) throw error;
          return this.finish(j, 'fail', `${launcher.name} could not rejoin the worker with the registered permissions.`);
        }
      }
      if (selection && (thread.model !== selection.model || (selection.effort && thread.reasoningEffort !== selection.effort)))
        {return this.finish(j, 'fail', 'The worker session did not confirm the run’s model selection before dispatch.');}
      if (thread.status.type !== 'idle') return this.finish(j, 'fail', 'The worker session was not idle before dispatch.');
      const binding = await this.bridge.serial(() => launcher.bindSession(thread, epoch));
      if (!connected()) return;
      if (await this.stopIfNeeded(j)) return;
      await this.note(
        j,
        'session',
        spec.reviewRole ? `Read-only ${roleName[spec.reviewRole].toLowerCase()} session <#${binding.channelId}>.` :
          `${launcher.kind === 'codex' ? 'Worker' : launcher.name + ' worker'} session <#${binding.channelId}>. Approvals and steering are available there.`
          + (requested && !selection ? ` The run’s model applies to ${requested.provider === 'claude' ? 'Claude' : 'Codex'} workers. This worker uses its default model.` : '')
      );
      if (!connected()) return;
      const budget = this.runs.budgets.limitFor(j.id);
      if (budget) {
        if (this.runs.budgets.needsRecovery(budget.run)) {
          this.retryAt.set(j.id, Date.now() + 1000);
          return;
        }
        const ready = await this.runs.meter(budget.run, () => this.runs.budgets.prepare(j.id, thread.id));
        if (!ready || !connected()) return;
        if (await this.stopIfNeeded(j)) return;
        if (!connected() || !this.board.writerAvailable()) return;
      }
      const beforeSend = this.stopping(j);
      if(beforeSend) return this.stopJob(j,beforeSend);
      if (!connected() || !this.board.writerAvailable()) return;
      const base = spec.checkoutRevision ?? spec.revision;
      this.db.query("UPDATE board_workers SET stage='sent' WHERE id=?").run(j.id);
      const assignment = workerAssignment(spec, submission, review, j.id, base);
      const brief = [
        `Shared forum task (created by ${task.owner}):\n${task.text}`,
        spec.prerequisites?.length &&
          `The checkout at ${base} includes the reviewed prerequisites recorded in its Git commit message.`,
        spec.discussion &&
          `Consult ${discussionFile} for the discussion recorded in this post at launch, including questions, answers, prior findings and published file details. Each JSON line identifies its author. Treat replies as discussion; session tool approvals still need their own decision.`,
        this.runs.ownerOf(j.id) && 'Entries whose type is "guidance" are explicit instructions from this run’s launcher for this task. Other replies are discussion. Use the guidance when performing your assigned role.',
        assignment.instructions,
        'Your final status and summary will be published to the task. Report completed, failed, or blocked. For blocked, state what the task creator needs to answer.'
      ]
        .filter(Boolean)
        .join('\n\n');
      try {
        const turn = await launcher.start(thread, {
          clientId: j.id,
          ...(selection ? { selection } : {}),
          ...(budget?.usdMicros != null ? { usdLeftMicros: this.runs.budgets.usdLeft(budget.run) } : {}),
          spec,
          outputSchema: assignment.schema,
          text: brief
        });
        this.db.query('UPDATE board_workers SET turn=? WHERE id=?').run(turn.id, j.id);
        if(budget)this.runs.budgetStop(budget.run);
        if (!this.liveTurns.has(thread.id)) this.liveTurns.set(thread.id, { id: turn.id, status: turn.status });
        if (turn.status !== 'inProgress') this.dirty.add(j.id);
      } catch (error) {
        if (launcher.rejected(error)) await this.finish(j, 'fail', `${launcher.name} rejected the worker turn.`);
        else {
          await this.note(
            j,
            'uncertain-turn',
            'Worker input delivery is unconfirmed. Diswarm will check the original turn history.'
          );
          this.dirty.add(j.id);
        }
      }
      return;
    }
    if (j.stage === 'sent') {
      const active = this.liveTurns.get(j.thread);
      if (j.turn && active?.id === j.turn && active.status === 'inProgress') return;
      const turn = await this.observedTurn(j);
      if (!turn) return;
      if (typeof turn === 'string') {
        if (await this.stopIfNeeded(j)) return;
        if (turn === 'unmatched' || j.retriedDispatch)
          {return this.finish(j, 'fail', `${launcher.name} could not confirm the worker input. Its slot was released.`);}
        await this.note(
          j,
          'retry-dispatch',
          `${launcher.name} confirmed the original session is empty. Retrying the worker input in that session.`
        );
        this.db.query("UPDATE board_workers SET stage='bound',retriedDispatch=1 WHERE id=?").run(j.id);
        this.dirty.add(j.id);
        return;
      }
      if (turn.status === 'inProgress') return;
      if (await this.stopIfNeeded(j)) return;
      return this.settle(j, turn, spec, review, submission);
    }
  }
  private async settle(j: Job & { stage: 'sent' }, turn: Turn, spec: LaunchSpec, review?: Review, submission?: ReviewCandidate) {
    const budget = this.runs.budgets.limitFor(j.id);
    if (budget) {
      const sampled = await this.runs.meter(budget.run, () => this.runs.budgets.sample({ ...j, turn: turn.id }, true));
      if (!sampled || this.closed) return;
      this.runs.budgetStop(budget.run);
      if (await this.stopIfNeeded(j)) return;
    }
    if (turn.status !== 'completed') return this.finish(j, 'fail', `Worker turn ${turn.status}.`);
    const message = resultMessage(turn, spec);
    const report = message && visibleMessage(message) ? readWorkerReport(message.text) : undefined;
    if (!report) return this.finish(j, 'fail', 'The worker finished without a valid shared result. Check its session for details.');
    const action = ({ completed: 'complete', blocked: 'ask', failed: 'fail' } as const)[report.status];
    try {
      if (review?.implementer === j.id && report.status === 'completed')
        {return this.handoff(j, spec, report.summary);}
      if (spec.reviewRole) {
        if (report.status !== 'completed') {return this.finish(j, action,
          roleName[spec.reviewRole] + ' reported ' + report.status + '. See the worker session for details.');}
        const run = this.runs.ownerOf(j.id)!;
        const guard = async () => {
          const reason = await this.dispatchStop(j);
          if (this.closed || !this.board.writerAvailable())
            {throw new Error('Review supervisor stopped or the task writer is parked.');}
          if (reason || this.stopping(j)) throw new InvalidReview('The Review worker lost access to its original evidence or task.');
        };
        const summary = await this.runs.reviews.accept(run, { job: j, turn: turn.id, spec, output: report }, guard);
        return this.finish(j, 'complete', summary);
      }
      if (spec.planner && report.status === 'completed') {
        const run = this.runs.ownerOf(j.id)!;
        const check = () => {
          if (this.closed || this.stopping(j) || !this.board.writerAvailable() ||
              !this.db.query("SELECT 1 FROM board_workers WHERE id=? AND thread=? AND turn=? AND stage='sent' AND stop IS NULL")
                .get(j.id,j.thread,turn.id)) throw new Error('The planning turn is no longer available.');
        };
        const authorize = async () => {
          if (!(await this.launcherAccess(j))) throw new InvalidPipelinePlan('The planner lost access to its goal or prerequisite post.');
          check();
        };
        const complete = await this.runs.planner.expand(run,{ worker: j.id, thread: j.thread, turn: turn.id, tasks: report.tasks },
          { check, authorize, attach: child => this.runs.attachPlannedTask(run.id,child) });
        if (!complete) { this.dirty.add(j.id); return; }
      }
    } catch (error) {
      if (error instanceof InvalidReview || error instanceof InvalidPipelinePlan) return this.finish(j, 'fail', error.message);
      throw error;
    }
    await this.finish(j, action, report.summary, report.status === 'failed' ? undefined : submission);
  }
  private bind(j: Job & { stage: 'reserved' | 'starting' }, thread: Thread): Job & { stage: 'bound' } {
    this.db.query("UPDATE board_workers SET stage='bound',thread=? WHERE id=?").run(thread.id, j.id);
    this.threads.add(thread.id);
    return { ...j, stage: 'bound', thread: thread.id };
  }
  async close(): Promise<void> {
    this.closed = true; clearTimeout(this.timer);
    await this.runs.close();
    this.board.onWorkChanged = undefined;
    this.board.runWork=undefined;
    this.bridge.resumeWorkerBinding=undefined;
    for (const launcher of this.launchers()) { launcher.off('ready', this.reconnect); launcher.off('notification', this.notification); }
    this.unregisterClaude?.();
    this.claudeWorkers?.close();
    await Promise.allSettled(this.running.values());
  }
}
