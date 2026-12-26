import { randomUUID } from 'node:crypto';
import { matchesFields } from './validation.js';
import { checkAdmission, type ReviewCandidate, type Task } from './board.js';
import { swarmForLauncher, swarmLaunchVersion, type SwarmConfig } from './config.js';
import { workerSpec } from './swarm-provider.js';
import type { SwarmCore } from './swarm-core.js';
import type { WorkerLaunch } from './swarm-run-model.js';
import { launchSpec, type Job, type LaunchSpec, type Prerequisite } from './swarm-job.js';

type LaunchMode = NonNullable<WorkerLaunch['mode']>;
interface Launch { request: WorkerLaunch; config: SwarmConfig; mode: LaunchMode }

const slotsInUse = () => new Error('All configured worker slots are in use');

/** Admitting a worker for a task card or a run, and reserving its task. */
export class WorkerLaunches {
  constructor(private readonly core: SwarmCore) {}

  private previousReviewedPatch(task: Task): ReviewCandidate | undefined {
    const { core } = this;
    if (!task.holder?.startsWith('swarm:')) return undefined;
    const reviewer = core.db.query<Job, [string, string, string]>("SELECT * FROM board_workers WHERE forum=? AND task=? AND id=? AND stage='ended'")
      .get(core.forum, task.id, task.holder.slice('swarm:'.length));
    if (!reviewer) return undefined;
    const spec = launchSpec(reviewer);
    if (spec.candidate) return spec.candidate;
    const pair = core.review(reviewer.id);
    if (pair?.reviewer !== reviewer.id || !pair.hash) return undefined;
    const entry = core.candidateEntry(pair.implementer, pair.hash);
    if (!entry) throw new Error('The prerequisite review is missing its candidate receipt.');
    return { entry: entry.seq, hash: pair.hash, revision: spec.revision };
  }
  private prerequisiteInput(need: Task, revision: string, scopePosts: boolean): Prerequisite | undefined {
    const patch = need.reviewedPatch ?? this.previousReviewedPatch(need);
    if (!patch) return undefined;
    if (revision !== patch.revision)
      {throw new Error('A prerequisite was reviewed against another registered Git revision.');}
    const post =
      scopePosts && need.channel && need.recordAfter
        ? { channel: need.channel, recordAfter: need.recordAfter }
        : undefined;
    if (scopePosts && !post)
      {throw new Error('The reviewed prerequisite no longer has its original forum post.');}
    return { task: need.id, ...patch, ...(post ? { post } : {}) };
  }
  private prerequisites(task: Task, revision: string, scopePosts = this.core.board.transferred()): Prerequisite[] {
    const inputs: Prerequisite[] = [];
    const seen = new Set<string>();
    const visit = (id: string) => {
      if (seen.has(id)) return;
      seen.add(id);
      const need = this.core.board.scopedTask(id);
      if (need.state !== 'completed') throw new Error('A prerequisite is incomplete.');
      for (const ancestor of need.needs) visit(ancestor);
      const input = this.prerequisiteInput(need, revision, scopePosts);
      if (input) inputs.push(input);
    };
    for (const id of task.needs) visit(id);
    return inputs;
  }
  private priorMode(prior: Job): LaunchMode {
    const spec = launchSpec(prior);
    if (spec.candidate) return 'review';
    if (spec.reviewRole) return 'inspect';
    if (spec.planner) return 'plan';
    return this.core.review(prior.id) ? 'pair' : 'launch';
  }
  /** True when this interaction already launched this worker. */
  private replayed({ request, mode }: Launch) {
    const { core } = this;
    const prior = core.db
      .query<Job, [string, string]>('SELECT * FROM board_workers WHERE forum=? AND request=?')
      .get(core.forum, request.request);
    if (!prior) return false;
    if (
      !matchesFields(prior, { actor: request.actor, task: request.task, channel: request.channel, epoch: request.epoch + 1 }) ||
      core.runs.ownerOf(prior.id)?.id !== request.run ||
      mode !== this.priorMode(prior)
    )
      {throw new Error('Interaction already used');}
    return true;
  }
  private plannerSlots({ request, mode }: Launch) {
    const { core } = this;
    const { run } = request;
    if (mode !== 'plan' || !run || !core.runs.planner.plan(run)) return undefined;
    return core.db.query<{slots:number},string[]>('SELECT slots FROM board_runs WHERE id=? AND task=? AND forum=?').get(run, request.task, core.forum) ?? undefined;
  }
  private launchPrerequisites({ request, config, mode }: Launch, task: Task) {
    // Earlier review candidates were produced directly against the registered revision.
    if (mode === 'inspect' || (task.review && !task.review.base)) return [];
    return this.prerequisites(task, config.revision, Boolean(request.run) || this.core.board.transferred());
  }
  private reviewRole({ request, mode }: Launch) {
    if (mode !== 'inspect') return undefined;
    const role = request.run ? this.core.runs.reviewRole(request.run, request.task) : undefined;
    if (!role) throw new Error('The read-only worker requires an active Review task.');
    return role;
  }
  private launchSpecFor(launch: Launch, task: Task) {
    const { core } = this;
    const { config, mode } = launch;
    const prerequisites = this.launchPrerequisites(launch, task);
    const plannerRun = this.plannerSlots(launch);
    if (mode === 'plan' && !plannerRun) throw new Error('This task is not the run’s planner.');
    const reviewRole = this.reviewRole(launch);
    const spec: LaunchSpec = {
      ...workerSpec(config, randomUUID(), Boolean(reviewRole)),
      discussion: core.board.snapshotDiscussion(task),
      candidate: task.review,
      ...(task.review ? {reviewInMetadata:true as const} : {}),
      prerequisites,
      ...(plannerRun ? {planner:plannerRun.slots} : {}),
      ...(reviewRole ? {reviewRole,reviewFormat:2 as const} : {})
    };
    return spec;
  }
  private admit(launch: Launch, task: Task, ticket: string | undefined) {
    const { core } = this;
    const { request, config, mode } = launch;
    const spec = this.launchSpecFor(launch, task);
    const deadline = core.runs.admit(task, request.actor, request.run, Boolean(spec.reviewRole)) ?? Date.now() + config.timeoutMinutes * 60000;
    if (core.runs.workerLoad(request.task).total >= config.maxWorkers) throw slotsInUse();
    if (ticket && (task.state !== 'ready' || task.epoch !== request.epoch || task.assignee))
      {throw new Error('This launch control is out of date.');}
    core.reserve(spec, { actor: request.actor, task: request.task, channel: request.channel, epoch: request.epoch, deadline, ticket: ticket ?? null }, request.request);
    core.runs.attach(request.run, spec.id);
    request.attach?.(spec.id);
    if (mode === 'pair') core.db.query('INSERT INTO board_worker_reviews(implementer) VALUES (?)').run(spec.id);
  }
  private recorded(launch: Launch, task: Task | undefined): Task {
    if (this.core.closed || task?.id !== launch.request.task || !task.recordAfter)
      {throw new Error('Launch workers from the recorded forum task');}
    return task;
  }
  private prepare(launch: Launch, found: Task | undefined, admission: { ticket?: string; draining: boolean }) {
    const task = this.recorded(launch, found);
    if (this.replayed(launch)) return;
    const { config, mode } = launch;
    if ((mode === 'review') !== Boolean(task.review))
      {throw new Error('Use the current task card to launch its worker');}
    if (task.review && config.revision !== task.review.revision)
      {throw new Error('Review requires the original registered Git revision');}
    checkAdmission(admission.draining);
    if (this.core.runs.workerLoad(launch.request.task).total >= config.maxWorkers) throw slotsInUse();
    this.core.board.transaction(() => this.admit(launch, task, admission.ticket));
  }
  private settings(request: WorkerLaunch, mode: LaunchMode): SwarmConfig {
    const config = swarmForLauncher(this.core.bridge.config, request.actor);
    if (!config)
      {throw new Error('Only a configured swarm launcher can start a worker');}
    if (request.version !== swarmLaunchVersion(config))
      {throw new Error('Worker settings have changed. Use the current task card.');}
    if (mode !== 'launch' && mode !== 'inspect' && this.core.bridge.config.artifacts?.enabled === false)
      {throw new Error('A paired review requires file sharing');}
    return config;
  }
  launch(request: WorkerLaunch): void | Promise<void> {
    const { core } = this;
    const mode = request.mode ?? 'launch';
    const launch: Launch = { request, config: this.settings(request, mode), mode };
    const { board } = core;
    if (board.transferred()) {
      return board
        .postAccess(request.actor, request.channel, 'write')
        .then((access) => {
          if (!access) throw new Error('The launcher or original task post is unavailable.');
          return board.reserveNativeWorker(request.task, (task, ticket, draining) => {
            if (task.channel !== request.channel) throw new Error('Launch workers from the recorded forum task');
            this.prepare(launch, task, { ticket, draining });
          });
        })
        .then(() => core.wake());
    }
    this.prepare(launch, board.inThread(request.channel), { draining: false });
    return undefined;
  }
}
