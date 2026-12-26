import type { Task } from './board.js';
import type { SwarmCore } from './swarm-core.js';
import type { WorkerStops } from './swarm-stop.js';
import type { WorkerHandoffs } from './swarm-handoff.js';
import type { DispatchContext, WorkerDispatch } from './swarm-dispatch.js';
import type { WorkerResults } from './swarm-settle.js';
import { launchSpec, leaseEnd, principal, renewAt, type Job, type JobAt, type LaunchSpec, type Review } from './swarm-job.js';
import { currentStage, stageWrites } from './swarm-job-stages.js';

/** The parts of the supervisor that each move a job through some of its stages. */
export interface AdvanceParts { stops: WorkerStops; handoffs: WorkerHandoffs; dispatch: WorkerDispatch; results: WorkerResults }

/** An implementer's accepted candidate that has no reviewer yet. */
function acceptedCandidate(j: Job, review: Review | undefined) {
  if (review?.implementer !== j.id || review.reviewer || !review.candidate) return undefined;
  return { review, candidate: review.candidate };
}

/** Moves one worker job to its next stage. */
export class WorkerAdvance {
  constructor(private readonly core: SwarmCore, private readonly parts: AdvanceParts) {}

  /** A reviewer reserved after its implementer takes over the implementer's claim. */
  private inheritsClaim(j: Job, task: Task, previous: Review | undefined): previous is Review {
    return previous?.reviewer === j.id && task.state === 'claimed' &&
      task.holder === principal(previous.implementer) && task.epoch === j.epoch - 1;
  }
  private async takeOver(j: JobAt<'admitting'>, task: Task, implementer: string, stop: string | null) {
    const { core } = this;
    if (
      j.request !== implementer + '-review' ||
      !core.db
        .query(
          "SELECT 1 FROM board_workers WHERE id=? AND forum=? AND ticket=? AND task=? AND stage='ended' AND epoch=?"
        )
        .get(implementer, j.forum, j.ticket, j.task, task.epoch)
    )
      {throw new Error('The reviewer reservation has no matching implementer.');}
    await core.board.workerControl({ actor: principal(implementer), request: implementer + '-handoff', action: stop ? 'fail' : 'release', id: j.task, epoch: task.epoch, result: stop ?? undefined });
    return core.board.readTask(j.task);
  }
  private claimable(j: Job, task: Task) {
    const actor = principal(j.id);
    return (task.state === 'ready' || task.holder === actor) && !task.assignee &&
      task.epoch === (task.holder === actor ? j.epoch : j.epoch - 1);
  }
  private async decline(j: JobAt<'admitting'>, task: Task, stop: string | null) {
    const actor = principal(j.id);
    if (task.holder === actor && stop) await this.parts.stops.stopJob(j, stop);
    else if (task.holder === actor) await this.core.finish(j, 'fail', stop ?? 'Launch eligibility changed.');
    else this.core.end(j);
  }
  private async admitting(j: JobAt<'admitting'>, found: Task) {
    const { core } = this;
    let task = found;
    const stop = await this.parts.stops.dispatchStop(j);
    const previous = core.review(j.id);
    if (this.inheritsClaim(j, task, previous)) task = await this.takeOver(j, task, previous.implementer, stop);
    if (stop || !this.claimable(j, task)) {
      await this.decline(j, task, stop);
      return;
    }
    const claimed = await core.board.workerControl({ actor: principal(j.id), request: j.request, action: 'claim', id: j.task, epoch: j.epoch - 1 });
    stageWrites.claimed(core.db, j.id, renewAt(leaseEnd(claimed)));
    core.dirty.add(j.id);
  }
  private async renew(j: Job) {
    const { core } = this;
    if (j.thread) core.liveTurns.delete(j.thread);
    const renewed = await core.board.workerControl({ actor: principal(j.id), request: j.id + '-renew-' + j.renewAt, action: 'renew', id: j.task, epoch: j.epoch });
    core.db
      .query('UPDATE board_workers SET renewAt=? WHERE id=?')
      .run(renewAt(leaseEnd(renewed)), j.id);
  }
  /** The candidate an independent reviewer checks, or `unavailable` when its receipt is gone. */
  private submission(j: Job, spec: LaunchSpec, review: Review | undefined) {
    if (spec.candidate || review?.reviewer !== j.id) return spec.candidate;
    const { hash } = review;
    const receipt = this.core.candidateEntry(review.implementer, hash);
    if (!receipt || hash === null) return 'unavailable';
    return { entry: receipt.seq, revision: spec.revision, hash };
  }
  private context(j: Job, task: Task, spec: LaunchSpec): Omit<DispatchContext, 'submission'> {
    const { core } = this;
    const launcher = core.launcher(spec);
    // A run's model belongs to one provider. Workers of the other provider keep their default model.
    const requested = core.runs.model(core.runs.ownerOf(j.id));
    const selection = requested && (requested.provider ?? 'codex') === launcher.kind ? requested : undefined;
    return { task, spec, launcher, review: core.review(j.id), requested, selection, guest: core.runs.participation.guest(j.id) };
  }
  private async retryDispatch(j: JobAt<'sent'>, ctx: DispatchContext, turn: 'empty' | 'unmatched') {
    const { core } = this;
    if (await this.parts.stops.stopIfNeeded(j)) return undefined;
    if (turn === 'unmatched' || j.retriedDispatch)
      {return core.finish(j, 'fail', `${ctx.launcher.name} could not confirm the worker input. Its slot was released.`);}
    await core.note(
      j,
      'retry-dispatch',
      `${ctx.launcher.name} confirmed the original session is empty. Retrying the worker input in that session.`
    );
    stageWrites.retryDispatch(core.db, j.id);
    core.dirty.add(j.id);
    return undefined;
  }
  private async observe(j: JobAt<'sent'>, ctx: DispatchContext) {
    const { core, parts } = this;
    const active = core.liveTurns.get(j.thread);
    if (j.turn && active?.id === j.turn && active.status === 'inProgress') return undefined;
    const turn = await parts.stops.observedTurn(j);
    if (!turn) return undefined;
    if (typeof turn === 'string') return this.retryDispatch(j, ctx, turn);
    if (turn.status === 'inProgress') return undefined;
    if (await parts.stops.stopIfNeeded(j)) return undefined;
    return parts.results.settle(j, turn, ctx);
  }
  private async proceed(j: Job, ctx: DispatchContext) {
    if (j.stage === 'sent') return this.observe(j, ctx);
    if (j.stage !== 'reserved' && j.stage !== 'starting' && j.stage !== 'bound') return undefined;
    const bound = j.stage === 'bound' ? { job: j, startedOn: undefined } : await this.parts.dispatch.openSession(j, ctx);
    return bound && this.parts.dispatch.dispatch(bound.job, ctx, bound.startedOn);
  }
  async advance(j: Job): Promise<void> {
    const { core, parts } = this;
    const task = j.ticket ? await core.board.readTask(j.task) : core.board.scopedTask(j.task);
    if (core.isClosed() || currentStage(core.db, j.id) !== j.stage) return undefined;
    if (j.stage === 'admitting') return this.admitting(j, task);
    if (await parts.stops.stopIfNeeded(j)) return undefined;
    if (j.renewAt <= Date.now()) await this.renew(j);
    return this.resume(j, task);
  }
  private async externalSubmission(j: Job, spec: LaunchSpec, guest: DispatchContext['guest']) {
    if (guest?.hash) await this.parts.handoffs.handoff(j, spec, 'Submitted by agent:' + this.core.externalAgent(j.id) + '.', guest.hash);
  }
  /** The stages after admission, once the lease is current. */
  private async resume(j: Job, task: Task): Promise<void> {
    const { core, parts } = this;
    const spec = launchSpec(j);
    const ctx = this.context(j, task, spec);
    const accepted = acceptedCandidate(j, ctx.review);
    if (accepted && !core.isClosed()) return parts.handoffs.reserveReviewer(j, spec, accepted.review, accepted.candidate);
    if (j.stage === 'external') return this.externalSubmission(j, spec, ctx.guest);
    if ((!ctx.guest && !ctx.launcher.connected) || core.isClosed()) return undefined;
    const submission = this.submission(j, spec, ctx.review);
    if (submission === 'unavailable') return core.finish(j, 'fail', 'The original candidate entry is unavailable for review.');
    return this.proceed(j, { ...ctx, submission });
  }
}
