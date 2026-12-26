import { connectedAt, type Thread, type Turn } from './types.js';
import { UnmeteredRun } from './run-budgets.js';
import { pagedItems } from './codex.js';
import { ownsWorker } from './swarm-provider.js';
import type { WorkerLauncher } from './worker-launcher.js';
import type { SwarmCore } from './swarm-core.js';
import { holdsLease, launchSpec, principal, resultMessage, type Job, type JobAt, type LaunchSpec } from './swarm-job.js';

type ObservedTurn = Turn | 'empty' | 'unmatched' | undefined;
interface StopReceipt { reason: string; key: string; message: string }
const idle = (thread: Thread) => thread.status.type === 'idle' || thread.status.type === 'notLoaded';

/** Why a worker stops, and stopping it: the stop note, its slot and any running turn. */
export class WorkerStops {
  constructor(private readonly core: SwarmCore) {}

  async dispatchStop(j: Job) {
    const { core } = this;
    const stopped = core.stopping(j);
    if (stopped) return stopped;
    const guest=core.runs.participation.guest(j.id);
    if(guest && !await core.runs.participation.canWork(guest))return 'The joined worker lost its invitation, audience or heartbeat.';
    return (j.ticket || core.runs.ownerOf(j.id)) && !(await this.launcherAccess(j))
      ? 'The launcher no longer has access to the original task or prerequisite post.'
      : null;
  }
  async stopIfNeeded(j: Job) {
    const reason = await this.dispatchStop(j);
    if (reason) await this.stopJob(j, reason);
    return !!reason;
  }
  private async stopReceipt(j: Job, receipt: StopReceipt) {
    const { core } = this;
    const { reason, key, message } = receipt;
    if (j.ticket || core.runs.ownerOf(j.id)) {
      if (await this.launcherAccess(j)) await core.note(j, key, message);
      await core.finish(j, 'fail', reason);
    } else
      {core.board.transaction(() => {
        void core.finish(j, 'fail', reason);
        void core.note(j, key, message);
      });}
  }
  private async prerequisitesVisible(j: Job, spec: LaunchSpec) {
    for (const ref of spec.prerequisites ?? []) {
      const original = this.core.board.scopedTask(ref.task);
      if (
        !original.channel ||
        (ref.post && (original.channel !== ref.post.channel || original.recordAfter !== ref.post.recordAfter)) ||
        !(await this.core.board.postAccess(j.actor, original.channel, 'read'))
      )
        {return false;}
    }
    return true;
  }
  async launcherAccess(j: Job) {
    const { core } = this;
    if (
      !core.bridge.config.swarm?.launcherUserIds.includes(j.actor) || !(await core.runs.workerAccess(j.id)) ||
      !(await core.board.postAccess(j.actor, j.channel, 'write'))
    )
      {return false;}
    return this.prerequisitesVisible(j, launchSpec(j));
  }
  private releaseOnStop(j: Job, reason: string) {
    const { core } = this;
    if (core.review(j.id)?.candidate) return null;
    if (core.runs.participation.guest(j.id)) return j.id + '-external-release';
    const spec = launchSpec(j);
    if (j.stage === 'sent' || j.retriedDispatch || spec.candidate) return null;
    const run = core.runs.ownerOf(j.id);
    return run?.ending === 'stopped' && run.reason === reason ? j.id + '-unused-release' : null;
  }
  private async finalReading(j: Job, turn: Turn) {
    const { budgets } = this.core.runs;
    if (!budgets.limitFor(j.id)) return;
    try {
      await budgets.sample({...j,turn:turn.id},true);
    } catch (error) {
      if (!(error instanceof UnmeteredRun)) console.error('Final worker budget reading unavailable: '+String(error));
    }
  }
  private async stopSent(j: JobAt<'sent'>, reason: string) {
    const launcher = this.core.launcher(launchSpec(j));
    if (!launcher.connected) return;
    const turn = await this.observedTurn(j);
    if (!turn) return;
    if (typeof turn === 'string') {
      await this.stopReceipt(j, { reason, key: 'dispatch-absent',
        message: `${launcher.name} confirmed the worker is inactive with no matching launch input. The worker slot was released.` });
      return;
    }
    if (turn.status === 'inProgress') {
      await launcher.interrupt(j.thread, turn.id);
      return;
    }
    await this.finalReading(j, turn);
    await this.stopReceipt(j, { reason, key: 'turn-ended', message: `${launcher.name} confirmed the worker turn ended with status ${turn.status}.` });
  }
  async stopJob(j: Job, reason: string): Promise<void> {
    const { core } = this;
    if (!j.stop) {
      core.db.query('UPDATE board_workers SET stop=? WHERE id=?').run(reason, j.id);
      if (j.thread) for (const launcher of core.launchers()) launcher.expireStopped(j.thread);
      if ((!j.ticket && !core.runs.ownerOf(j.id)) || (await this.launcherAccess(j))) await core.note(j, 'stop', reason);
    }
    const release = this.releaseOnStop(j, reason);
    if (release) {
      if (holdsLease(j, core.board.scopedTask(j.task)))
        {await core.board.workerControl({ actor: principal(j.id), request: release, action: 'release', id: j.task, epoch: j.epoch });}
      core.end(j);
      return;
    }
    if (j.stage === 'sent') {
      await this.stopSent(j, reason);
      return;
    }
    await core.finish(j, 'fail', reason);
  }

