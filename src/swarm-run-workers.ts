import type { ReviewCandidate, Task } from './board.js';
import type { RunCore } from './swarm-run-core.js';
import { denied, type Run } from './swarm-run-model.js';

/** Which workers a run admits, keeps and stops. */
export class RunWorkerGate {
  constructor(private readonly core: RunCore) {}

  private runOpen(owner: Run, actor: string) {
    const { core } = this;
    return owner.phase === 'active' && !core.budgets.reached(owner.id) && !core.budgets.needsRecovery(owner.id) &&
      owner.actor === actor && owner.deadline > Date.now() && core.settingsMatch(owner) &&
      !!core.board.boundTask(owner.task, owner.channel, owner.boundary);
  }
  private taskOpen(owner: Run, task: Task, inspect: boolean) {
    const { core } = this;
    return core.planner.prerequisite(owner, task) === 'ready' && core.reviews.active(owner.id) === inspect &&
      (!inspect || core.reviews.gate(owner, task) === 'ready') && core.count(owner.id) < owner.slots &&
      !!core.db
        .query('SELECT 1 FROM board_run_tasks WHERE run=? AND task=? AND channel=? AND boundary=? AND outcome IS NULL')
        .get(owner.id, task.id, task.channel, task.recordAfter ?? null);
  }
  private reviewInRun(owner: Run, task: Task, review: ReviewCandidate) {
    return !!this.core.db
      .query(
        `SELECT 1 FROM board_worker_reviews v JOIN board_run_workers parent ON parent.worker=v.implementer JOIN board_workers w ON w.id=v.implementer
      WHERE parent.run=? AND w.task=? AND v.hash=? AND json_extract(v.candidate,'$.entry')=? AND json_extract(v.candidate,'$.revision')=?`
      )
      .get(owner.id, task.id, review.hash, review.entry, review.revision);
  }
  // Called inside the same transaction that reserves the worker and its lease.
  admit(task: Task, actor: string, runId?: string, inspect = false): number | undefined {
    const owner = this.core.owning(task.id);
    if (!owner && !runId) return undefined;
    if (!owner || owner.id !== runId || !this.runOpen(owner, actor) || !this.taskOpen(owner, task, inspect))
      {throw new Error('This task belongs to a run or its launch control is stale.');}
    if (task.review && !this.reviewInRun(owner, task, task.review))
      {throw new Error('The pending review belongs to a different run.');}
    return owner.deadline;
  }
  attach(run: string | undefined, worker: string) {
    if (run) this.core.db.query('INSERT INTO board_run_workers(worker,run) VALUES(?,?)').run(worker, run);
  }
  inherit(implementer: string, reviewer: string) {
    this.core.db
      .query('INSERT INTO board_run_workers(worker,run) SELECT ?,run FROM board_run_workers WHERE worker=?')
      .run(reviewer, implementer);
  }
  private taskStopping(r: Run, task: Task) {
    const { core } = this;
    if (core.reviews.active(r.id) && core.reviews.gate(r, task) !== 'ready')
      {return 'A Review source or its accepted evidence changed.';}
    if (core.planner.prerequisite(r, task) !== 'ready')
      {return 'The generated task lost its original planning prerequisite.';}
    return null;
  }
  stopping(worker: string, task?: Task) {
    const { core } = this;
    const r = core.ownerOf(worker);
    if (!r) return null;
    const exhausted = core.budgets.reached(r.id);
    if (exhausted) return exhausted;
    if (r.phase !== 'active' || r.deadline <= Date.now() || !core.board.boundTask(r.task, r.channel, r.boundary))
      {return r.reason ?? 'Run ended or its original post is unavailable.';}
    return task ? this.taskStopping(r, task) : null;
  }
  async workerAccess(worker: string) {
    const { core } = this;
    const r = core.ownerOf(worker);
    if (!r) return true;
    if (core.reviews.active(r.id)) {
      const w = core.db.query<{ task: string }, string[]>('SELECT task FROM board_workers WHERE id=?').get(worker);
      if (!w || !(await core.reviews.audience(r, w.task, r.actor))) return false;
    }
    return (await core.board.postAccess(r.actor, r.channel, 'write')) && !!core.board.boundTask(r.task, r.channel, r.boundary);
  }
  async stop(member: string, channel: string, id: string) {
    const { core } = this;
    const r = core.get(id);
    if (!r) throw denied();
    await core.access(r, member, channel, true);
    if (!core.board.boundTask(r.task, channel, r.boundary)) throw denied();
    core.halt(r, 'stopped', 'Stopped by the run launcher.');
    core.wake();
    core.wakeWorkers();
  }
}
