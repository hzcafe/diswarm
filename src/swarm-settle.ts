import { readWorkerReport } from './worker-report.js';
import { InvalidPipelinePlan } from './pipeline-planner.js';
import { InvalidReview, roleName, type ReviewRole } from './review-evidence.js';
import { visibleMessage } from './render.js';
import type { Turn } from './types.js';
import type { SwarmCore } from './swarm-core.js';
import type { WorkerStops } from './swarm-stop.js';
import type { WorkerHandoffs } from './swarm-handoff.js';
import type { DispatchContext } from './swarm-dispatch.js';
import { resultMessage, type JobAt, type LaunchSpec } from './swarm-job.js';

type Report = NonNullable<ReturnType<typeof readWorkerReport>>;
type Guarded<T> = { value: T; error?: never } | { error: string; value?: never };
const actions = { completed: 'complete', blocked: 'ask', failed: 'fail' } as const;

/** A Review or plan that the worker's evidence no longer supports becomes a failure, not a retry. */
async function guarded<T>(work: () => Promise<T>): Promise<Guarded<T>> {
  try {
    return { value: await work() };
  } catch (error) {
    if (error instanceof InvalidReview || error instanceof InvalidPipelinePlan) return { error: error.message };
    throw error;
  }
}

function workerResult(turn: Turn, spec: LaunchSpec) {
  const message = resultMessage(turn, spec);
  return message && visibleMessage(message) ? readWorkerReport(message.text) : undefined;
}

/** Publishing a finished worker turn's result to its task. */
export class WorkerResults {
  constructor(private readonly core: SwarmCore, private readonly stops: WorkerStops, private readonly handoffs: WorkerHandoffs) {}

  private async finalBudget(j: JobAt<'sent'>, turn: Turn) {
    const { runs } = this.core;
    const budget = runs.budgets.limitFor(j.id);
    if (!budget) return true;
    const sampled = await runs.meter(budget.run, () => runs.budgets.sample({ ...j, turn: turn.id }, true));
    if (!sampled || this.core.isClosed()) return false;
    runs.budgetStop(budget.run);
    return !(await this.stops.stopIfNeeded(j));
  }
  private async acceptReview(j: JobAt<'sent'>, turn: Turn, spec: LaunchSpec, report: Report) {
    const { core } = this;
    const run = core.ownerRun(j);
    const guard = async () => {
      const reason = await this.stops.dispatchStop(j);
      if (core.isClosed() || !core.board.writerAvailable())
        {throw new Error('Review supervisor stopped or the task writer is parked.');}
      if (reason || core.stopping(j)) throw new InvalidReview('The Review worker lost access to its original evidence or task.');
    };
    return core.runs.reviews.accept(run, { job: j, turn: turn.id, spec, output: report }, guard);
  }
  private async settleReview(j: JobAt<'sent'>, turn: Turn, { spec, role }: { spec: LaunchSpec; role: ReviewRole }, report: Report) {
    const { core } = this;
    if (report.status !== 'completed') {return core.finish(j, actions[report.status],
      roleName[role] + ' reported ' + report.status + '. See the worker session for details.');}
    const accepted = await guarded(() => this.acceptReview(j, turn, spec, report));
    return accepted.error === undefined ? core.finish(j, 'complete', accepted.value) : core.finish(j, 'fail', accepted.error);
  }
  private async expandPlan(j: JobAt<'sent'>, turn: Turn, report: Report) {
    const { core } = this;
    const run = core.ownerRun(j);
    const check = () => {
      if (core.isClosed() || core.stopping(j) || !core.board.writerAvailable() ||
          !core.db.query("SELECT 1 FROM board_workers WHERE id=? AND thread=? AND turn=? AND stage='sent' AND stop IS NULL")
            .get(j.id,j.thread,turn.id)) throw new Error('The planning turn is no longer available.');
    };
    const authorize = async () => {
      if (!(await this.stops.launcherAccess(j))) throw new InvalidPipelinePlan('The planner lost access to its goal or prerequisite post.');
      check();
    };
    return core.runs.planner.expand(run, { worker: j.id, thread: j.thread, turn: turn.id, tasks: report.tasks },
      { check, authorize, attach: child => core.runs.attachPlannedTask(run.id, child) });
  }
  /** False when the plan is not yet published in full, or failed. */
  private async planned(j: JobAt<'sent'>, turn: Turn, report: Report) {
    const expanded = await guarded(() => this.expandPlan(j, turn, report));
    if (expanded.error !== undefined) {
      await this.core.finish(j, 'fail', expanded.error);
      return false;
    }
    if (!expanded.value) this.core.dirty.add(j.id);
    return expanded.value;
  }
  async settle(j: JobAt<'sent'>, turn: Turn, ctx: DispatchContext) {
    const { core } = this;
    const { spec } = ctx;
    if (!(await this.finalBudget(j, turn))) return undefined;
    if (turn.status !== 'completed') return core.finish(j, 'fail', `Worker turn ${turn.status}.`);
    const report = workerResult(turn, spec);
    if (!report) return core.finish(j, 'fail', 'The worker finished without a valid shared result. Check its session for details.');
    return this.publish(j, turn, ctx, report);
  }
  private async publish(j: JobAt<'sent'>, turn: Turn, ctx: DispatchContext, report: Report) {
    const { core } = this;
    const { spec, review, submission } = ctx;
    if (review?.implementer === j.id && report.status === 'completed') return this.handoffs.handoff(j, spec, report.summary);
    if (spec.reviewRole) return this.settleReview(j, turn, { spec, role: spec.reviewRole }, report);
    if (spec.planner && report.status === 'completed' && !(await this.planned(j, turn, report))) return undefined;
    return core.finish(j, actions[report.status], report.summary, report.status === 'failed' ? undefined : submission);
  }
}
