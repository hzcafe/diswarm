import { budgetUsage, type RunBudgets } from './run-budgets.js';
import type { RunSteerTarget } from './board-browser.js';
import type { Task } from './board.js';
import { compact } from './render.js';
import { pageOf } from './pagination.js';
import type { Binding, TokenUsageSnapshot } from './types.js';
import type { RunCore } from './swarm-run-core.js';
import { denied, label, type Run, type RunMember, type RunWorker, type SessionAccess, type VisibleSession, type Work } from './swarm-run-model.js';

type SessionRow = Omit<VisibleSession, 'steer'> & { target?: RunSteerTarget };
interface Viewer { member: string; access: SessionAccess; metered: boolean }
interface StepTally {
  readings: Array<ReturnType<RunBudgets['visible']>>;
  tokens: number; measured: number; first: number; last: number;
  sessions: SessionRow[];
}
interface JobScope { r: Run; step: Work; t: Task; viewer: Viewer }
type VisibleStep = Awaited<ReturnType<RunView['visibleStep']>>;

const jobsQuery = `
        SELECT w.id, w.turn, w.thread, w.stage, json_extract(w.spec,'$.cwd') AS cwd,
          CASE json_extract(w.spec,'$.reviewRole')
            WHEN 'find' THEN 'Finder' WHEN 'verify' THEN 'Verifier' WHEN 'report' THEN 'Reporter'
            ELSE CASE WHEN json_extract(w.spec,'$.planner') IS NOT NULL THEN 'Planner'
              WHEN v.reviewer=w.id OR json_extract(w.spec,'$.candidate') IS NOT NULL THEN 'Reviewer'
              ELSE 'Implementer' END
          END AS role
        FROM board_workers w JOIN board_run_workers l ON l.worker=w.id
        LEFT JOIN board_worker_reviews v ON v.reviewer=w.id WHERE l.run=? AND w.task=? ORDER BY w.rowid DESC
      `;

function addUsage(tally: StepTally, usage: TokenUsageSnapshot | null | undefined) {
  if (!usage) return;
  tally.tokens += usage.total.totalTokens;
  tally.measured++;
  if (!Number.isSafeInteger(usage.reportedAt) || usage.reportedAt <= 0) return;
  tally.first = Math.min(tally.first, usage.reportedAt);
  tally.last = Math.max(tally.last, usage.reportedAt);
}

const total = (steps: Array<NonNullable<VisibleStep>['task']>, field: 'tokens' | 'measured' | 'workers') =>
  steps.reduce((s, v) => s + v[field], 0);

function reportTimes(work: Array<{ first: number; last: number }>) {
  const lastReport = work.reduce((latest, step) => Math.max(latest, step.last), 0);
  return {
    firstReport: lastReport ? work.reduce((earliest, step) => Math.min(earliest, step.first), Infinity) : undefined,
    lastReport: lastReport || undefined,
  };
}

/** The run panel: each visible task, its worker sessions and usage. */
export class RunView {
  constructor(private readonly core: RunCore) {}

