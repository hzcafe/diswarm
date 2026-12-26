import type { SwarmRuns } from './swarm-runs.js';
import { UnconfirmedPlanPost, type PipelineForum } from './pipeline-planner.js';
import type { BoardService } from './board-service.js';
import type { Bridge } from './bridge.js';
import { readThread } from './codex.js';
import { openWorkerSession, ownsWorker } from './swarm-provider.js';
import type { Binding, RpcNotification } from './types.js';
import type { ClaudeWorkerSdk } from './claude-workers.js';
import type { WorkerLaunch } from './swarm-run-model.js';
import { SwarmCore } from './swarm-core.js';
import { WorkerStops } from './swarm-stop.js';
import { WorkerHandoffs } from './swarm-handoff.js';
import { WorkerLaunches } from './swarm-launch.js';
import { WorkerDispatch } from './swarm-dispatch.js';
import { WorkerResults } from './swarm-settle.js';
import { WorkerAdvance } from './swarm-advance.js';
import { launchSpec, type Job } from './swarm-job.js';

export type { WorkerSession } from './swarm-job.js';
export { jobStages } from './swarm-job-stages.js';

type Params = RpcNotification['params'];

function tokenUsage(core: SwarmCore, params: Params) {
  if (core.closed || !core.board.writerAvailable()) return;
  const run = core.runs.budgets.observe(params?.threadId, params?.turnId, params?.tokenUsage?.total?.totalTokens);
  if (run) core.runs.budgetStop(run);
}

// The client ID of a worker's own input names its job, so the turn it started is recorded on the job.
function matchedInput(core: SwarmCore, thread: string, params: NonNullable<Params>) {
  const { item, turnId } = params;
  if (typeof item.clientId !== 'string' || typeof turnId !== 'string') return false;
  return !!core.db.query("UPDATE board_workers SET turn=? WHERE id=? AND thread=? AND stage='sent' AND turn IS NULL")
    .run(turnId, item.clientId, thread).changes;
}

function itemCompleted(core: SwarmCore, thread: string, params: Params) {
  const item = params?.item;
  if (!params || !item) return;
  if (item.type === 'userMessage') {
    if (matchedInput(core, thread, params)) core.wake(thread);
  } else if (item.type === 'agentMessage' && item.phase !== 'commentary') core.wake(thread);
}

type ThreadEvent = (core: SwarmCore, thread: string, params: Params) => void;
const turnEvent: ThreadEvent = (core, thread, params) => {
  core.liveTurns.set(thread, { id: params?.turn.id, status: params?.turn.status });
  core.wake(thread);
};
const threadEvents: Partial<Record<string, ThreadEvent>> = {
  'turn/completed': turnEvent,
  'turn/started': turnEvent,
  'thread/status/changed': (core, thread, params) => {
    if (params?.status?.type !== 'active') core.liveTurns.delete(thread);
    core.wake(thread);
  },
  'item/completed': itemCompleted,
};

function workerNotification(core: SwarmCore, p: RpcNotification) {
  const thread = p.params?.threadId;
  if (p.method === 'thread/tokenUsage/updated') {
    tokenUsage(core, p.params);
    return;
  }
  if (!core.threads.has(thread)) return;
  threadEvents[p.method]?.(core, thread, p.params);
}

async function resumeWorker(core: SwarmCore, binding: Binding) {
  const worker = core.db.query<{ id:string; spec:string },string[]>(
    'SELECT id,spec FROM board_workers WHERE forum=? AND thread=?'
  ).get(core.forum, binding.threadId);
  if (!worker) return undefined;
  const spec = launchSpec(worker);
  const thread = await readThread(core.bridge.codex, binding.threadId);
  if (spec.id !== worker.id || spec.cwd !== binding.cwd || !ownsWorker(spec,thread))
    {throw new Error('The stored worker identity differs from the linked session.');}
  return openWorkerSession(core.bridge.codex, spec, binding.threadId);
}

function approvalStopped(core: SwarmCore, threadId: string, turnId?: string) {
  const job = core.db.query<Job, [string, string]>('SELECT * FROM board_workers WHERE forum=? AND thread=?').get(core.forum, threadId);
  if (!job) return false;
  if (turnId && job.turn && turnId !== job.turn) return false;
  if (job.stage === 'ended') return Boolean(turnId && turnId === job.turn);
  return core.stopping(job) !== null;
}

