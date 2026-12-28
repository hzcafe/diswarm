import { InvalidReview } from './review-evidence.js';
import { InvalidPipelinePlan } from './pipeline-planner.js';
import { taskEnded, type Task } from './board.js';
import { swarmLaunchVersion, type SwarmConfig } from './config.js';
import type { RunCore } from './swarm-run-core.js';
import type { Run, RunWorkerMode, StepOutcome, Work } from './swarm-run-model.js';

interface TickContext { r: Run; config: SwarmConfig; review: boolean; automatic: boolean }
type StepResult = 'stop' | 'blocked' | 'next';
type MeteredWorker = { id: string; thread: string; turn: string };

function planningActivity(automatic: { document?: unknown } | null, steps: Work[]) {
  if (!automatic || steps[0]?.outcome !== null) return undefined;
  return automatic.document ? 'Publishing the plan' : 'Planning';
}

/** Moves every active run forward: budgets, Review publication, task outcomes and worker launches. */
export class RunReconciler {
  private pending?: Promise<void>;
  private dirty = false;
  private readonly retryAt = new Map<string, number>();
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private readonly core: RunCore) {}

  wake() {
    if (this.core.closed) return;
    this.dirty = true;
    if (this.pending) return;
    this.pending = Promise.resolve()
      .then(() => this.reconcile())
      .finally(() => this.rearm());
  }
  close(): Promise<void> | undefined {
    clearTimeout(this.timer);
    return this.pending;
  }
  private waiting(r: Run) {
    return (this.retryAt.get(r.id) ?? 0) > Date.now() && r.deadline > Date.now() && r.phase === 'active';
  }
  private async reconcile() {
    const { core } = this;
    while (this.dirty && !core.isClosed()) {
      this.dirty = false;
      core.planner.recoverStopped((run, child) => core.appendWork(run, [child], core.work(run).length));
      await core.history.publish(
        (member) => core.allowed(member),
        () => core.closed
      );
      const active = core.db
        .query<Run, string[]>("SELECT * FROM board_runs WHERE forum=? AND phase IN ('active','stopping') ORDER BY started")
        .all(core.forum);
      for (const r of active) {
        if (core.isClosed()) return;
        if (this.waiting(r)) continue;
        this.retryAt.delete(r.id);
        try {
          await this.tick(r);
        } catch (error) {
          this.retryAt.set(r.id, Date.now() + 5000);
          console.error('Swarm run reconciliation', r.id, error instanceof Error ? error.message : String(error));
        }
      }
    }
  }
  private rearm() {
    const { core } = this;
    this.pending = undefined;
    clearTimeout(this.timer);
    const next = core.db
      .query<{ n: number | null }, string[]>("SELECT MIN(deadline) AS n FROM board_runs WHERE forum=? AND phase IN ('active','stopping')")
      .get(core.forum)?.n ?? null;
    const audit = core.history.nextPublication();
    if (core.closed) return;
    if (audit !== null && (next === null || audit < next))
      {this.timer = setTimeout(() => this.wake(), Math.max(20, Math.min(5000, audit - Date.now())));}
    else if (next !== null)
      {this.timer = setTimeout(() => this.wake(), next > Date.now() ? Math.min(5000, Math.max(1, next - Date.now())) : 1000);}
  }

  private acceptedPatch(run: string, task: Task): boolean {
    const patch = task.reviewedPatch;
    if (task.state !== 'completed' || !patch || !task.holder?.startsWith('swarm:')) return false;
    const reviewer = task.holder.slice(6);
    const receipt = this.core.db.query(
      `SELECT 1 FROM board_run_workers l JOIN board_workers w ON w.id=l.worker
       WHERE l.run=? AND w.id=? AND w.task=? AND w.epoch=? AND json_extract(w.spec,'$.candidate.hash')=?
       AND json_extract(w.spec,'$.candidate.entry')=? AND json_extract(w.spec,'$.candidate.revision')=?`
    ).get(run, reviewer, task.id, task.epoch, patch.hash, patch.entry, patch.revision);
    return !!receipt;
  }
  /** Samples each metered worker and reports whether the run is still within its budget. */
  private async sampleMetered(r: Run, metered: MeteredWorker[]) {
    const { core } = this;
    for (const w of metered) {
      if (!await core.meter(r.id, () => core.budgets.sample(w, false))) return false;
      if (core.isClosed() || core.get(r.id)?.phase !== 'active') return false;
      const reason = core.budgets.reached(r.id);
      if (reason) {
        core.budgetStop(r.id, reason);
        return false;
      }
    }
    return true;
  }
  private async withinBudget(r: Run) {
    const { core } = this;
    const reached = core.budgets.reached(r.id);
    if (reached) {
      core.budgetStop(r.id, reached);
      return false;
    }
    const metered = core.db
      .query<MeteredWorker, string[]>(
        `SELECT w.id,w.thread,w.turn FROM board_run_workers l
      JOIN board_workers w ON w.id=l.worker WHERE l.run=? AND w.stage='sent' AND w.turn IS NOT NULL`
      )
      .all(r.id);
    const providers = core.providers.all();
    // Wait for every provider that meters this run's workers before reading any of them.
    if (providers.some((p) => !p.meter.connected && metered.some((w) => p.owns(w.thread)))) return false;
    if (!metered.length && !providers.some((p) => p.meter.connected)) return false;
    const recovering = core.budgets.needsRecovery(r.id);
    if (!(await this.sampleMetered(r, metered)) || core.budgets.needsRecovery(r.id)) return false;
    if (recovering) core.wakeWorkers();
    return true;
  }
  private reviewCheck(r: Run) {
    const { core } = this;
    return () => {
      if (core.closed) throw new Error('Supervisor stopped.');
      core.assertWritable();
      const root = core.board.boundTask(r.task, r.channel, r.boundary);
      if (core.get(r.id)?.phase !== 'active' || r.deadline <= Date.now() || !root || !core.allowed(r.actor) ||
        !core.settingsMatch(r) || taskEnded(root.state))
        {throw new InvalidReview('Review publication lost its original run or post.');}
    };
  }
  /** Publishes a Review's pending steps. False means this tick goes no further. */
  private async publishReview(r: Run) {
    const { core } = this;
    if (core.board.operations().draining) return false;
    const check = this.reviewCheck(r);
    const authorize = async () => {
      if (!(await core.canPublish(r.id, r.channel)))
        {throw new InvalidReview('Review publication lost its original audience.');}
      check();
    };
    try {
      if (await core.planner.publishSteps(r, { check, authorize, attach: (t) => core.attachPlannedTask(r.id, t) })) return true;
      this.dirty = true;
      return false;
    } catch (e) {
      if (!(e instanceof InvalidReview || e instanceof InvalidPipelinePlan)) throw e;
      if (core.get(r.id)?.phase === 'active') core.halt(r, 'failed', e.message);
      return false;
    }
  }
  private fail(r: Run, reason: string): 'stop' {
    this.core.halt(r, 'failed', reason);
    return 'stop';
  }
  private endedOutcome(ctx: TickContext, step: Work, t: Task): StepOutcome | 'stop' {
    const { core } = this;
    const { r } = ctx;
    const planner = step.position === 0 && ctx.automatic;
    if (planner && !core.planner.completed(r, t)) return this.fail(r, t.reason ?? 'The original planner did not complete an accepted work plan.');
    const completed = ctx.review ? core.reviews.completed(r, t) : planner || this.acceptedPatch(r.id, t);
    return completed ? 'completed' : 'failed';
  }
  private outcome(ctx: TickContext, step: Work, t: Task): StepOutcome | 'stop' | null {
    const { core } = this;
    const { r } = ctx;
    if (taskEnded(t.state)) return this.endedOutcome(ctx, step, t);
    const failedNeed = (need: string) =>
      !!core.db.query("SELECT 1 FROM board_run_tasks WHERE run=? AND task=? AND outcome='failed'").get(r.id, need);
    return t.state === 'waiting' && t.needs.some(failedNeed) ? 'failed' : null;
  }
  private launchable(ctx: TickContext, t: Task) {
    const { core } = this;
    const { r } = ctx;
    if (t.state !== 'ready' || core.count(r.id) >= r.slots || core.board.operations().draining) return false;
    if (!ctx.review && !t.review && core.participation.preferred(r.id, t.id)) return false;
    const load = core.workerLoad(t.id);
    return !load.onTask && load.total < ctx.config.maxWorkers;
  }
  private async dispatch(ctx: TickContext, step: Work, t: Task): Promise<StepResult> {
    const { core } = this;
    const { r } = ctx;
    const blockedNeed = (need: string) => ['blocked', 'failed', 'canceled'].includes(core.board.scopedTask(need).state);
    if ((t.state === 'waiting' && t.needs.some(blockedNeed)) || t.state === 'blocked' || t.assignee) return 'blocked';
    if (!this.launchable(ctx, t)) return 'next';
    const mode: RunWorkerMode = ctx.review ? 'inspect' : t.review ? 'review' : step.position === 0 && ctx.automatic ? 'plan' : 'pair';
    await core.launch({
      actor: r.actor, request: 'run-' + r.id + '-' + t.id + '-' + t.epoch, channel: step.channel,
      task: t.id, epoch: t.epoch, version: r.version, mode, run: r.id
    });
    return 'next';
  }
  private prerequisite({ r, review }: TickContext, t: Task): StepResult | 'ready' {
    const prerequisite = review ? this.core.reviews.gate(r, t) : this.core.planner.prerequisite(r, t);
    if (prerequisite === 'lost') {
      return this.fail(r, review
        ? 'A review area or its independent evidence is unavailable.'
        : 'A generated task lost its accepted planner result or original prerequisite.');
    }
    return prerequisite === 'waiting' ? 'next' : 'ready';
  }
  private async step(ctx: TickContext, step: Work): Promise<StepResult> {
    const { core } = this;
    const { r } = ctx;
    if (core.isClosed() || core.get(r.id)?.phase !== 'active') return 'stop';
    if (step.outcome) return 'next';
    if (!(await core.board.postAccess(r.actor, step.channel, 'write'))) return this.fail(r, 'The launcher lost access to a planned task.');
    const t = core.board.boundTask(step.task, step.channel, step.boundary);
    if (!t) return this.fail(r, 'A planned task lost its original post.');
    const prerequisite = this.prerequisite(ctx, t);
    if (prerequisite !== 'ready') return prerequisite;
    const outcome = this.outcome(ctx, step, t);
    if (outcome === 'stop') return 'stop';
    if (!outcome) return this.dispatch(ctx, step, t);
    core.db.query('UPDATE board_run_tasks SET outcome=? WHERE run=? AND task=? AND outcome IS NULL').run(outcome, r.id, t.id);
    step.outcome = outcome;
    return 'next';
  }
  private settle(r: Run, steps: Work[], blocked: boolean, planning: string | undefined) {
    const { core } = this;
    const count = core.count(r.id);
    if (!count && steps.every(step => step.outcome)) {
      if (steps.some(step => step.outcome === 'failed'))
        {core.transition(r.id, 'finish', 'failed', 'Open the failed task in View run to see its outcome.');}
      else core.transition(r.id, 'finish', 'completed', null);
      return;
    }
    const activity = blocked && !count ? 'Blocked' : planning ?? (count ? 'Running' : 'Waiting');
    core.transition(r.id, 'activity', activity);
  }
  /** The swarm settings for a run that passed its deadline, budget and launch checks, or undefined after a halt or wait. */
  private async ready(r: Run): Promise<SwarmConfig | undefined> {
    const { core } = this;
    const config = core.bridge.config.swarm;
    if (r.deadline <= Date.now()) {
      core.halt(r, 'timed-out', 'Run reached its deadline.');
      return undefined;
    }
    if (core.budgets.limits(r.id) && !(await this.withinBudget(r))) return undefined;
    if (!config || !core.allowed(r.actor) || r.version !== swarmLaunchVersion(config) || !(await core.canPublish(r.id, r.channel))) {
      core.halt(r, 'failed', 'Run launch permission, post or repository settings changed.');
      return undefined;
    }
    return config;
  }
  private unpublished(r: Run) {
    return !!this.core.db.query('SELECT 1 FROM board_pipeline_steps WHERE run=? AND task IS NULL').get(r.id);
  }
  private async tick(r: Run) {
    const { core } = this;
    if (!core.board.writerAvailable()) return;
    if (r.phase === 'stopping') {
      core.transition(r.id, 'finish-stop');
      return;
    }
    const config = await this.ready(r);
    if (!config) return;
    const review = core.reviews.active(r.id);
    if (review && this.unpublished(r) && !(await this.publishReview(r))) return;
    const steps = core.work(r.id);
    const automatic = core.planner.plan(r.id);
    const planning = planningActivity(automatic, steps);
    const ctx: TickContext = { r, config, review, automatic: !!automatic };
    let blocked = false;
    for (const step of steps) {
      const result = await this.step(ctx, step);
      if (result === 'stop') return;
      if (result === 'blocked') blocked = true;
    }
    this.settle(r, steps, blocked, planning);
  }
}