  private async visibleSession(binding: Binding, job: RunWorker, viewer: Viewer) {
    return !binding.parentThreadId && binding.cwd === job.cwd && (await viewer.access(viewer.member, binding.channelId)) &&
      this.core.bridge.store.binding(binding.threadId)?.channelId === binding.channelId;
  }
  private maySteer(scope: JobScope, job: RunWorker) {
    const { r, t, viewer: { member } } = scope;
    return job.stage === 'sent' && !!job.turn && r.phase === 'active' && r.actor === member && this.core.allowed(member) &&
      t.state === 'claimed' && t.holder === 'swarm:' + job.id;
  }
  private async countJob(tally: StepTally, scope: JobScope, job: RunWorker) {
    const { r, step, t, viewer } = scope;
    const { thread, turn } = job;
    if (!thread) return;
    const binding = this.core.bridge.store.binding(thread);
    if (!binding || !(await this.visibleSession(binding, job, viewer))) return;
    if (viewer.metered && turn) tally.readings.push(this.core.budgets.visible(job.id, turn));
    addUsage(tally, this.core.bridge.store.tokenUsage(binding.threadId));
    if (tally.sessions.length === 2) return;
    const canSteer = turn && this.maySteer(scope, job) && await viewer.access(viewer.member, binding.channelId, 'write');
    const target = canSteer ? {
      kind: 'runSteer' as const, run: r.id, worker: job.id, task: t.id, position: step.position,
      role: job.role, thread, turn, session: binding.channelId
    } : undefined;
    tally.sessions.push({ channel: binding.channelId, role: job.role, stage: job.stage, target });
  }
  private async visibleStep(r: Run, step: Work, viewer: Viewer) {
    const { board } = this.core;
    if (!(await board.postAccess(viewer.member, step.channel, 'read'))) return undefined;
    const t = board.boundTask(step.task, step.channel, step.boundary);
    if (!t) return undefined;
    const jobs = this.core.db.query<RunWorker, [string, string]>(jobsQuery).all(r.id, t.id);
    const tally: StepTally = { readings: [], tokens: 0, measured: 0, first: Infinity, last: 0, sessions: [] };
    for (const job of jobs) await this.countJob(tally, { r, step, t, viewer }, job);
    if (!board.boundTask(step.task, step.channel, step.boundary) || !(await board.postAccess(viewer.member, step.channel, 'read'))) return undefined;
    const { readings, first, last, tokens, measured, sessions } = tally;
    return { readings, first, last, task: {
      task: t.id, position: step.position, channel: step.channel, title: compact(t.text, 96), state: step.outcome ?? t.state,
      workers: jobs.length, measured, tokens, sessions
    } };
  }
  private async *visibleWork(r: Run, viewer: Viewer) {
    for (const step of this.core.work(r.id)) {
      const visible = await this.visibleStep(r, step, viewer);
      if (visible) yield visible;
    }
  }
  private find(who: RunMember, id: string | undefined) {
    if (id) return this.core.get(id);
    return this.core.db.query<Run, [string, string, string]>(
      'SELECT * FROM board_runs WHERE forum=? AND channel=? AND boundary=? ORDER BY started DESC,rowid DESC LIMIT 1'
    ).get(this.core.forum, who.channel, this.core.board.inThread(who.channel)?.recordAfter ?? '');
  }
  private canStop(current: Run, r: Run, member: string) {
    return current.phase === 'active' && r.actor === member && this.core.allowed(member) && this.core.board.writerAvailable();
  }
  async view(who: RunMember, id?: string, page = 0, sessionAccess: SessionAccess = async () => false) {
    const { core } = this;
    const { member, channel } = who;
    const r = this.find(who, id);
    if (!r) throw denied();
    await core.access(r, member, channel);
    const limits = core.budgets.limits(r.id);
    const work = await Array.fromAsync(this.visibleWork(r, { member, access: sessionAccess, metered: !!limits }));
    const visible = work.map(step => step.task);
    await core.access(r, member, channel);
    const current = core.current(r.id);
    const window = pageOf(visible, 5, page);
    return {
      id: r.id,
      objective: r.objective,
      repository: r.repository,
      revision: r.revision,
      workerModel: core.model(r),
      budget: limits ? { limits, ...budgetUsage(work.flatMap(step => step.readings)) } : undefined,
      scenario: core.reviews.active(r.id) ? 'Review' : 'Pipeline',
      slots: r.slots,
      deadline: r.deadline,
      status: label(current),
      reason: current.reason,
      canStop: this.canStop(current, r, member),
      page: window.index,
      more: window.more,
      tasks: window.items.map((task) => ({
        ...task,
        sessions: task.sessions.map(
          ({ target, ...session }): VisibleSession => ({
            ...session,
            steer: target && core.board.browser.save(member, channel, target)
          })
        )
      })),
      tokens: total(visible, 'tokens'),
      measured: total(visible, 'measured'),
      ...reportTimes(work),
      workers: total(visible, 'workers')
    };
  }
}