/** The swarm supervisor: worker jobs on the task board, reconciled against their provider sessions. */
export class Swarm {
  readonly runs: SwarmRuns;
  private readonly core: SwarmCore;
  private readonly stops: WorkerStops;
  private readonly launches: WorkerLaunches;
  private readonly advancer: WorkerAdvance;
  private readonly running = new Map<string, Promise<void>>();
  private timer?: ReturnType<typeof setTimeout>;
  private readonly boardChange = () => this.wake();
  private readonly reconnect = () => { this.core.liveTurns.clear(); this.wake(); };
  private readonly notification = (p: RpcNotification) => workerNotification(this.core, p);
  constructor(private readonly bridge: Bridge, private readonly board: BoardService, forumPublisher?: PipelineForum, workerSdk?: ClaudeWorkerSdk) {
    this.core = new SwarmCore(bridge, board, {
      launch: launch => this.launch(launch),
      wake: thread => this.wake(thread),
      eligible: async worker => {
        const job = this.core.job(worker);
        return !!job && job.stage==='sent' && !(await this.stops.dispatchStop(job));
      },
      forumPublisher,
      workerSdk,
    });
    this.runs = this.core.runs;
    this.stops = new WorkerStops(this.core);
    this.launches = new WorkerLaunches(this.core);
    const handoffs = new WorkerHandoffs(this.core, this.stops);
    this.advancer = new WorkerAdvance(this.core, {
      stops: this.stops, handoffs, dispatch: new WorkerDispatch(this.core, this.stops),
      results: new WorkerResults(this.core, this.stops, handoffs),
    });
    board.onWorkChanged = this.boardChange;
    bridge.resumeWorkerBinding = binding => resumeWorker(this.core, binding);
    bridge.workerApprovalStopped = (threadId, turnId) => approvalStopped(this.core, threadId, turnId);
    board.runWork=(token,args)=>this.runs.participation.command(token,args);
    for (const launcher of this.core.launchers()) {
      launcher.on('ready', this.reconnect);
      launcher.on('notification', this.notification);
    }
    // Codex worker turns outlive the bridge in the daemon. Claude's are picked up again here.
    void this.core.claudeWorkers?.recover().catch((error: unknown) => console.error('Claude worker recovery: ' + String(error)));
    this.wake();
  }
  /** The provider that runs the worker session with this thread ID. */
  launcherOf(threadId: string) {
    return this.core.launcherOf(threadId);
  }
  launch(request: WorkerLaunch): void | Promise<void> {
    return this.launches.launch(request);
  }
  private wake(thread?: string): void {
    const { core } = this;
    if (core.closed) return;
    this.runs.wake();
    const jobs = core.jobs();
    core.threads = new Set(jobs.flatMap(j => j.thread ? [j.thread] : []));
    for (const j of jobs) {
      if (thread && thread !== j.thread) continue;
      this.queue(j);
    }
    this.schedule();
  }
  private queue(j: Job): void {
    const { core } = this;
    if ((core.retryAt.get(j.id) ?? 0) > Date.now() &&
        (j.stop || (j.deadline > Date.now() && !this.runs.stopping(j.id)))) return;
    core.retryAt.delete(j.id);
    if (this.running.has(j.id)) {
      core.dirty.add(j.id);
      return;
    }
    const work = Promise.resolve()
      .then(() => this.advancer.advance(j))
      .catch((error: unknown) => {
        core.retryAt.set(j.id, Date.now() + (error instanceof UnconfirmedPlanPost ? 30000 : 1000));
        console.error('Swarm reconciliation:', j.id, error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        this.running.delete(j.id);
        if (core.dirty.delete(j.id) && !core.closed) {
          const current = core.db
            .query<Job, [string]>("SELECT * FROM board_workers WHERE id=? AND stage!='ended'")
            .get(j.id);
          if (current) this.queue(current);
        }
        this.schedule();
      });
    this.running.set(j.id, work);
  }
  private schedule(): void {
    const { core } = this;
    clearTimeout(this.timer);
    if (core.closed) return;
    let next = Infinity;
    for (const j of core.jobs()) {
      const retry = core.retryAt.get(j.id);
      if (retry) next = Math.min(next, retry);
      const guest=this.runs.participation.guest(j.id);
      if(guest && guest.heartbeat>Date.now())next=Math.min(next,guest.heartbeat);
      if (j.deadline > Date.now()) next = Math.min(next, j.deadline);
      if (j.renewAt > Date.now()) next = Math.min(next, j.renewAt);
    }
    if (Number.isFinite(next)) this.timer = setTimeout(() => this.wake(), Math.max(1, next - Date.now()));
  }
  async close(): Promise<void> {
    const { core } = this;
    core.closed = true; clearTimeout(this.timer);
    await this.runs.close();
    this.board.onWorkChanged = undefined;
    this.board.runWork=undefined;
    this.bridge.resumeWorkerBinding=undefined;
    for (const launcher of core.launchers()) { launcher.off('ready', this.reconnect); launcher.off('notification', this.notification); }
    core.unregisterClaude?.();
    core.claudeWorkers?.close();
    await Promise.allSettled(this.running.values());
  }
}
