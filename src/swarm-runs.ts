import { workerModelChoice, type WorkerModel } from './models.js';
import { RunBudgets, UnmeteredRun, type RunLimits } from './run-budgets.js';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { Bridge } from './bridge.js';
import type { BoardService } from './board-service.js';
import type { RunSteerTarget } from './board-browser.js';
import { RunParticipation } from './run-participation.js';
import { PipelinePlanner, type PipelineForum } from './pipeline-planner.js';
import { ReviewScenario } from './review-scenario.js';
import { reviewAreas, InvalidReview } from './review-evidence.js';
import { InvalidPipelinePlan } from './pipeline-planner.js';
import { PipelinePulls } from './pipeline-pulls.js';
import type { ForgeTransport } from './github-pipeline.js';
import { RunSteerHistory } from './run-steering.js';
import { codexWorkers, type WorkerLauncher } from './worker-launcher.js';
import type { Turn } from './types.js';
import type { Task } from './board.js';
import { swarmLaunchVersion } from './config.js';
import { card, compact } from './render.js';
import type { Delivery } from './types.js';

type Phase = 'active' | 'stopping' | 'stopped' | 'timed-out' | 'failed' | 'completed';
export type Run = {
  id: string;
  forum: string;
  request: string;
  input: string;
  actor: string;
  task: string;
  channel: string;
  boundary: string;
  objective: string;
  repository: string;
  revision: string;
  version: string;
  slots: number;
  started: number;
  deadline: number;
  phase: Phase;
  ending: Phase | null;
  reason: string | null;
  activity: string;
};
type Work = { task: string; channel: string; boundary: string; position: number; outcome: string | null };
type Launch = (
  actor: string,
  request: string,
  channel: string,
  task: string,
  epoch: number,
  version: string,
  mode: 'pair' | 'review' | 'plan' | 'inspect',
  run: string,
  attach?: (worker: string) => void
) => void | Promise<void>;
const denied = () => new Error('This run is unavailable in this post.');
const label = (r: Run) =>
  r.phase === 'active'
    ? r.activity
    : r.phase === 'timed-out'
      ? 'Timed out'
      : r.phase[0]!.toUpperCase() + r.phase.slice(1);

