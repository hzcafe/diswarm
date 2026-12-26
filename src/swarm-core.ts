import { addColumns } from './sqlite-columns.js';
import { SwarmRuns } from './swarm-runs.js';
import type { PipelineForum } from './pipeline-planner.js';
import type { BoardService } from './board-service.js';
import type { ReviewCandidate, Task } from './board.js';
import type { Bridge } from './bridge.js';
import { swarmForLauncher, type SwarmConfig } from './config.js';
import { workerSpec, type WorkerSpec } from './swarm-provider.js';
import type { Thread, Turn } from './types.js';
import { codexWorkers, type WorkerLauncher } from './worker-launcher.js';
import { ClaudeWorkers, claudeWorkerSdk, type ClaudeWorkerSdk } from './claude-workers.js';
import type { LaunchRunWorker } from './swarm-run-model.js';
import { holdsLease, launchSpec, leaseEnd, principal, renewAt, type Job, type JobAt, type JobFields, type LaunchSpec, type Review } from './swarm-job.js';
import { insertAdmitting, insertReserved, stageWrites, type JobRow } from './swarm-job-stages.js';

/** What the swarm supervisor supplies to its shared state. */
export interface SwarmHooks {
  launch: LaunchRunWorker;
  wake: (thread?: string) => void;
  eligible: (worker: string) => Promise<boolean>;
  forumPublisher?: PipelineForum;
  workerSdk?: ClaudeWorkerSdk;
}
export type WorkerAction = 'complete' | 'fail' | 'ask';

const workerTables = `CREATE TABLE IF NOT EXISTS board_workers(id TEXT PRIMARY KEY, request TEXT NOT NULL, forum TEXT NOT NULL,
      task TEXT NOT NULL, epoch INTEGER NOT NULL, actor TEXT NOT NULL, channel TEXT NOT NULL, spec TEXT NOT NULL, deadline INTEGER NOT NULL,
      renewAt INTEGER NOT NULL, stage TEXT NOT NULL, thread TEXT, turn TEXT, stop TEXT, UNIQUE(forum,request));
      CREATE INDEX IF NOT EXISTS board_workers_open ON board_workers(forum,stage);
      CREATE INDEX IF NOT EXISTS board_workers_thread ON board_workers(thread) WHERE thread IS NOT NULL;
      CREATE TABLE IF NOT EXISTS board_worker_reviews(implementer TEXT PRIMARY KEY, reviewer TEXT UNIQUE, hash TEXT);`;

/** The worker fields a launch spec adds to the registered worker settings. */
function registeredSpec(launch: LaunchSpec): WorkerSpec {
  const { discussion: _discussion, candidate: _candidate, reviewInMetadata: _metadata, prerequisites: _prerequisites,
    checkoutRevision: _checkout, planner: _planner, reviewRole: _role, reviewFormat: _format, ...spec } = launch;
  return spec;
}
const sameSettings = (config: SwarmConfig, j: Job, launch: LaunchSpec) =>
  JSON.stringify(workerSpec(config, j.id, Boolean(launch.reviewRole))) === JSON.stringify(registeredSpec(launch));

