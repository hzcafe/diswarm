import type { RunBudgets } from './run-budgets.js';
import type { RunParticipation } from './run-participation.js';
import type { PipelinePlanner } from './pipeline-planner.js';
import type { ReviewScenario } from './review-scenario.js';
import type { Task } from './board.js';
import type { WorkerModel } from './models.js';
import { RunCore, type SwarmRunsOptions } from './swarm-run-core.js';
import { RunReconciler } from './swarm-run-tick.js';
import { RunLaunches, type RunOptions, type RunOrigin } from './swarm-run-start.js';
import { RunGuidanceDesk, type RunGuidance } from './swarm-run-guidance.js';
import { RunSteering, type RunSteerRequest } from './swarm-run-steer.js';
import { RunWorkerGate } from './swarm-run-workers.js';
import { RunView } from './swarm-run-view.js';
import type { Run, RunMember, RunStart, SessionAccess } from './swarm-run-model.js';

export type { LaunchRunWorker, Run, RunMember, RunStart, RunWorkerLaunch, RunWorkerMode, WorkerLaunch } from './swarm-run-model.js';
export type { SwarmRunsOptions } from './swarm-run-core.js';
export type { RunOptions, RunOrigin } from './swarm-run-start.js';
export type { RunGuidance } from './swarm-run-guidance.js';
export type { RunSteerRequest } from './swarm-run-steer.js';

/** Pipeline and Review runs: one launcher's set of tasks, its workers, budget and deadline. */
export class SwarmRuns {
  readonly budgets: RunBudgets;
  readonly participation: RunParticipation;
  readonly reviews: ReviewScenario;
  readonly planner: PipelinePlanner;
  private readonly core: RunCore;
  private readonly reconciler: RunReconciler;
  private readonly launches: RunLaunches;
  private readonly guidance: RunGuidanceDesk;
  private readonly steering: RunSteering;
  private readonly workers: RunWorkerGate;
  private readonly panel: RunView;
  private readonly steerChanged = () => this.wake();
  constructor(options: SwarmRunsOptions) {
    this.core = new RunCore(options, () => this.wake());
    this.reconciler = new RunReconciler(this.core);
    this.launches = new RunLaunches(this.core);
    this.guidance = new RunGuidanceDesk(this.core);
    this.steering = new RunSteering(this.core);
    this.workers = new RunWorkerGate(this.core);
    this.panel = new RunView(this.core);
    this.budgets = this.core.budgets;
    this.participation = this.core.participation;
    this.reviews = this.core.reviews;
    this.planner = this.core.planner;
    options.bridge.store.runSteerChanged.addEventListener('change', this.steerChanged);
  }
  reviewRole(id: string, task: string) {
    const run = this.core.get(id);
    return run && run.phase === 'active' ? this.reviews.role(run, task)?.role : undefined;
  }
  modelChoices(who: RunMember, field: string, query: string, selected: string | null) {
    return this.launches.modelChoices(who, field, query, selected);
  }
  model(run: Run | null): WorkerModel | undefined {
    return this.core.model(run);
  }
  canPublish(id: string, channel: string) {
    return this.core.canPublish(id, channel);
  }
  workerLoad(task: string) {
    return this.core.workerLoad(task);
  }
  start(origin: RunOrigin, start: RunStart, options: RunOptions = {}) {
    return this.launches.start(origin, start, options);
  }
  addReviewArea(who: RunMember, id: string, area: { request: string; path: string; focus: string }) {
    return this.launches.addReviewArea(who, id, area);
  }
  readReview(member: string, channel: string, id: string) {
    return this.launches.readReview(member, channel, id);
  }
  add(who: RunMember, id: string, addition: { request: string; tasks: string[] }) {
    return this.launches.add(who, id, addition);
  }
  invite(who: RunMember, run: string, invitation: { task: string; agent: string; request: string }) {
    return this.guidance.invite(who, run, invitation);
  }
  openGuidance(member: string, channel: string, id: string, position: number) {
    return this.guidance.openGuidance(member, channel, id, position);
  }
  preserveGuidance(who: RunMember, run: string, position: number, text: string) {
    return this.guidance.preserveGuidance(who, run, position, text);
  }
  guidanceDraft(member: string, channel: string, token: string) {
    return this.guidance.guidanceDraft(member, channel, token);
  }
  guide(who: RunMember, id: string, guidance: RunGuidance) {
    return this.guidance.guide(who, id, guidance);
  }
  guidanceEntries(worker: string, task: string): ReadonlyMap<number, string> | undefined {
    return this.guidance.guidanceEntries(worker, task);
  }
  openSteer(member: string, channel: string, run: string, selection: string) {
    return this.steering.openSteer(member, channel, run, selection);
  }
  steer(who: RunMember & { name: string }, request: RunSteerRequest, access: SessionAccess) {
    return this.steering.steer(who, request, access);
  }
  admit(task: Task, actor: string, runId?: string, inspect = false) {
    return this.workers.admit(task, actor, runId, inspect);
  }
  attach(run: string | undefined, worker: string) {
    this.workers.attach(run, worker);
  }
  inherit(implementer: string, reviewer: string) {
    this.workers.inherit(implementer, reviewer);
  }
  ownerOf(worker: string) {
    return this.core.ownerOf(worker);
  }
  stopping(worker: string, task?: Task) {
    return this.workers.stopping(worker, task);
  }
  workerAccess(worker: string) {
    return this.workers.workerAccess(worker);
  }
  view(who: RunMember, id?: string, page = 0, sessionAccess?: SessionAccess) {
    return this.panel.view(who, id, page, sessionAccess);
  }
  stop(member: string, channel: string, id: string) {
    return this.workers.stop(member, channel, id);
  }
  meter(run: string, sample: () => Promise<void>) {
    return this.core.meter(run, sample);
  }
  budgetStop(run: string, reason?: string) {
    this.core.budgetStop(run, reason);
  }
  wake() {
    this.reconciler.wake();
  }
  async close() {
    this.core.bridge.store.runSteerChanged.removeEventListener('change', this.steerChanged);
    this.core.closed = true;
    await this.reconciler.close();
  }
  attachPlannedTask(run: string, task: Task) {
    this.core.attachPlannedTask(run, task);
  }
}