type SessionAccess = (member: string, channel: string, mode?: 'read' | 'write') => Promise<boolean>;
type VisibleSession = { channel: string; role: string; stage: string; steer?: string };
export class SwarmRuns {
  readonly budgets: RunBudgets;
  readonly participation: RunParticipation;
  readonly reviews: ReviewScenario;
  readonly planner: PipelinePlanner;
  readonly pulls: PipelinePulls;
  private readonly history: RunSteerHistory;
  private readonly steerChanged = () => this.wake();
  private pending?: Promise<void>;
  private dirty = false;
  private retryAt = new Map<string, number>();
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(
    private bridge: Bridge,
    private board: BoardService,
    private launch: Launch,
    private wakeWorkers: () => void,
    private workerEligible: (id: string) => Promise<boolean> = async () => false,
    forumPublisher?: PipelineForum,
    forge?: ForgeTransport,
    private providers: { of(threadId: string): WorkerLauncher; all(): WorkerLauncher[] } = { of: () => codexWorkers(bridge), all: () => [codexWorkers(bridge)] }
  ) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS board_runs(
      id TEXT PRIMARY KEY, forum TEXT NOT NULL,request TEXT NOT NULL,input TEXT NOT NULL,actor TEXT NOT NULL,task TEXT NOT NULL,channel TEXT NOT NULL,boundary TEXT NOT NULL,
      objective TEXT NOT NULL, repository TEXT NOT NULL,revision TEXT NOT NULL,version TEXT NOT NULL,slots INTEGER NOT NULL,started INTEGER NOT NULL,deadline INTEGER NOT NULL,
      phase TEXT NOT NULL,ending TEXT,reason TEXT,activity TEXT NOT NULL,UNIQUE(forum,request));
      CREATE UNIQUE INDEX IF NOT EXISTS board_runs_active_post ON board_runs(forum,channel,boundary) WHERE phase IN ('active','stopping');
      CREATE TABLE IF NOT EXISTS board_run_tasks(run TEXT NOT NULL,task TEXT NOT NULL,channel TEXT NOT NULL,boundary TEXT NOT NULL,position INTEGER NOT NULL,outcome TEXT,PRIMARY KEY(run,task));
      CREATE INDEX IF NOT EXISTS board_run_task_owners ON board_run_tasks(task,run);
      CREATE TABLE IF NOT EXISTS board_run_workers(worker TEXT PRIMARY KEY,run TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS board_run_worker_scope ON board_run_workers(run);
      CREATE TABLE IF NOT EXISTS board_run_additions(forum TEXT NOT NULL,request TEXT NOT NULL,run TEXT NOT NULL,actor TEXT NOT NULL,tasks TEXT NOT NULL,PRIMARY KEY(forum,request));
      CREATE TABLE IF NOT EXISTS board_run_guidance(
        forum TEXT NOT NULL, interaction TEXT NOT NULL, run TEXT NOT NULL, task TEXT NOT NULL, actor TEXT NOT NULL,
        request TEXT NOT NULL UNIQUE, tip INTEGER NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(forum,interaction));
      CREATE INDEX IF NOT EXISTS board_run_guidance_task ON board_run_guidance(run,task);`);
    this.budgets = new RunBudgets(this.db, thread => this.providers.of(thread).meter, this.forum);
    this.planner = new PipelinePlanner(this.db, board, forumPublisher);
    this.reviews = new ReviewScenario(this.db, board);
    this.pulls = new PipelinePulls(this.db, board, () => bridge.config.swarm?.pullRequests, forge);
    this.participation = new RunParticipation(bridge, board, this.launch, () => {
      this.wake();
      this.wakeWorkers();
    });
    this.history = new RunSteerHistory(bridge.store, board);
    bridge.store.runSteerChanged.addEventListener('change', this.steerChanged);
  }
  private get db() {
    return this.bridge.store.db;
  }
  private get forum() {
    return this.board.tasks.forum;
  }
  private get(id: string) {
    return this.db.query<Run, string[]>('SELECT * FROM board_runs WHERE forum=? AND id=?').get(this.forum, id);
  }
  reviewRole(id: string, task: string) {
    const run = this.get(id);
    return run && run.phase === 'active' ? this.reviews.role(run, task)?.role : undefined;
  }
  private work(id: string) {
    return this.db.query<Work, string[]>('SELECT * FROM board_run_tasks WHERE run=? ORDER BY position').all(id);
  }
  private count(id: string) {
    return this.db
      .query<
        { n: number },
        string[]
      >("SELECT COUNT(*) AS n FROM board_run_workers l JOIN board_workers w ON w.id=l.worker WHERE l.run=? AND w.stage<>'ended'")
      .get(id)!.n;
  }
  private allowed(actor: string) {
    return (
      !!this.bridge.config.swarm?.launcherUserIds.includes(actor) && this.bridge.config.allowedUserIds.includes(actor)
    );
  }
  async modelChoices(member: string, channel: string, field: string, query: string, selected: string | null) {
    const origin = this.board.inThread(channel);
    if (
      !this.allowed(member) ||
      !['model', 'effort'].includes(field) ||
      !origin?.recordAfter ||
      !(await this.board.postAccess(member, channel, 'write'))
    )
      return [];
    const catalog = await this.workerModels();
    const choices =
      field === 'model'
        ? catalog.map((m) => ({ name: compact(m.name, 100), value: m.value }))
        : (catalog.find((m) => m.value === selected)?.efforts ?? []).map((e) => ({ name: e, value: e }));
    const term = query.trim().toLowerCase();
    if (
      !(await this.board.postAccess(member, channel, 'write')) ||
      !this.allowed(member) ||
      !this.bound(origin.id, channel, origin.recordAfter)
    )
      return [];
    return choices
      .filter((c) => c.value.length <= 100 && [c.name, c.value].some((v) => v.toLowerCase().includes(term)))
      .slice(0, 25);
  }
  /**
   * The models a run can ask for, from every provider that runs its workers. A Claude model's
   * value carries a `claude:` prefix, so one option names both the provider and the model.
   */
  private async workerModels() {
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
    if (!models.length && lists.some((l) => l.status === 'rejected'))
      throw (lists.find((l) => l.status === 'rejected') as PromiseRejectedResult).reason;
    return models;
  }
  model(run: Run | null): WorkerModel | undefined {
    return run ? JSON.parse(run.input).workerModel : undefined;
  }
  private bound(task: string, channel: string, boundary: string) {
    const t = this.board.inThread(channel);
    return t?.id === task && t.recordAfter === boundary ? t : undefined;
  }
  private assertWritable() {
    if (this.board.sourceFenced() && this.board.writerHandoff()?.state !== 'native')
      throw new Error('The task writer is parked.');
  }
  private async access(r: Run, member: string, channel: string, manage = false) {
    if (manage) this.assertWritable();
    if (
      channel !== r.channel ||
      !this.bridge.config.allowedUserIds.includes(member) ||
      (manage && (!this.allowed(member) || r.actor !== member)) ||
      !(await this.board.postAccess(member, channel, manage ? 'write' : 'read')) ||
      !this.bound(r.task, channel, r.boundary)
    )
      throw denied();
  }
  async canPublish(id: string, channel: string) {
    const r = this.get(id);
    return (
      !!r &&
      r.channel === channel &&
      (await this.board.postAccess(r.actor, channel, 'write')) &&
      !!this.bound(r.task, channel, r.boundary)
    );
  }
  private render(r: Run): Delivery {
    const target = this.pulls.target(r.id),
      workerModel = this.model(r);
    return {
      ...card(
        [
          compact(r.objective, 600),
          '',
          'Repository · ' + r.repository + ' @ ' + r.revision.slice(0, 12),
          ...(target ? ['Draft PRs and review comments · ' + target.repository + ' → ' + target.base] : []),
          ...(workerModel
            ? ['Requested model · ' + workerModel.model + (workerModel.effort ? ' · ' + workerModel.effort : '')]
            : []),
          'Lead · <@' + r.actor + '> · ' + r.slots + ' worker slot' + (r.slots === 1 ? '' : 's'),
          'Deadline · <t:' + Math.floor(r.deadline / 1000) + ':R>',
          ...(r.reason ? [r.reason] : [])
        ].join('\n'),
        { title: this.reviews.active(r.id) ? 'Review run' : 'Pipeline run', subtitle: label(r), footer: r.id },
        'run.txt',
        [
          { id: 'dx:run:view:' + r.id, label: 'View run', style: 'secondary' },
          ...(r.phase === 'completed' && this.reviews.active(r.id)
            ? [{ id: 'dx:run:report:' + r.id, label: 'Read report', style: 'secondary' as const }]
            : [])
        ]
      ),
      swarmRun: { id: r.id, forum: r.forum }
    };
  }
  // Called inside the transaction that creates the run or changes its displayed state.
  private publish(run: Run) {
    const key = 'board-run:' + this.forum + ':' + run.id,
      delivery = this.render(run);
    this.bridge.store.enqueue(key, run.channel, delivery);
    this.bridge.store.revise(key, delivery);
  }
  private transition(id: string, update: () => { changes: number }) {
    return this.db
      .transaction(() => {
        this.assertWritable();
        if (!update().changes) return false;
        this.publish(this.get(id)!);
        return true;
      })
      .immediate();
  }
  private owning(task: string) {
    return this.db
      .query<
        Run,
        string[]
      >(`SELECT r.* FROM board_run_tasks t JOIN board_runs r ON r.id=t.run WHERE r.forum=? AND t.task=? AND r.phase IN ('active','stopping')`)
      .get(this.forum, task);
  }
  private async selected(actor: string, tasks: string[]) {
    if (!tasks.length || tasks.length > 50 || new Set(tasks).size !== tasks.length)
      throw new Error('Use up to 50 distinct planned task IDs.');
    const steps: Task[] = [];
    for (const id of tasks) {
      // Resolve the audience before returning any task details to the caller.
      let t: Task;
      try {
        t = this.board.scopedTask(id);
      } catch {
        throw denied();
      }
      if (!t.channel || !t.recordAfter || !(await this.board.postAccess(actor, t.channel, 'write'))) throw denied();
      steps.push(t);
    }
    return steps;
  }
  private checkSteps(steps: Task[]) {
    for (const step of steps) {
      const current = this.bound(step.id, step.channel!, step.recordAfter!);
      if (
        !current ||
        !['ready', 'waiting'].includes(current.state) ||
        current.epoch !== step.epoch ||
        current.assignee ||
        current.review ||
        this.owning(step.id) ||
        this.db
          .query("SELECT 1 FROM board_workers WHERE forum=? AND task=? AND stage<>'ended'")
          .get(this.forum, step.id)
      )
        throw new InvalidPipelinePlan('A planned task is unavailable, assigned, or already in a run.');
    }
  }
  private appendWork(id: string, steps: Task[], offset: number) {
    for (const [i, t] of steps.entries())
      this.db
        .query('INSERT INTO board_run_tasks(run,task,channel,boundary,position) VALUES(?,?,?,?,?)')
        .run(id, t.id, t.channel!, t.recordAfter!, offset + i);
  }
  async start(
    actor: string,
    request: string,
    channel: string,
    ids: string[],
    options: {
      slots?: number;
      minutes?: number;
      agent?: string;
      automatic?: boolean;
      publish?: string;
      scenario?: 'pipeline' | 'review';
      limits?: RunLimits;
      workerModel?: WorkerModel;
    } = {}
  ) {
    const { agent, automatic, publish, scenario, limits } = options;
    // Discord supplies the option value. A stored run already names its provider.
    const workerModel = options.workerModel && (options.workerModel.provider ? options.workerModel : workerModelChoice(options.workerModel.model, options.workerModel.effort));
    let { slots, minutes } = options;
    const config = this.bridge.config.swarm;
    const review = scenario === 'review';
    if (workerModel && agent) throw new Error('Model selection applies to managed workers, not to an enrolled external agent.');
    if (limits && agent) throw new Error('Enrolled external workers cannot report usage against a run budget.');
    if (review && (automatic || ids.length || agent || publish !== undefined))
      throw new Error('Review starts from its original post and pinned Git tree.');
    if (!config || !this.allowed(actor) || (!review && this.bridge.config.artifacts?.enabled === false))
      throw new Error('Pipeline runs require a configured launcher and file sharing.');
    if (!(await this.board.postAccess(actor, channel, 'write'))) throw denied();
    const origin = this.board.inThread(channel);
    if (!origin?.recordAfter) throw new Error('Start a run in an adopted task post.');
    const tasks = ids.length ? ids : [origin.id];
    if (automatic && (ids.length || agent)) throw new Error('Automatic planning starts with the goal in this post.');
    slots ??= config.maxWorkers;
    minutes ??= config.timeoutMinutes;
    if (
      !Number.isInteger(slots) ||
      slots < 1 ||
      slots > config.maxWorkers ||
      !Number.isInteger(minutes) ||
      minutes < 1 ||
      minutes > config.timeoutMinutes
    )
      throw new Error('Choose worker and time limits within the configured ceilings.');
    if (!request) throw new Error('A request ID is required.');
    const input = JSON.stringify({
      actor,
      origin: origin.id,
      channel,
      boundary: origin.recordAfter,
      tasks,
      slots,
      minutes,
      ...(agent ? { agent } : {}),
      ...(automatic ? { automatic: true } : {}),
      ...(review ? { scenario } : {}),
      ...(workerModel
        ? { workerModel: { model: workerModel.model, ...(workerModel.effort ? { effort: workerModel.effort } : {}), ...(workerModel.provider ? { provider: workerModel.provider } : {}) } }
        : {}),
      ...(limits ? { budgetTokens: limits.tokens, budgetUsdMicros: limits.usdMicros } : {}),
      ...(publish !== undefined ? { publish } : {})
    });
    const prior = () => {
      const r = this.db
        .query<Run, string[]>('SELECT * FROM board_runs WHERE forum=? AND request=?')
        .get(this.forum, request);
      if (r && r.input !== input) throw new Error('This interaction already started a different run.');
      return r;
    };
    const existing = prior();
    if (existing) return existing.id;
    let modelSource: { launcher: WorkerLauncher; epoch: string } | undefined;
    if (workerModel) {
      const choice = (await this.workerModels()).find(
        (m) => m.provider === (workerModel.provider ?? 'codex') && m.model === workerModel.model
      );
      if (!choice || (workerModel.effort !== undefined && !choice.efforts.includes(workerModel.effort)))
        throw new Error('Choose an available model and reasoning effort from the list.');
      modelSource = { launcher: choice.launcher, epoch: choice.launcher.epoch };
    }
    if (automatic || review) await this.planner.canStart(channel, actor);
    const areas = review ? await reviewAreas(config.repository, config.revision, Math.min(20, slots)) : undefined;
    const steps = await this.selected(actor, tasks);
    if (publish !== undefined) await this.pulls.preflight(publish, config.revision);
    if (!(await this.board.postAccess(actor, channel, 'write'))) throw denied();
    const id = this.db
      .transaction(() => {
        const repeated = prior();
        if (repeated) return repeated.id;
        if (!this.allowed(actor) || !this.bound(origin.id, channel, origin.recordAfter!)) throw denied();
        this.assertWritable();
        if (this.board.operations().draining) throw new Error('Board is draining.');
        if (
          this.db
            .query(
              "SELECT 1 FROM board_runs WHERE forum=? AND channel=? AND boundary=? AND phase IN ('active','stopping')"
            )
            .get(this.forum, channel, origin.recordAfter!)
        )
          throw new Error('This post already has an active run.');
        if (modelSource && (!modelSource.launcher.connected || modelSource.launcher.epoch !== modelSource.epoch))
          throw new Error(modelSource.launcher.name + ' reconnected. Choose the run model again.');
        this.checkSteps(steps);
        const id = randomUUID(),
          now = Date.now();
        this.db
          .query(
            `INSERT INTO board_runs(id,forum,request,input,actor,task,channel,boundary,objective,repository,revision,version,slots,started,deadline,phase,activity)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'active','Queued')`
          )
          .run(
            id,
            this.forum,
            request,
            input,
            actor,
            origin.id,
            channel,
            origin.recordAfter!,
            origin.text,
            basename(config.repository),
            config.revision,
            swarmLaunchVersion(config),
            slots!,
            now,
            now + minutes! * 60000
          );
        this.appendWork(id, steps, 0);
        if (limits) this.budgets.register(id, limits);
        if (publish !== undefined) this.pulls.register(id, publish);
        if (automatic) this.planner.register(id);
        if (areas) this.reviews.register(id, origin.id, areas);
        if (agent) this.participation.offer(id, steps[0]!.id, agent, actor, request);
        this.publish(this.get(id)!);
        return id;
      })
      .immediate();
    this.wake();
    return id;
  }

  async addReviewArea(member: string, request: string, channel: string, id: string, path: string, focus: string) {
    const r = this.get(id);
    if (!r || !this.reviews.active(id)) throw denied();
    await this.access(r, member, channel, true);
    this.db
      .transaction(() => {
        this.assertWritable();
        if (
          !this.allowed(member) ||
          !this.bound(r.task, channel, r.boundary) ||
          this.board.operations().draining ||
          !this.bridge.config.swarm ||
          r.version !== swarmLaunchVersion(this.bridge.config.swarm)
        )
          throw denied();
        this.reviews.addArea(this.get(id)!, path, focus, request);
      })
      .immediate();
    this.wake();
  }
  async readReview(member: string, channel: string, id: string) {
    const r = this.get(id);
    if (!r || !this.reviews.active(id)) throw denied();
    await this.access(r, member, channel);
    if (r.phase !== 'completed') throw new Error('The report is available after the Review completes.');
    if (!(await this.reviews.audience(r, r.task, member))) throw denied();
    await this.access(r, member, channel);
    return this.reviews.report(this.get(id)!);
  }
  async add(member: string, request: string, channel: string, id: string, ids: string[]) {
    const run = this.get(id);
    if (!run) throw denied();
    await this.access(run, member, channel, true);
    if (this.reviews.active(id)) throw new Error('Use Add review area for a Review run.');
    if (!request) throw new Error('A request ID is required.');
    const input = JSON.stringify(ids);
    const replay = () => {
      const previous = this.db
        .query<
          { run: string; actor: string; tasks: string },
          string[]
        >('SELECT run,actor,tasks FROM board_run_additions WHERE forum=? AND request=?')
        .get(this.forum, request);
      if (previous && (previous.run !== id || previous.actor !== member || previous.tasks !== input))
        throw new Error('This interaction already added different work.');
      return !!previous;
    };
    if (replay()) return;
    const steps = await this.selected(member, ids);
    await this.access(run, member, channel, true);
    this.db
      .transaction(() => {
        this.assertWritable();
        if (replay()) return;
        const current = this.get(id),
          offset = this.work(id).length;
        if (current?.phase !== 'active' || current.deadline <= Date.now())
          throw new Error('The run is no longer accepting work.');
        if (
          !this.bridge.config.swarm ||
          current.version !== swarmLaunchVersion(this.bridge.config.swarm) ||
          !this.bound(current.task, current.channel, current.boundary)
        )
          throw denied();
        const reserved = this.planner.reserved(id, current.slots);
        if (offset + steps.length + reserved > 50)
          throw new Error('A run supports up to 50 tasks including space for its planner.');
        this.checkSteps(steps);
        this.appendWork(id, steps, offset);
        this.db
          .query('INSERT INTO board_run_additions(forum,request,run,actor,tasks) VALUES(?,?,?,?,?)')
          .run(this.forum, request, id, member, input);
      })
      .immediate();
    this.wake();
  }

  private async taskTarget(member: string, channel: string, id: string, position: number, allowFinished = false) {
    const run = this.get(id);
    if (!run) throw denied();
    await this.access(run, member, channel, true);
    const step = this.db
      .query<Work, [string, number]>('SELECT * FROM board_run_tasks WHERE run=? AND position=?')
      .get(id, position);
    if (!step || !(await this.board.postAccess(member, step.channel, 'write'))) throw denied();
    this.assertWritable();
    const current = this.get(id);
    const task = this.bound(step.task, step.channel, step.boundary);
    if (!current || !this.allowed(member) || !this.bound(run.task, channel, run.boundary) || !task) throw denied();
    if (
      !allowFinished &&
      (current.phase !== 'active' ||
        current.deadline <= Date.now() ||
        !this.bridge.config.swarm ||
        current.version !== swarmLaunchVersion(this.bridge.config.swarm) ||
        step.outcome ||
        ['completed', 'failed', 'canceled'].includes(task.state))
    )
      throw denied();
    return task;
  }
  async invite(member: string, channel: string, run: string, task: string, agent: string, request: string) {
    const row = this.work(run).find((step) => step.task === task);
    if (!row) throw denied();
    await this.taskTarget(member, channel, run, row.position);
    if (this.model(this.get(run))) throw new Error('Model selection applies to managed workers, not to an enrolled external agent.');
    if (this.budgets.limits(run))
      throw new Error('Enrolled external workers cannot report usage against a run budget.');
    if (this.reviews.active(run)) throw new Error('Review assigns independent read-only workers.');
    if (row.position === 0 && this.planner.plan(run))
      throw new Error('The run assigns its own planner. Invite workers to the generated tasks.');
    return this.db.transaction(() => this.participation.offer(run, task, agent, member, request)).immediate();
  }
  async openGuidance(member: string, channel: string, id: string, position: number) {
    const task = await this.taskTarget(member, channel, id, position);
    const tip = await this.board.readReplyTip(task.id);
    const current = await this.taskTarget(member, channel, id, position);
    return {
      title: compact(current.text, 38),
      after: tip.entry,
      latest: tip.removed ? 'Message withdrawn.' : tip.text
    };
  }
  async preserveGuidance(member: string, channel: string, run: string, position: number, text: string) {
    const target = await this.openGuidance(member, channel, run, position);
    const token = this.board.browser.save(member, channel, {
      kind: 'runGuidance',
      run,
      position,
      after: target.after,
      text
    });
    return { token, after: target.after, latest: target.latest };
  }
  async guidanceDraft(member: string, channel: string, token: string) {
    const draft = this.board.browser.load(member, channel, token);
    if (draft.kind !== 'runGuidance') throw denied();
    const task = await this.taskTarget(member, channel, draft.run, draft.position);
    return { ...draft, title: task.text };
  }
  async guide(
    member: string,
    channel: string,
    id: string,
    position: number,
    after: number,
    interaction: string,
    text: string
  ) {
    const body = text.trim();
    if (!interaction || !body || body.length > 1500 || !Number.isSafeInteger(after) || after < 0)
      throw new Error('Supply guidance of 1–1500 characters.');
    const task = await this.taskTarget(member, channel, id, position, true);
    const actor = 'discord:' + member;
    const digest = Bun.SHA256.hash(body, 'hex');
    // Only the authenticated modal issues this opaque board request. An ordinary reply can have identical text.
    const intent = this.db
      .transaction(() => {
        const existing = this.db
          .query<
            { run: string; task: string; actor: string; tip: number; digest: string; request: string },
            string[]
          >('SELECT * FROM board_run_guidance WHERE forum=? AND interaction=?')
          .get(this.forum, interaction);
        if (existing) {
          if (
            existing.run !== id ||
            existing.task !== task.id ||
            existing.actor !== actor ||
            existing.tip !== after ||
            existing.digest !== digest
          )
            throw new Error('This interaction already submitted different guidance.');
          const committed = this.acceptedGuidance(id, task.id).find((row) => row.request === existing.request);
          if (committed) return { seq: committed.seq } as const;
          return { request: existing.request } as const;
        }
        const live = this.get(id);
        if (
          !live ||
          live.phase !== 'active' ||
          live.deadline <= Date.now() ||
          ['completed', 'failed', 'canceled'].includes(task.state)
        )
          throw denied();
        const key = randomUUID();
        this.db
          .query(
            'INSERT INTO board_run_guidance(forum,interaction,run,task,actor,request,tip,digest) VALUES(?,?,?,?,?,?,?,?)'
          )
          .run(this.forum, interaction, id, task.id, actor, key, after, digest);
        return { request: key } as const;
      })
      .immediate();
    if (intent.seq !== undefined) return { seq: intent.seq };
    return this.board.postLocal(actor, intent.request, task.id, 'Run guidance · ' + body, {
      after,
      withAccess: async (work) => {
        await this.taskTarget(member, channel, id, position);
        return work();
      }
    });
  }
  private async steerScope(member: string, channel: string, token: string, access: SessionAccess) {
    const target = this.board.browser.load(member, channel, token);
    if (target.kind !== 'runSteer') throw denied();
    const task = await this.taskTarget(member, channel, target.run, target.position, true);
    if (task.id !== target.task || !(await access(member, target.session, 'write'))) throw denied();
    return target;
  }
  private currentSteerTarget(member: string, target: RunSteerTarget, live: boolean) {
    this.assertWritable();
    const run = this.get(target.run);
    const row = this.db
      .query<
        {
          stage: string;
          stop: string | null;
          epoch: number;
          post: string;
          boundary: string;
          cwd: string;
          deadline: number;
        },
        string[]
      >(
        `
      SELECT w.stage,w.stop,w.epoch,w.channel AS post,t.boundary,json_extract(w.spec,'$.cwd') AS cwd,w.deadline
      FROM board_workers w JOIN board_run_workers l ON w.id=l.worker
      JOIN board_run_tasks t ON t.run=l.run AND t.task=w.task AND t.channel=w.channel
      WHERE w.forum=? AND w.actor=? AND l.run=? AND w.task=? AND w.id=? AND w.thread=? AND w.turn=?`
      )
      .get(this.forum, member, target.run, target.task, target.worker, target.thread, target.turn);
    const binding = this.bridge.store.binding(target.thread);
    const task = row && this.bound(target.task, row.post, row.boundary);
    if (
      !this.allowed(member) ||
      !run ||
      run.actor !== member ||
      !this.bound(run.task, run.channel, run.boundary) ||
      !row ||
      !task ||
      !binding ||
      binding.channelId !== target.session ||
      this.bridge.store.byChannel(target.session)?.threadId !== target.thread ||
      binding.cwd !== row.cwd ||
      binding.parentThreadId ||
      !this.bridge.eligible(binding)
    )
      throw denied();
    if (
      live &&
      (run.phase !== 'active' ||
        !this.bridge.config.swarm ||
        run.version !== swarmLaunchVersion(this.bridge.config.swarm) ||
        run.deadline <= Date.now() ||
        row.deadline <= Date.now() ||
        row.stage !== 'sent' ||
        row.stop ||
        task.state !== 'claimed' ||
        task.holder !== 'swarm:' + target.worker ||
        task.epoch !== row.epoch ||
        (task.until ?? 0) <= Date.now())
    )
      throw new Error('This worker turn is no longer active. Refresh the run panel.');
    return { binding, post: row.post, boundary: row.boundary };
  }
  openSteer(member: string, channel: string, run: string, selection: string) {
    const target = this.board.browser.load(member, channel, selection);
    if (!this.allowed(member) || target.kind !== 'runSteer' || target.run !== run) throw denied();
    // Opening a blank modal must acknowledge Discord immediately. Submitting it rechecks every live grant.
    return this.board.browser.save(member, channel, target);
  }
  async steer(
    member: string,
    name: string,
    channel: string,
    token: string,
    interaction: string,
    text: string,
    access: SessionAccess
  ) {
    const body = text.trim();
    if (!interaction || !body || body.length > 2000)
      throw new Error('Supply a steering instruction of 1–2000 characters.');
    const target = await this.steerScope(member, channel, token, access);
    this.currentSteerTarget(member, target, false);
    const id = 'run-steer-' + token,
      digest = Bun.SHA256.hash(body, 'hex');
    const prior = this.history.prior(id, target, member, digest);
    if (prior) return prior;
    this.currentSteerTarget(member, target, true);
    const launcher = this.providers.of(target.thread),
      epoch = launcher.epoch;
    const page = await launcher.turns(target.thread, null);
    if (page.data[0]?.id !== target.turn || page.data[0].status !== 'inProgress')
      throw new Error('This worker turn is no longer active. Refresh the run panel.');
    if (!(await this.workerEligible(target.worker))) throw denied();
    await this.steerScope(member, channel, token, access);
    if (this.closed || !launcher.connected || launcher.epoch !== epoch)
      throw new Error('The worker connection changed. Open the run panel again.');
    const reservation = this.history.reserve(id, interaction, member, digest, target, () =>
      this.currentSteerTarget(member, target, true)
    );
    if (reservation.outcome) return reservation.outcome;
    const { binding } = reservation;
    try {
      await launcher.steer(binding, target.turn, body, member, name.replace(/[\r\n]/g, ' '), id);
      return this.history.finish(id, false);
    } catch (error) {
      if (!launcher.rejected(error)) throw error;
      return this.history.finish(id, true);
    } finally {
      this.wake();
    }
  }

  private acceptedGuidance(run: string, task: string) {
    // Read the writer's accepted receipt. This also works after a crash between the native commit and the modal response.
    const accepted = this.db
      .query<{ seq: number; actor: string; request: string }, string[]>(
        `
      SELECT CAST(json_extract(r.response,'$.seq') AS INTEGER) AS seq,g.actor,g.request FROM board_run_guidance g
      JOIN board_requests r ON r.forum=g.forum AND r.actor=g.actor AND r.request=g.request
      WHERE g.run=? AND g.task=?`
      )
      .all(run, task);
    const writer = this.board.writerHandoff();
    if (writer?.state === 'native') {
      accepted.push(
        ...this.db
          .query<{ seq: number; actor: string; request: string }, string[]>(
            `
        SELECT CAST(json_extract(r.response,'$.seq') AS INTEGER) AS seq,g.actor,g.request FROM board_run_guidance g
        JOIN board_managed_requests r ON r.forum=g.forum AND r.actor=g.actor AND r.request=g.request
        WHERE g.run=? AND g.task=? AND r.ticket=? AND r.response IS NOT NULL`
          )
          .all(run, task, writer.ticket)
      );
    }
    return accepted;
  }
  guidanceEntries(worker: string, task: string): ReadonlyMap<number, string> | undefined {
    const run = this.ownerOf(worker);
    if (run) return new Map(this.acceptedGuidance(run.id, task).map((row) => [row.seq, row.actor]));
  }

  // Called inside the same transaction that reserves the worker and its lease.
  admit(task: Task, actor: string, runId?: string, inspect = false) {
    const owner = this.owning(task.id);
    if (!owner && !runId) return;
    if (
      !owner ||
      owner.id !== runId ||
      owner.phase !== 'active' ||
      this.budgets.reached(owner.id) ||
      this.budgets.needsRecovery(owner.id) ||
      owner.actor !== actor ||
      owner.deadline <= Date.now() ||
      !this.bridge.config.swarm ||
      owner.version !== swarmLaunchVersion(this.bridge.config.swarm) ||
      !this.bound(owner.task, owner.channel, owner.boundary) ||
      this.planner.prerequisite(owner, task) !== 'ready' ||
      this.reviews.active(owner.id) !== inspect ||
      (inspect && this.reviews.gate(owner, task) !== 'ready') ||
      this.count(owner.id) >= owner.slots ||
      !this.db
        .query('SELECT 1 FROM board_run_tasks WHERE run=? AND task=? AND channel=? AND boundary=? AND outcome IS NULL')
        .get(owner.id, task.id, task.channel, task.recordAfter ?? null)
    )
      throw new Error('This task belongs to a run or its launch control is stale.');
    if (
      task.review &&
      !this.db
        .query(
          `SELECT 1 FROM board_worker_reviews v JOIN board_run_workers parent ON parent.worker=v.implementer JOIN board_workers w ON w.id=v.implementer
        WHERE parent.run=? AND w.task=? AND v.hash=? AND json_extract(v.candidate,'$.entry')=? AND json_extract(v.candidate,'$.revision')=?`
        )
        .get(owner.id, task.id, task.review.hash, task.review.entry, task.review.revision)
    )
      throw new Error('The pending review belongs to a different run.');
    return owner.deadline;
  }
  attach(run: string | undefined, worker: string) {
    if (run) this.db.query('INSERT INTO board_run_workers(worker,run) VALUES(?,?)').run(worker, run);
  }
  inherit(implementer: string, reviewer: string) {
    this.db
      .query('INSERT INTO board_run_workers(worker,run) SELECT ?,run FROM board_run_workers WHERE worker=?')
      .run(reviewer, implementer);
  }
  ownerOf(worker: string) {
    return this.db
      .query<
        Run,
        string[]
      >('SELECT r.* FROM board_runs r JOIN board_run_workers w ON w.run=r.id WHERE w.worker=? AND r.forum=?')
      .get(worker, this.forum);
  }
  stopping(worker: string, task?: Task) {
    const r = this.ownerOf(worker);
    const exhausted = r && this.budgets.reached(r.id);
    if (exhausted) return exhausted;
    if (r && !this.pulls.current(r.id)) return 'The registered GitHub publication target changed.';
    if (r && (r.phase !== 'active' || r.deadline <= Date.now() || !this.bound(r.task, r.channel, r.boundary)))
      return r.reason ?? 'Run ended or its original post is unavailable.';
    if (r && task && this.reviews.active(r.id) && this.reviews.gate(r, task) !== 'ready')
      return 'A Review source or its accepted evidence changed.';
    if (r && task && this.planner.prerequisite(r, task) !== 'ready')
      return 'The generated task lost its original planning prerequisite.';
    return null;
  }
  async workerAccess(worker: string) {
    const r = this.ownerOf(worker);
    if (r && this.reviews.active(r.id)) {
      const w = this.db.query<{ task: string }, string[]>('SELECT task FROM board_workers WHERE id=?').get(worker);
      if (!w || !(await this.reviews.audience(r, w.task, r.actor))) return false;
    }
    return (
      !r || ((await this.board.postAccess(r.actor, r.channel, 'write')) && !!this.bound(r.task, r.channel, r.boundary))
    );
  }
  async view(member: string, channel: string, id?: string, page = 0, sessionAccess: SessionAccess = async () => false) {
    if (!id)
      id = this.db
        .query<
          { id: string },
          string[]
        >('SELECT id FROM board_runs WHERE forum=? AND channel=? AND boundary=? ORDER BY started DESC,rowid DESC LIMIT 1')
        .get(this.forum, channel, this.board.inThread(channel)?.recordAfter ?? '')?.id;
    const r = id && this.get(id);
    if (!r) throw denied();
    await this.access(r, member, channel);
    const publication = this.pulls.target(r.id);
    const limits = this.budgets.limits(r.id);
    const meter = { tokens: 0, usdMicros: 0, tokenWorkers: 0, dollarWorkers: 0, estimated: 0, workers: 0, settled: 0 };
    let oldest = Infinity,
      latest = 0;
    const visible: {
      task: string;
      position: number;
      channel: string;
      title: string;
      state: string;
      pull?: string;
      pendingPublication?: string;
      workers: number;
      tokens: number;
      measured: number;
      sessions: (Omit<VisibleSession, 'steer'> & { target?: RunSteerTarget })[];
    }[] = [];
    for (const step of this.work(r.id)) {
      if (!(await this.board.postAccess(member, step.channel, 'read'))) continue;
      const t = this.bound(step.task, step.channel, step.boundary);
      if (!t) continue;
      const jobs = this.db
        .query<
          { id: string; turn: string | null; thread: string | null; stage: string; cwd: string; role: string },
          string[]
        >(
          `SELECT w.id,w.turn,w.thread,w.stage,json_extract(w.spec,'$.cwd') AS cwd,CASE json_extract(w.spec,'$.reviewRole') WHEN 'find' THEN 'Finder' WHEN 'verify' THEN 'Verifier' WHEN 'report' THEN 'Reporter' ELSE CASE WHEN json_extract(w.spec,'$.planner') IS NOT NULL THEN 'Planner' WHEN v.reviewer=w.id OR json_extract(w.spec,'$.candidate') IS NOT NULL THEN 'Reviewer' ELSE 'Implementer' END END AS role
         FROM board_workers w JOIN board_run_workers l ON l.worker=w.id LEFT JOIN board_worker_reviews v ON v.reviewer=w.id WHERE l.run=? AND w.task=? ORDER BY w.rowid DESC`
        )
        .all(r.id, t.id);
      let tokens = 0,
        measured = 0;
      const reported: number[] = [];
      const meters: ReturnType<RunBudgets['visible']>[] = [];
      const sessions: (Omit<VisibleSession, 'steer'> & { target?: RunSteerTarget })[] = [];
      for (const j of jobs) {
        const binding = j.thread && this.bridge.store.binding(j.thread);
        if (
          !binding ||
          binding.parentThreadId ||
          binding.cwd !== j.cwd ||
          !(await sessionAccess(member, binding.channelId)) ||
          this.bridge.store.binding(binding.threadId)?.channelId !== binding.channelId
        )
          continue;
        if (limits && j.turn) meters.push(this.budgets.visible(j.id, j.turn));
        const usage = this.bridge.store.tokenUsage(binding.threadId);
        if (usage) {
          tokens += usage.total.totalTokens;
          measured++;
          if (Number.isSafeInteger(usage.reportedAt) && usage.reportedAt > 0) reported.push(usage.reportedAt);
        }
        if (sessions.length < 2) {
          const target =
            j.stage === 'sent' &&
            j.turn &&
            j.thread &&
            r.phase === 'active' &&
            r.actor === member &&
            this.allowed(member) &&
            t.state === 'claimed' &&
            t.holder === 'swarm:' + j.id &&
            (await sessionAccess(member, binding.channelId, 'write'))
              ? {
                  kind: 'runSteer' as const,
                  run: r.id,
                  worker: j.id,
                  task: t.id,
                  position: step.position,
                  role: j.role,
                  thread: j.thread,
                  turn: j.turn,
                  session: binding.channelId
                }
              : undefined;
          sessions.push({ channel: binding.channelId, role: j.role, stage: j.stage, target });
        }
      }
      if (
        this.bound(step.task, step.channel, step.boundary) &&
        (await this.board.postAccess(member, step.channel, 'read'))
      ) {
        for (const row of meters) {
          meter.workers++;
          if (row?.tokens != null) {
            meter.tokens += row.tokens;
            meter.tokenWorkers++;
          }
          if (row?.usdMicros != null) {
            meter.usdMicros += row.usdMicros;
            meter.dollarWorkers++;
            if (row.basis === 'estimated') meter.estimated++;
          }
          if (row?.settled) meter.settled++;
        }
        for (const at of reported) {
          oldest = Math.min(oldest, at);
          latest = Math.max(latest, at);
        }
        visible.push({
          task: t.id,
          position: step.position,
          channel: step.channel,
          title: compact(t.text, 96),
          state: step.outcome ?? t.state,
          ...(publication ? this.pulls.status(publication.repository, r.id, t.id) : {}),
          workers: jobs.length,
          tokens,
          measured,
          sessions
        });
      }
    }
    await this.access(r, member, channel);
    const current = this.get(r.id)!;
    page = Math.max(0, Math.min(Math.floor((visible.length - 1) / 5), page));
    return {
      id: r.id,
      objective: r.objective,
      repository: r.repository,
      revision: r.revision,
      publication,
      workerModel: this.model(r),
      budget: limits ? { limits, ...meter } : undefined,
      scenario: this.reviews.active(r.id) ? 'Review' : 'Pipeline',
      slots: r.slots,
      deadline: r.deadline,
      status: label(current),
      reason: current.reason,
      canStop:
        current.phase === 'active' &&
        r.actor === member &&
        this.allowed(member) &&
        (!this.board.sourceFenced() || this.board.writerHandoff()?.state === 'native'),
      page,
      more: (page + 1) * 5 < visible.length,
      tasks: visible.slice(page * 5, page * 5 + 5).map((task) => ({
        ...task,
        sessions: task.sessions.map(
          ({ target, ...session }): VisibleSession => ({
            ...session,
            steer: target && this.board.browser.save(member, channel, target)
          })
        )
      })),
      tokens: visible.reduce((s, v) => s + v.tokens, 0),
      measured: visible.reduce((s, v) => s + v.measured, 0),
      firstReport: latest ? oldest : undefined,
      lastReport: latest || undefined,
      workers: visible.reduce((s, v) => s + v.workers, 0)
    };
  }
  async stop(member: string, channel: string, id: string) {
    const r = this.get(id);
    if (!r) throw denied();
    await this.access(r, member, channel, true);
    if (!this.bound(r.task, channel, r.boundary)) throw denied();
    this.halt(r, 'stopped', 'Stopped by the run launcher.');
    this.wake();
    this.wakeWorkers();
  }
  budgetStop(run: string, reason?: string) {
    const r = this.get(run);
    if (
      !r ||
      r.phase !== 'active' ||
      this.closed ||
      (this.board.sourceFenced() && this.board.writerHandoff()?.state !== 'native')
    )
      return;
    const stopped = reason ?? this.budgets.reached(run);
    if (stopped) {
      this.halt(r, 'stopped', stopped);
      this.wake();
    }
  }
  private halt(r: Run, ending: 'stopped' | 'timed-out' | 'failed', reason: string) {
    const changed = this.transition(r.id, () =>
      this.db
        .query("UPDATE board_runs SET phase='stopping',ending=?,reason=? WHERE id=? AND phase='active'")
        .run(ending, reason, r.id)
    );
    if (changed) this.wakeWorkers();
  }
  wake() {
    if (this.closed) return;
    this.dirty = true;
    if (this.pending) return;
    this.pending = Promise.resolve()
      .then(async () => {
        while (this.dirty && !this.closed) {
          this.dirty = false;
          this.planner.recoverStopped((run, child) => this.appendWork(run, [child], this.work(run).length));
          await this.history.publish(
            (member) => this.allowed(member),
            () => this.closed
          );
          const active = this.db
            .query<
              Run,
              string[]
            >("SELECT * FROM board_runs WHERE forum=? AND phase IN ('active','stopping') ORDER BY started")
            .all(this.forum);
          for (const r of active) {
            if (this.closed) return;
            if ((this.retryAt.get(r.id) ?? 0) > Date.now() && r.deadline > Date.now() && r.phase === 'active') continue;
            this.retryAt.delete(r.id);
            try {
              await this.tick(r);
            } catch (error) {
              this.retryAt.set(r.id, Date.now() + 5000);
              console.error('Swarm run reconciliation', r.id, (error as Error).message);
            }
          }
        }
      })
      .finally(() => {
        this.pending = undefined;
        clearTimeout(this.timer);
        const next = this.db
          .query<
            { n: number | null },
            string[]
          >("SELECT MIN(deadline) AS n FROM board_runs WHERE forum=? AND phase IN ('active','stopping')")
          .get(this.forum)!.n;
        const audit = this.history.nextPublication();
        if (audit !== null && (next === null || audit < next) && !this.closed)
          this.timer = setTimeout(() => this.wake(), Math.max(20, Math.min(5000, audit - Date.now())));
        else if (next !== null && !this.closed)
          this.timer = setTimeout(
            () => this.wake(),
            next > Date.now() ? Math.min(5000, Math.max(1, next - Date.now())) : 1000
          );
      });
  }
  private async tick(r: Run) {
    if (this.board.sourceFenced() && this.board.writerHandoff()?.state !== 'native') return;
    if (r.phase === 'stopping') {
      this.transition(r.id, () =>
        this.db
          .query(
            `UPDATE board_runs SET phase=ending WHERE id=? AND phase='stopping'
        AND NOT EXISTS(SELECT 1 FROM board_run_workers l JOIN board_workers w ON w.id=l.worker WHERE l.run=board_runs.id AND w.stage<>'ended')`
          )
          .run(r.id)
      );
      return;
    }
    const config = this.bridge.config.swarm;
    if (r.deadline <= Date.now()) return this.halt(r, 'timed-out', 'Run reached its deadline.');
    if (this.budgets.limits(r.id)) {
      const reached = this.budgets.reached(r.id);
      if (reached) return this.budgetStop(r.id, reached);
      const metered = this.db
        .query<{ id: string; thread: string; turn: string }, string[]>(
          `SELECT w.id,w.thread,w.turn FROM board_run_workers l
        JOIN board_workers w ON w.id=l.worker WHERE l.run=? AND w.stage='sent' AND w.turn IS NOT NULL`
        )
        .all(r.id);
      // Wait for every provider that meters this run's workers before reading any of them.
      if (this.providers.all().some((p) => !p.meter.connected && metered.some((w) => p.owns(w.thread)))) return;
      if (!metered.length && !this.providers.all().some((p) => p.meter.connected)) return;
      const recovering = this.budgets.needsRecovery(r.id);
      try {
        for (const w of metered) {
          await this.budgets.sample(w, false);
          if (this.closed || this.get(r.id)?.phase !== 'active') return;
          const reason = this.budgets.reached(r.id);
          if (reason) return this.budgetStop(r.id, reason);
        }
      } catch (e) {
        if (e instanceof UnmeteredRun) return this.budgetStop(r.id, e.message);
        throw e;
      }
      if (this.budgets.needsRecovery(r.id)) return;
      if (recovering) this.wakeWorkers();
    }
    if (
      !config ||
      !this.allowed(r.actor) ||
      !this.pulls.current(r.id) ||
      r.version !== swarmLaunchVersion(config) ||
      !(await this.canPublish(r.id, r.channel))
    )
      return this.halt(r, 'failed', 'Run launch permission, post or repository settings changed.');
    const review = this.reviews.active(r.id);
    if (review && this.db.query('SELECT 1 FROM board_pipeline_steps WHERE run=? AND task IS NULL').get(r.id)) {
      if (this.board.operations().draining) return;
      const check = () => {
        if (this.closed) throw new Error('Supervisor stopped.');
        this.assertWritable();
        const root = this.bound(r.task, r.channel, r.boundary);
        if (
          this.get(r.id)?.phase !== 'active' ||
          r.deadline <= Date.now() ||
          !root ||
          !this.allowed(r.actor) ||
          !this.bridge.config.swarm ||
          r.version !== swarmLaunchVersion(this.bridge.config.swarm) ||
          ['failed', 'canceled', 'completed'].includes(root.state)
        )
          throw new InvalidReview('Review publication lost its original run or post.');
      };
      const authorize = async () => {
        if (!(await this.canPublish(r.id, r.channel)))
          throw new InvalidReview('Review publication lost its original audience.');
        check();
      };
      try {
        if (!(await this.planner.publishSteps(r, check, authorize, (t) => this.attachPlannedTask(r.id, t)))) {
          this.dirty = true;
          return;
        }
      } catch (e) {
        if (e instanceof InvalidReview || e instanceof InvalidPipelinePlan) {
          if (this.get(r.id)?.phase === 'active') this.halt(r, 'failed', e.message);
          return;
        }
        throw e;
      }
    }
    const steps = this.work(r.id);
    const automatic = this.planner.plan(r.id);
    let waiting = false,
      blocked = false,
      failed = false;
    for (const step of steps) {
      if (this.closed || this.get(r.id)?.phase !== 'active') return;
      if (step.outcome === 'completed') continue;
      if (step.outcome === 'failed') {
        failed = true;
        continue;
      }
      if (!(await this.board.postAccess(r.actor, step.channel, 'write')))
        return this.halt(r, 'failed', 'The launcher lost access to a planned task.');
      const t = this.bound(step.task, step.channel, step.boundary);
      if (!t) return this.halt(r, 'failed', 'A planned task lost its original post.');
      const prerequisite = review ? this.reviews.gate(r, t) : this.planner.prerequisite(r, t);
      if (prerequisite === 'lost')
        return this.halt(
          r,
          'failed',
          review
            ? 'A review area or its independent evidence is unavailable.'
            : 'A generated task lost its accepted planner result or original prerequisite.'
        );
      if (prerequisite === 'waiting') {
        waiting = true;
        continue;
      }
      if (['completed', 'failed', 'canceled'].includes(t.state)) {
        const reviewer =
          t.holder?.startsWith('swarm:') &&
          t.reviewedPatch &&
          this.db
            .query(
              `SELECT 1 FROM board_run_workers l JOIN board_workers w ON w.id=l.worker
          WHERE l.run=? AND w.id=? AND w.task=? AND w.epoch=? AND json_extract(w.spec,'$.candidate.hash')=? AND json_extract(w.spec,'$.candidate.entry')=? AND json_extract(w.spec,'$.candidate.revision')=?`
            )
            .get(
              r.id,
              t.holder.slice(6),
              t.id,
              t.epoch,
              t.reviewedPatch.hash,
              t.reviewedPatch.entry,
              t.reviewedPatch.revision
            );
        const planner = step.position === 0 && !!automatic;
        if (planner && !this.planner.completed(r, t))
          return this.halt(r, 'failed', t.reason ?? 'The original planner did not complete an accepted work plan.');
        const published =
          !this.pulls.target(r.id) ||
          (t.reviewedPatch && t.holder && this.pulls.confirmed(r.id, t.id, t.holder.slice(6), t.reviewedPatch));
        const outcome = review
          ? this.reviews.completed(r, t)
            ? 'completed'
            : 'failed'
          : planner || (t.state === 'completed' && reviewer && published)
            ? 'completed'
            : 'failed';
        this.db
          .query('UPDATE board_run_tasks SET outcome=? WHERE run=? AND task=? AND outcome IS NULL')
          .run(outcome, r.id, t.id);
        failed ||= outcome === 'failed';
        continue;
      }
      if (
        t.state === 'waiting' &&
        t.needs.some((need) =>
          this.db.query("SELECT 1 FROM board_run_tasks WHERE run=? AND task=? AND outcome='failed'").get(r.id, need)
        )
      ) {
        this.db
          .query("UPDATE board_run_tasks SET outcome='failed' WHERE run=? AND task=? AND outcome IS NULL")
          .run(r.id, t.id);
        failed = true;
        continue;
      }
      if (
        t.state === 'waiting' &&
        t.needs.some((need) => ['blocked', 'failed', 'canceled'].includes(this.board.scopedTask(need).state))
      )
        blocked = true;
      waiting = true;
      if (t.state === 'blocked' || t.assignee) {
        blocked = true;
        continue;
      }
      if (t.state !== 'ready' || this.count(r.id) >= r.slots || this.board.operations().draining) continue;
      if (!review && !t.review && this.participation.preferred(r.id, t.id)) continue;
      if (
        this.db.query("SELECT 1 FROM board_workers WHERE forum=? AND task=? AND stage<>'ended'").get(this.forum, t.id)
      )
        continue;
      if (
        this.db
          .query<{ n: number }, string[]>("SELECT COUNT(*) AS n FROM board_workers WHERE forum=? AND stage<>'ended'")
          .get(this.forum)!.n >= config.maxWorkers
      )
        continue;
      await this.launch(
        r.actor,
        'run-' + r.id + '-' + t.id + '-' + t.epoch,
        step.channel,
        t.id,
        t.epoch,
        r.version,
        review ? 'inspect' : t.review ? 'review' : step.position === 0 && automatic ? 'plan' : 'pair',
        r.id
      );
    }
    const count = this.count(r.id);
    if (!waiting && !count) {
      this.transition(r.id, () =>
        this.db
          .query(
            `UPDATE board_runs SET phase=?,reason=? WHERE id=? AND phase='active'
          AND NOT EXISTS(SELECT 1 FROM board_run_tasks t WHERE t.run=board_runs.id AND t.outcome IS NULL)
          AND NOT EXISTS(SELECT 1 FROM board_run_workers l JOIN board_workers w ON w.id=l.worker WHERE l.run=board_runs.id AND w.stage<>'ended')`
          )
          .run(
            failed ? 'failed' : 'completed',
            failed ? 'Open the failed task in View run to see its outcome.' : null,
            r.id
          )
      );
    } else {
      const planning = automatic && steps[0]?.outcome === null;
      const activity =
        blocked && !count
          ? 'Blocked'
          : planning
            ? automatic.document
              ? 'Publishing the plan'
              : 'Planning'
            : count
              ? 'Running'
              : 'Waiting';
      this.transition(r.id, () =>
        this.db
          .query("UPDATE board_runs SET activity=? WHERE id=? AND phase='active' AND activity<>?")
          .run(activity, r.id, activity)
      );
    }
  }
  async close() {
    this.bridge.store.runSteerChanged.removeEventListener('change', this.steerChanged);
    this.closed = true;
    clearTimeout(this.timer);
    await this.pending;
  }
  attachPlannedTask(run: string, task: Task) {
    this.checkSteps([task]);
    this.appendWork(run, [task], this.work(run).length);
  }
}