  private cachedTurn(j: JobAt<'sent'>, spec: LaunchSpec) {
    if (!j.turn) return undefined;
    const cached = this.core.bridge.store.turnState(j.thread, j.turn)?.turn;
    return cached && cached.status !== 'inProgress' && (cached.status !== 'completed' || resultMessage(cached, spec)) ? cached : undefined;
  }
  private async searchHistory(j: JobAt<'sent'>, launcher: WorkerLauncher) {
    let empty = true; let active = false;
    for await (const turn of pagedItems(cursor => launcher.turns(j.thread, cursor, !j.turn))) {
      empty = false;
      if (turn.status === 'inProgress') active = true;
      const matches = j.turn ? turn.id === j.turn : turn.items?.some(i => i.type === 'userMessage' && i.clientId === j.id);
      if (matches) return { turn, empty, active };
    }
    return { turn: undefined, empty, active };
  }
  // A notification can supply the matching turn while a history page is in flight.
  private unanswered(j: JobAt<'sent'>, empty: boolean) {
    if (!this.core.db.query("SELECT 1 FROM board_workers WHERE id=? AND turn IS NULL AND stage='sent'").get(j.id)) return undefined;
    return empty ? 'empty' : 'unmatched';
  }
  private recorded(j: JobAt<'sent'>, turn: Turn) {
    if (!j.turn) this.core.db.query('UPDATE board_workers SET turn=? WHERE id=? AND turn IS NULL').run(turn.id, j.id);
    return turn;
  }
  async observedTurn(j: JobAt<'sent'>): Promise<ObservedTurn> {
    const { core } = this;
    const spec = launchSpec(j);
    const cached = this.cachedTurn(j, spec);
    if (cached) return cached;
    const launcher = core.launcher(spec); const epoch = launcher.epoch;
    let quiet = false;
    if (!j.turn) {
      // Codex serializes this read with turn/start. The paginated history read alone can overtake dispatch.
      const thread = await launcher.read(spec, j.thread);
      if (thread.id !== j.thread || !ownsWorker(spec, thread)) return undefined;
      quiet = idle(thread);
    }
    const history = await this.searchHistory(j, launcher);
    if (history.turn) return this.recorded(j, history.turn);
    if (history.active || !quiet || core.isClosed() || !connectedAt(launcher, epoch)) return undefined;
    return this.unanswered(j, history.empty);
  }
}
