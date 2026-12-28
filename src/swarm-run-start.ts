import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { matchesFields } from './validation.js';
import { connectedAt } from './types.js';
import type { WorkerModel } from './models.js';
import type { RunLimits } from './run-budgets.js';
import { reviewAreas } from './review-evidence.js';
import type { WorkerLauncher } from './worker-launcher.js';
import type { Task } from './board.js';
import { swarmForLauncher, swarmLaunchVersion, type SwarmConfig } from './config.js';
import { compact } from './render.js';
import type { RunCore } from './swarm-run-core.js';
import { denied, type Run, type RunMember, type RunStart } from './swarm-run-model.js';

/** Who starts a run, with which interaction, from which post. */
export interface RunOrigin { actor: string; request: string; channel: string }
export interface RunOptions {
  slots?: number;
  minutes?: number;
  limits?: RunLimits;
  workerModel?: WorkerModel;
}
type ModelSource = { launcher: WorkerLauncher; epoch: string };
type ModelOption = Awaited<ReturnType<RunCore['workerModels']>>[number];
interface StartPlan {
  origin: RunOrigin;
  post: { id: string; boundary: string; text: string };
  config: SwarmConfig;
  input: string;
  slots: number;
  minutes: number;
  start: RunStart;
  limits: RunLimits | undefined;
  modelSource: ModelSource | undefined;
  areas: Awaited<ReturnType<typeof reviewAreas>> | undefined;
  steps: Task[];
}

function modelOptions(catalog: ModelOption[], field: string, selected: string | null) {
  return field === 'model'
    ? catalog.map((m) => ({ name: compact(m.name, 100), value: m.value }))
    : (catalog.find((m) => m.value === selected)?.efforts ?? []).map((e) => ({ name: e, value: e }));
}

const within = (value: number, ceiling: number) => Number.isInteger(value) && value >= 1 && value <= ceiling;

function runSize(config: SwarmConfig, options: RunOptions) {
  const slots = options.slots ?? config.maxWorkers; const minutes = options.minutes ?? config.timeoutMinutes;
  if (!within(slots, config.maxWorkers) || !within(minutes, config.timeoutMinutes))
    {throw new Error('Choose worker and time limits within the configured ceilings.');}
  return { slots, minutes };
}

interface RunInput { actor: string; origin: string; channel: string; boundary: string; tasks: string[]; slots: number; minutes: number }

// The key order is part of the stored input, which a repeated interaction compares as text.
function runInput(fields: RunInput, start: RunStart, options: RunOptions) {
  const { agent, mode } = start;
  const { workerModel, limits } = options;
  return JSON.stringify({
    ...fields,
    ...(agent ? { agent } : {}),
    ...(mode === 'plan' ? { automatic: true } : {}),
    ...(mode === 'review' ? { scenario: mode } : {}),
    workerModel: workerModel && { model: workerModel.model, effort: workerModel.effort, provider: workerModel.provider },
    budgetTokens: limits?.tokens,
    budgetUsdMicros: limits?.usdMicros
  });
}

const runTasks = (start: RunStart, origin: string) => start.tasks?.length ? start.tasks : [origin];

/** Starting runs and adding work or Review areas to them. */
export class RunLaunches {
  constructor(private readonly core: RunCore) {}

  async modelChoices(who: RunMember, field: string, query: string, selected: string | null) {
    const { member, channel } = who;
    const { core } = this;
    const origin = core.board.inThread(channel);
    if (!core.allowed(member) || !['model', 'effort'].includes(field) || !origin?.recordAfter ||
      !(await core.board.postAccess(member, channel, 'write'))) return [];
    const boundary = origin.recordAfter;
    const choices = modelOptions(await core.workerModels(), field, selected);
    const term = query.trim().toLowerCase();
    if (!(await core.board.postAccess(member, channel, 'write')) || !core.allowed(member) || !core.board.boundTask(origin.id, channel, boundary))
      {return [];}
    return choices
      .filter((c) => c.value.length <= 100 && [c.name, c.value].some((v) => v.toLowerCase().includes(term)))
      .slice(0, 25);
  }

