import { RunBudgets, UnmeteredRun } from './run-budgets.js';
import type { Bridge } from './bridge.js';
import type { BoardService } from './board-service.js';
import { RunParticipation } from './run-participation.js';
import { InvalidPipelinePlan, PipelinePlanner, type PipelineForum } from './pipeline-planner.js';
import { ReviewScenario } from './review-scenario.js';
import { RunSteerHistory } from './run-steering.js';
import { codexWorkers } from './worker-launcher.js';
import { taskEnded, type Task } from './board.js';
import { swarmForLauncher, swarmLaunchVersion } from './config.js';
import type { WorkerModel } from './models.js';
import { runCard } from './swarm-run-card.js';
import {
  denied, guidanceReceipts, runTables, transitions,
  type LaunchRunWorker, type Run, type RunChange, type RunMember, type StopOutcome, type Work, type WorkerProviders
} from './swarm-run-model.js';

export interface SwarmRunsOptions {
  bridge: Bridge;
  board: BoardService;
  launch: LaunchRunWorker;
  wakeWorkers: () => void;
  workerEligible?: (id: string) => Promise<boolean>;
  forumPublisher?: PipelineForum;
  providers?: WorkerProviders;
}

/** A task with the forum post it was recorded in. */
type PostedTask = Task & { channel: string; recordAfter: string };
const posted = (t: Task): t is PostedTask => !!t.channel && !!t.recordAfter;
function postOf(t: Task): PostedTask {
  if (!posted(t)) throw new Error('A planned task has no forum post.');
  return t;
}