/** The worker tables, the providers that run workers, and the job bookkeeping every stage shares. */
export class SwarmCore {
  readonly runs: SwarmRuns;
  readonly dirty = new Set<string>();
  readonly retryAt = new Map<string,number>();
  threads = new Set<string>();
  readonly liveTurns = new Map<string, Pick<Turn, 'id' | 'status'>>();
  closed = false;
  readonly codexWorkers: WorkerLauncher;
  readonly claudeWorkers?: ClaudeWorkers;
  readonly unregisterClaude?: () => void;
  readonly wake: (thread?: string) => void;
  constructor(readonly bridge: Bridge, readonly board: BoardService, hooks: SwarmHooks) {
    this.wake = hooks.wake;
    this.db.exec(workerTables);
    addColumns(this.db, 'board_workers', { retriedDispatch: 'INTEGER NOT NULL DEFAULT 0', ticket: 'TEXT' });
    addColumns(this.db, 'board_worker_reviews', { candidate: 'TEXT' });
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS board_workers_admitting ON board_workers(forum,ticket,task) WHERE stage='admitting'");
    this.runs = new SwarmRuns({ bridge, board, launch: hooks.launch, wakeWorkers: () => this.wake(), workerEligible: hooks.eligible,
      forumPublisher: hooks.forumPublisher, providers: { of: thread => this.launcherOf(thread), all: () => this.launchers() } });
    this.codexWorkers = codexWorkers(bridge);
    const sdk = bridge.config.harnesses?.claudeSdk;
    if ((bridge.config.swarm?.reviewProvider === 'claude' || bridge.config.swarm?.implementerProvider === 'claude') && sdk) {
      this.claudeWorkers = new ClaudeWorkers(bridge, hooks.workerSdk ?? claudeWorkerSdk(sdk), (thread, turn) => bridge.workerApprovalStopped?.(thread, turn) ?? false);
      this.unregisterClaude = bridge.runtimes.register(this.claudeWorkers.harness);
    }
  }
  get db() { return this.bridge.store.db; }
  get forum() { return this.board.tasks.forum; }
  // A method call, so a check after an await reads the flag again.
  isClosed() { return this.closed; }
  launchers(): WorkerLauncher[] { return [this.codexWorkers, ...this.claudeWorkers ? [this.claudeWorkers] : []]; }
  /** The provider that runs this worker. Only read-only Review workers can run on Claude. */
  launcher(spec: WorkerSpec): WorkerLauncher {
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
  jobs(): Job[] {
    return this.db.query<Job, [string]>("SELECT * FROM board_workers WHERE forum=? AND stage!='ended'").all(this.forum);
  }
  job(id: string) {
    return this.db.query<Job,string[]>('SELECT * FROM board_workers WHERE forum=? AND id=?').get(this.forum, id);
  }
  review(id: string): Review | undefined {
    return this.db.query<Review, [string, string]>('SELECT * FROM board_worker_reviews WHERE implementer=? OR reviewer=?').get(id, id) ?? undefined;
  }
  candidateEntry(implementer: string, hash: string | null) {
    const saved = this.board.tasks.savedResponse({ actor: principal(implementer), request: implementer + '-candidate' }, { hash });
    const entry: { seq: number } | undefined = saved === undefined ? undefined : JSON.parse(saved);
    return entry;
  }
  /** The run a run worker belongs to. */
  ownerRun(j: Pick<Job, 'id'>) {
    const run = this.runs.ownerOf(j.id);
    if (!run) throw new Error('The worker no longer belongs to a run.');
    return run;
  }
  externalAgent(worker: string) {
    const row = this.db.query<{agent:string},string[]>('SELECT i.agent FROM board_run_guests g JOIN board_run_invites i ON i.id=g.invitation WHERE g.worker=?').get(worker);
    if (!row) throw new Error('The joined worker has no invitation.');
    return row.agent;
  }
  reserve(spec: LaunchSpec, job: JobFields, request: string, predecessor?: string): void {
    const fields: JobRow = [spec.id, request, this.forum, job.task, job.actor, job.channel, JSON.stringify(spec), job.deadline];
    if (job.ticket) {
      insertAdmitting(this.db, fields, job.epoch + 1, job.ticket);
      return;
    }
    this.board.reserveWorker({ actor: principal(spec.id), request, id: job.task, epoch: job.epoch, record: claim => {
      insertReserved(this.db, fields, claim.epoch, renewAt(leaseEnd(claim)));
    }, predecessor });
  }
  end(j: Job): void {
    this.retryAt.delete(j.id);
    stageWrites.ended(this.db, j.id);
    this.runs.wake();
    if (j.thread) { this.liveTurns.delete(j.thread); this.threads.delete(j.thread); }
  }
  bind(j: JobAt<'reserved' | 'starting'>, thread: Thread): JobAt<'bound'> {
    stageWrites.bound(this.db, j.id, thread.id);
    this.threads.add(thread.id);
    return { ...j, stage: 'bound', thread: thread.id };
  }
  note(j: Job, key: string, text: string): Promise<unknown> | undefined {
    const current = this.board.scopedTask(j.task); const spec = launchSpec(j);
    if (current.channel !== j.channel || (spec.discussion && current.recordAfter !== spec.discussion.recordAfter)) return undefined;
    const actor = principal(j.id);
    const request = j.id + '-' + key;
    const input = { key, run: j.id };
    if (j.ticket) return this.board.postWorker({ actor, request, input, id: j.task, text, files: async () => [] });
    this.board.post({ actor, request, input, id: j.task, entry: { text } });
    return undefined;
  }
  private jobStopping(j: Job, task: Task, launch: LaunchSpec): string | null {
    if (launch.candidate && launch.candidate.revision !== launch.revision) return 'Review candidate requires a different Git revision.';
    if (j.deadline <= Date.now()) return 'Worker reached its time limit.';
    if (j.stage !== 'admitting' && !holdsLease(j, task)) return 'Worker no longer holds this task.';
    if (task.channel !== j.channel || (launch.discussion && task.recordAfter !== launch.discussion.recordAfter))
      {return 'Task was detached from its launch post.';}
    return null;
  }
  stopping(j: Job): string | null {
    const config = swarmForLauncher(this.bridge.config, j.actor);
    const task = this.board.scopedTask(j.task);
    const launch = launchSpec(j);
    if (j.stop) return j.stop;
    const stoppedRun = this.runs.stopping(j.id, task);
    if (stoppedRun) return stoppedRun;
    if (!config || !sameSettings(config, j, launch)) return 'Worker launch permission or repository configuration changed.';
    return this.jobStopping(j, task, launch);
  }
  finish(j: Job, action: WorkerAction, text: string, review?: ReviewCandidate): Promise<void> | undefined {
    const task = this.board.scopedTask(j.task);
    if (j.ticket) {
      if (!holdsLease(j, task)) {
        this.end(j);
        return undefined;
      }
      return this.board.workerControl({ actor: principal(j.id), request: j.id + '-outcome', action, id: j.task, epoch: j.epoch, result: text, review })
        .then(() => this.end(j));
    }
    this.board.transaction(() => {
      if (holdsLease(j, task))
        {this.board.work({ actor: principal(j.id), request: j.id + '-outcome', action, id: j.task, epoch: j.epoch, result: text, review });}
      this.end(j);
    });
    return undefined;
  }
}