  private startConfig(actor: string, start: RunStart, options: RunOptions) {
    const config = swarmForLauncher(this.core.bridge.config, actor);
    if (options.workerModel && start.agent) throw new Error('Model selection applies to managed workers, not to an enrolled external agent.');
    if (options.limits && start.agent) throw new Error('Enrolled external workers cannot report usage against a run budget.');
    if (!config || (start.mode !== 'review' && this.core.bridge.config.artifacts?.enabled === false))
      {throw new Error('Pipeline runs require a configured launcher and file sharing.');}
    return config;
  }
  private prior(request: string, input: string) {
    const r = this.core.db
      .query<Run, string[]>('SELECT * FROM board_runs WHERE forum=? AND request=?')
      .get(this.core.forum, request);
    if (r && r.input !== input) throw new Error('This interaction already started a different run.');
    return r;
  }
  private async modelSource(workerModel: WorkerModel): Promise<ModelSource> {
    const choice = (await this.core.workerModels()).find(
      (m) => m.provider === (workerModel.provider ?? 'codex') && m.model === workerModel.model
    );
    if (!choice || (workerModel.effort !== undefined && !choice.efforts.includes(workerModel.effort)))
      {throw new Error('Choose an available model and reasoning effort from the list.');}
    return { launcher: choice.launcher, epoch: choice.launcher.epoch };
  }

  private adoptedPost(channel: string) {
    const post = this.core.board.inThread(channel);
    if (!post?.recordAfter) throw new Error('Start a run in an adopted task post.');
    return { id: post.id, boundary: post.recordAfter, text: post.text };
  }
  async start(origin: RunOrigin, start: RunStart, options: RunOptions = {}) {
    const { actor, request, channel } = origin;
    const { core } = this;
    const config = this.startConfig(actor, start, options);
    if (!(await core.board.postAccess(actor, channel, 'write'))) throw denied();
    const post = this.adoptedPost(channel);
    const tasks = runTasks(start, post.id);
    const { slots, minutes } = runSize(config, options);
    if (!request) throw new Error('A request ID is required.');
    const { boundary } = post;
    const input = runInput({ actor, origin: post.id, channel, boundary, tasks, slots, minutes }, start, options);
    const existing = this.prior(request, input);
    if (existing) return existing.id;
    const modelSource = options.workerModel && await this.modelSource(options.workerModel);
    if (start.mode !== 'start') await core.planner.canStart(channel, actor);
    const areas = start.mode === 'review' ? await reviewAreas(config.repository, config.revision, Math.min(20, slots)) : undefined;
    const steps = await core.selected(actor, tasks);
    if (!(await core.board.postAccess(actor, channel, 'write'))) throw denied();
    const plan: StartPlan = { origin, post, config, input, slots, minutes, start,
      limits: options.limits, modelSource, areas, steps };
    const id = core.db.transaction(() => this.prior(request, input)?.id ?? this.create(plan)).immediate();
    core.wake();
    return id;
  }
  private create(plan: StartPlan): string {
    const { core } = this;
    const { origin: { actor, channel }, post, modelSource } = plan;
    if (!core.allowed(actor) || !core.board.boundTask(post.id, channel, post.boundary)) throw denied();
    core.assertWritable();
    if (core.board.operations().draining) throw new Error('Board is draining.');
    if (
      core.db
        .query(
          "SELECT 1 FROM board_runs WHERE forum=? AND channel=? AND boundary=? AND phase IN ('active','stopping')"
        )
        .get(core.forum, channel, post.boundary)
    )
      {throw new Error('This post already has an active run.');}
    if (modelSource && !connectedAt(modelSource.launcher, modelSource.epoch))
      {throw new Error(modelSource.launcher.name + ' reconnected. Choose the run model again.');}
    core.checkSteps(plan.steps);
    const id = this.insert(plan);
    this.register(id, plan);
    core.publish(core.current(id));
    return id;
  }
  private insert({ origin, post, config, input, slots, minutes }: StartPlan) {
    const id = randomUUID();
    const now = Date.now();
    this.core.db
      .query(
        `INSERT INTO board_runs(id,forum,request,input,actor,task,channel,boundary,objective,repository,revision,version,slots,started,deadline,phase,activity)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'active','Queued')`
      )
      .run(
        id, this.core.forum, origin.request, input, origin.actor, post.id, origin.channel, post.boundary, post.text,
        basename(config.repository), config.revision, swarmLaunchVersion(config), slots, now, now + minutes * 60000
      );
    return id;
  }
  private register(id: string, { origin, post, start, limits, areas, steps }: StartPlan) {
    const { core } = this;
    core.appendWork(id, steps, 0);
    if (limits) core.budgets.register(id, limits);
    if (start.mode === 'plan') core.planner.register(id);
    if (areas) core.reviews.register(id, post.id, areas);
    const [lead] = steps;
    if (start.agent && lead) core.participation.offer({ run: id, task: lead.id, agent: start.agent, member: origin.actor, request: origin.request });
  }

