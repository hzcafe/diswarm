import { connectedAt, type Binding, type Turn } from './types.js';
import type { RunSteerTarget } from './board-browser.js';
import { holdsLeaseAtEpoch, type Task } from './board.js';
import type { RunCore } from './swarm-run-core.js';
import { denied, unavailableRun, type Run, type RunMember, type SessionAccess } from './swarm-run-model.js';

/** A steering instruction from the run panel's modal. */
export interface RunSteerRequest { token: string; interaction: string; text: string }
interface SteerRow { stage: string; stop: string | null; epoch: number; post: string; boundary: string; cwd: string; deadline: number }
interface SteerScope { run: Run | null; row: SteerRow | null; task: Task | undefined | null; binding: Binding | undefined }
const inactiveTurn = 'This worker turn is no longer active. Refresh the run panel.';

function steerText(request: RunSteerRequest) {
  const body = request.text.trim();
  if (!request.interaction || !body || body.length > 2000)
    {throw new Error('Supply a steering instruction of 1–2000 characters.');}
  return body;
}
const runsTurn = ([latest]: Array<Pick<Turn, 'id' | 'status'>>, target: RunSteerTarget) =>
  latest?.id === target.turn && latest.status === 'inProgress';

/** Steering a run worker's live turn from the run panel. */
export class RunSteering {
  constructor(private readonly core: RunCore) {}

  private async steerScope(who: RunMember, token: string, access: SessionAccess) {
    const { member, channel } = who;
    const target = this.core.board.browser.load(member, channel, token, unavailableRun, 'runSteer');
    const task = await this.core.taskTarget(who, target.run, target.position, true);
    if (task.id !== target.task || !(await access(member, target.session, 'write'))) throw denied();
    return target;
  }
  private steerRow(member: string, target: RunSteerTarget) {
    return this.core.db
      .query<SteerRow, string[]>(
        `
      SELECT w.stage,w.stop,w.epoch,w.channel AS post,t.boundary,json_extract(w.spec,'$.cwd') AS cwd,w.deadline
      FROM board_workers w JOIN board_run_workers l ON w.id=l.worker
      JOIN board_run_tasks t ON t.run=l.run AND t.task=w.task AND t.channel=w.channel
      WHERE w.forum=? AND w.actor=? AND l.run=? AND w.task=? AND w.id=? AND w.thread=? AND w.turn=?`
      )
      .get(this.core.forum, member, target.run, target.task, target.worker, target.thread, target.turn);
  }
  private launchedBy(member: string, run: Run | null): run is Run {
    return this.core.allowed(member) && !!run && run.actor === member && !!this.core.board.boundTask(run.task, run.channel, run.boundary);
  }
  private sessionMatches(target: RunSteerTarget, row: SteerRow, binding: Binding) {
    const { bridge } = this.core;
    return binding.channelId === target.session && bridge.store.byChannel(target.session)?.threadId === target.thread &&
      binding.cwd === row.cwd && !binding.parentThreadId && bridge.eligible(binding);
  }
  private stillLive(run: Run, row: SteerRow, task: Task, target: RunSteerTarget) {
    const now = Date.now();
    return run.phase === 'active' && this.core.settingsMatch(run) && run.deadline > now && row.deadline > now &&
      row.stage === 'sent' && !row.stop && holdsLeaseAtEpoch(task, 'swarm:' + target.worker, row.epoch);
  }
  private scope(member: string, target: RunSteerTarget): SteerScope {
    const run = this.core.get(target.run);
    const row = this.steerRow(member, target);
    const binding = this.core.bridge.store.binding(target.thread);
    const task = row && this.core.board.boundTask(target.task, row.post, row.boundary);
    return { run, row, task, binding };
  }
  private currentSteerTarget(member: string, target: RunSteerTarget, live: boolean) {
    this.core.assertWritable();
    const { run, row, task, binding } = this.scope(member, target);
    if (!this.launchedBy(member, run) || !row || !task || !binding || !this.sessionMatches(target, row, binding)) throw denied();
    if (live && !this.stillLive(run, row, task, target)) throw new Error(inactiveTurn);
    return { binding, post: row.post, boundary: row.boundary };
  }
  openSteer(member: string, channel: string, run: string, selection: string) {
    const target = this.core.board.browser.load(member, channel, selection, unavailableRun, 'runSteer');
    if (!this.core.allowed(member) || target.run !== run) throw denied();
    // Discord accepts a modal only as the first response to an interaction, within three seconds, so
    // opening one waits on no grant lookup. Submitting it rechecks every live grant.
    return this.core.board.browser.save(member, channel, target);
  }
  async steer(who: RunMember & { name: string }, request: RunSteerRequest, access: SessionAccess) {
    const { core } = this;
    const { member } = who;
    const { token, interaction } = request;
    const body = steerText(request);
    const target = await this.steerScope(who, token, access);
    this.currentSteerTarget(member, target, false);
    const id = 'run-steer-' + token;
    const digest = Bun.SHA256.hash(body, 'hex');
    const prior = core.history.prior(id, target, member, digest);
    if (prior) return prior;
    this.currentSteerTarget(member, target, true);
    const launcher = core.providers.of(target.thread);
    const epoch = launcher.epoch;
    const page = await launcher.turns(target.thread, null);
    if (!runsTurn(page.data, target)) throw new Error(inactiveTurn);
    if (!(await core.workerEligible(target.worker))) throw denied();
    await this.steerScope(who, token, access);
    if (core.closed || !connectedAt(launcher, epoch))
      {throw new Error('The worker connection changed. Open the run panel again.');}
    const reservation = core.history.reserve({ id, interaction, member, digest, target }, () =>
      this.currentSteerTarget(member, target, true)
    );
    if (reservation.outcome) return reservation.outcome;
    const { binding } = reservation;
    try {
      await launcher.steer(binding, { turnId: target.turn, text: body, actor: member, name: who.name.replace(/[\r\n]/g, ' '), id });
      return core.history.finish(id, false);
    } catch (error) {
      if (!launcher.rejected(error)) throw error;
      return core.history.finish(id, true);
    } finally {
      core.wake();
    }
  }
}