/** The run tables, their supervisors and the checks every run operation shares. */
export class RunCore {
  readonly bridge: Bridge;
  readonly board: BoardService;
  readonly launch: LaunchRunWorker;
  readonly wakeWorkers: () => void;
  readonly workerEligible: (id: string) => Promise<boolean>;
  readonly providers: WorkerProviders;
  readonly budgets: RunBudgets;
  readonly participation: RunParticipation;
  readonly reviews: ReviewScenario;
  readonly planner: PipelinePlanner;
  readonly history: RunSteerHistory;
  closed = false;
  constructor(options: SwarmRunsOptions, readonly wake: () => void) {
    const { bridge, board } = options;
    this.bridge = bridge;
    this.board = board;
    this.launch = options.launch;
    this.wakeWorkers = options.wakeWorkers;
    this.workerEligible = options.workerEligible ?? (async () => false);
    this.providers = options.providers ?? { of: () => codexWorkers(bridge), all: () => [codexWorkers(bridge)] };
    this.db.exec(runTables);
    this.budgets = new RunBudgets(this.db, thread => this.providers.of(thread).meter, this.forum);
    this.planner = new PipelinePlanner(this.db, board, options.forumPublisher);
    this.reviews = new ReviewScenario(this.db, board);
    this.participation = new RunParticipation(bridge, board, this.launch, () => {
      this.wake();
      this.wakeWorkers();
    });
    this.history = new RunSteerHistory(bridge.store, board);
  }
  // A method call, so a check after an await reads the flag again.
  isClosed() {
    return this.closed;
  }
  get db() {
    return this.bridge.store.db;
  }
  get forum() {
    return this.board.tasks.forum;
  }
  get(id: string) {
    return this.db.query<Run, string[]>('SELECT * FROM board_runs WHERE forum=? AND id=?').get(this.forum, id);
  }
  /** A run this process just read or wrote, so it is still there. */
  current(id: string): Run {
    const run = this.get(id);
    if (!run) throw new Error('The run record is missing.');
    return run;
  }
  work(id: string) {
    return this.db.query<Work, string[]>('SELECT * FROM board_run_tasks WHERE run=? ORDER BY position').all(id);
  }
  count(id: string) {
    return this.db
      .query<
        { n: number },
        string[]
      >("SELECT COUNT(*) AS n FROM board_run_workers l JOIN board_workers w ON w.id=l.worker WHERE l.run=? AND w.stage<>'ended'")
      .get(id)?.n ?? 0;
  }
  allowed(actor: string) {
    return !!swarmForLauncher(this.bridge.config, actor);
  }
  settingsMatch(run: Run) {
    const config = this.bridge.config.swarm;
    return !!config && swarmLaunchVersion(config) === run.version;
  }
  /**
   * The models a run can ask for, from every provider that runs its workers. A Claude model's
   * value carries a `claude:` prefix, so one option names both the provider and the model.
   */
  async workerModels() {
    const lists = await Promise.allSettled(
      this.providers.all().filter((p) => p.connected).map(async (p) =>
        (await p.models()).map((m) => ({
          launcher: p,
          provider: p.kind,
          model: m.model,
          efforts: m.efforts,
          value: p.kind === 'codex' ? m.model : p.kind + ':' + m.model,
          name: p.kind === 'codex' ? m.name : p.name + ' · ' + m.name
        }))
      )
    );
    const models = lists.flatMap((l) => (l.status === 'fulfilled' ? l.value : []));
    const failure = lists.find(list => list.status === 'rejected');
    if (!models.length && failure) throw failure.reason;
    return models;
  }
  model(run: Run | null): WorkerModel | undefined {
    return run ? JSON.parse(run.input).workerModel : undefined;
  }
  assertWritable() {
    if (!this.board.writerAvailable())
      {throw new Error('The task writer is parked.');}
  }
  private mayView(r: Run, member: string, channel: string) {
    return channel === r.channel && this.bridge.config.allowedUserIds.includes(member);
  }
  async access(r: Run, member: string, channel: string, manage = false) {
    if (manage) this.assertWritable();
    if (!this.mayView(r, member, channel) || (manage && (!this.allowed(member) || r.actor !== member))) throw denied();
    if (!(await this.board.postAccess(member, channel, manage ? 'write' : 'read')) || !this.board.boundTask(r.task, channel, r.boundary))
      {throw denied();}
  }
  async canPublish(id: string, channel: string) {
    const r = this.get(id);
    return (
      !!r &&
      r.channel === channel &&
      (await this.board.postAccess(r.actor, channel, 'write')) &&
      !!this.board.boundTask(r.task, channel, r.boundary)
    );
  }
  // Called inside the transaction that creates the run or changes its displayed state.
  publish(run: Run) {
    const key = 'board-run:' + this.forum + ':' + run.id;
    const delivery = runCard(run, this.model(run), this.reviews.active(run.id));
    this.bridge.store.enqueue(key, run.channel, delivery);
    this.bridge.store.revise(key, delivery);
  }
  transition(id: string, ...[action, ...values]: RunChange) {
    return this.db
      .transaction(() => {
        this.assertWritable();
        if (!this.db.query(transitions[action]).run(id, ...values).changes) return false;
        this.publish(this.current(id));
        return true;
      })
      .immediate();
  }
  owning(task: string) {
    return this.db
      .query<
        Run,
        string[]
      >(`SELECT r.* FROM board_run_tasks t JOIN board_runs r ON r.id=t.run WHERE r.forum=? AND t.task=? AND r.phase IN ('active','stopping')`)
      .get(this.forum, task);
  }
  workerLoad(task: string) {
    return this.db.query<{ total: number; onTask: number }, [string, string]>(
      "SELECT COUNT(*) total, COUNT(*) FILTER (WHERE task=?) onTask FROM board_workers WHERE forum=? AND stage<>'ended'"
    ).get(task, this.forum) ?? { total: 0, onTask: 0 };
  }
  async selected(actor: string, tasks: string[]) {
    if (!tasks.length || tasks.length > 50 || new Set(tasks).size !== tasks.length)
      {throw new Error('Use up to 50 distinct planned task IDs.');}
    const steps: PostedTask[] = [];
    for (const id of tasks) {
      // Resolve the audience before returning any task details to the caller.
      let t: Task;
      try {
        t = this.board.scopedTask(id);
      } catch {
        throw denied();
      }
      if (!posted(t) || !(await this.board.postAccess(actor, t.channel, 'write'))) throw denied();
      steps.push(t);
    }
    return steps;
  }
  private available(step: Task) {
    const current = posted(step) ? this.board.boundTask(step.id, step.channel, step.recordAfter) : undefined;
    return !!current && ['ready', 'waiting'].includes(current.state) && current.epoch === step.epoch &&
      !current.assignee && !current.review;
  }
  checkSteps(steps: Task[]) {
    for (const step of steps) {
      if (!this.available(step) || this.owning(step.id) || this.workerLoad(step.id).onTask)
        {throw new InvalidPipelinePlan('A planned task is unavailable, assigned, or already in a run.');}
    }
  }
  appendWork(id: string, steps: Task[], offset: number) {
    for (const [i, step] of steps.entries()) {
      const t = postOf(step);
      this.db
        .query('INSERT INTO board_run_tasks(run,task,channel,boundary,position) VALUES(?,?,?,?,?)')
        .run(id, t.id, t.channel, t.recordAfter, offset + i);
    }
  }
  attachPlannedTask(run: string, task: Task) {
    this.checkSteps([task]);
    this.appendWork(run, [task], this.work(run).length);
  }
  halt(r: Run, ending: StopOutcome, reason: string) {
    if (this.transition(r.id, 'halt', ending, reason)) this.wakeWorkers();
  }
  budgetStop(run: string, reason?: string) {
    const r = this.get(run);
    if (!r || r.phase !== 'active' || this.closed || !this.board.writerAvailable()) return;
    const stopped = reason ?? this.budgets.reached(run);
    if (stopped) {
      this.halt(r, 'stopped', stopped);
      this.wake();
    }
  }
  async meter(run: string, sample: () => Promise<void>) {
    try {
      await sample();
      return true;
    } catch (error) {
      if (!(error instanceof UnmeteredRun)) throw error;
      this.budgetStop(run, error.message);
      return false;
    }
  }
  private acceptsWork(current: Run, step: Work, task: Task) {
    return current.phase === 'active' && current.deadline > Date.now() && this.settingsMatch(current) &&
      !step.outcome && !taskEnded(task.state);
  }
  private targetTask(who: RunMember, run: Run, step: Work, allowFinished: boolean) {
    const current = this.get(run.id);
    const task = this.board.boundTask(step.task, step.channel, step.boundary);
    if (!current || !this.allowed(who.member) || !this.board.boundTask(run.task, who.channel, run.boundary) || !task) throw denied();
    if (!allowFinished && !this.acceptsWork(current, step, task)) throw denied();
    return task;
  }
  async taskTarget(who: RunMember, id: string, position: number, allowFinished = false) {
    const run = this.get(id);
    if (!run) throw denied();
    await this.access(run, who.member, who.channel, true);
    const step = this.db
      .query<Work, [string, number]>('SELECT * FROM board_run_tasks WHERE run=? AND position=?')
      .get(id, position);
    if (!step || !(await this.board.postAccess(who.member, step.channel, 'write'))) throw denied();
    this.assertWritable();
    return this.targetTask(who, run, step, allowFinished);
  }
  ownerOf(worker: string) {
    return this.db
      .query<
        Run,
        string[]
      >('SELECT r.* FROM board_runs r JOIN board_run_workers w ON w.run=r.id WHERE w.worker=? AND r.forum=?')
      .get(worker, this.forum);
  }
  acceptedGuidance(run: string, task: string) {
    // Read the writer's accepted receipt. This also works after a crash between the native commit and the modal response.
    const sources = [guidanceReceipts('board_requests')]; const params = [run, task];
    const writer = this.board.writerHandoff();
    if (writer?.state === 'native') {
      sources.push(guidanceReceipts('board_managed_requests') + ' AND r.ticket=?3 AND r.response IS NOT NULL');
      params.push(writer.ticket);
    }
    return this.db.query<{ seq: number; actor: string; request: string }, string[]>(sources.join(' UNION ALL ')).all(...params);
  }
}