  async addReviewArea(who: RunMember, id: string, area: { request: string; path: string; focus: string }) {
    const { core } = this;
    const { member, channel } = who;
    const r = core.get(id);
    if (!r || !core.reviews.active(id)) throw denied();
    await core.access(r, member, channel, true);
    core.db
      .transaction(() => {
        core.assertWritable();
        if (!core.allowed(member) || !core.board.boundTask(r.task, channel, r.boundary) || core.board.operations().draining || !core.settingsMatch(r))
          {throw denied();}
        core.reviews.addArea(core.current(id), area.path, area.focus, area.request);
      })
      .immediate();
    core.wake();
  }
  async readReview(member: string, channel: string, id: string) {
    const { core } = this;
    const r = core.get(id);
    if (!r || !core.reviews.active(id)) throw denied();
    await core.access(r, member, channel);
    if (r.phase !== 'completed') throw new Error('The report is available after the Review completes.');
    if (!(await core.reviews.audience(r, r.task, member))) throw denied();
    await core.access(r, member, channel);
    return core.reviews.report(core.current(id));
  }

  private replayedAddition(addition: { request: string; run: string; actor: string; tasks: string }) {
    const previous = this.core.db
      .query<
        { run: string; actor: string; tasks: string },
        string[]
      >('SELECT run,actor,tasks FROM board_run_additions WHERE forum=? AND request=?')
      .get(this.core.forum, addition.request);
    if (previous && !matchesFields(previous, { run: addition.run, actor: addition.actor, tasks: addition.tasks }))
      {throw new Error('This interaction already added different work.');}
    return !!previous;
  }
  private appendAddition(addition: { request: string; run: string; actor: string; tasks: string }, steps: Task[]) {
    const { core } = this;
    const id = addition.run;
    const current = core.get(id);
    const offset = core.work(id).length;
    if (current?.phase !== 'active' || current.deadline <= Date.now())
      {throw new Error('The run is no longer accepting work.');}
    if (!core.settingsMatch(current) || !core.board.boundTask(current.task, current.channel, current.boundary)) throw denied();
    const reserved = core.planner.reserved(id, current.slots);
    if (offset + steps.length + reserved > 50)
      {throw new Error('A run supports up to 50 tasks including space for its planner.');}
    core.checkSteps(steps);
    core.appendWork(id, steps, offset);
    core.db
      .query('INSERT INTO board_run_additions(forum,request,run,actor,tasks) VALUES(?,?,?,?,?)')
      .run(core.forum, addition.request, id, addition.actor, addition.tasks);
  }
  async add(who: RunMember, id: string, addition: { request: string; tasks: string[] }) {
    const { core } = this;
    const { member, channel } = who;
    const run = core.get(id);
    if (!run) throw denied();
    await core.access(run, member, channel, true);
    if (core.reviews.active(id)) throw new Error('Use Add review area for a Review run.');
    if (!addition.request) throw new Error('A request ID is required.');
    const record = { request: addition.request, run: id, actor: member, tasks: JSON.stringify(addition.tasks) };
    if (this.replayedAddition(record)) return;
    const steps = await core.selected(member, addition.tasks);
    await core.access(run, member, channel, true);
    core.db
      .transaction(() => {
        core.assertWritable();
        if (!this.replayedAddition(record)) this.appendAddition(record, steps);
      })
      .immediate();
    core.wake();
  }
}
