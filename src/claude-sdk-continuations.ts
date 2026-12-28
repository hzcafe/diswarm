import type { SDKRateLimitInfo } from '@anthropic-ai/claude-agent-sdk';
import { restartSettledMs } from './claude-query.js';
import type { ClaudeGoals } from './claude-sdk-goals.js';
import { inputFor, runningTurnMeta, type ClaudeCore, type CutOffTurn, type Live } from './claude-sdk-state.js';
import type { Binding } from './types.js';
import { lostContact, maxUsageContinuations, UsageContinuations, type UsageContinuation } from './usage-continuations.js';

const restartDelayMs = 500;
/** How long a continuation after a restart keeps trying while the previous Claude process still holds the session. */
const restartGraceMs = 20_000;
const superseded = 'A newer message superseded the automatic continuation.';
type History = 'clear' | 'newer' | 'unknown';

function savedInput(saved: string): string | undefined {
  const turn: unknown = JSON.parse(saved);
  return typeof turn === 'object' && turn !== null && 'inputId' in turn && typeof turn.inputId === 'string' ? turn.inputId : undefined;
}

/** Continuations after a usage limit resets, and after a restart cut a turn off. */
export class ClaudeContinuations {
  readonly waits: UsageContinuations;

  constructor(private readonly core: ClaudeCore, private readonly goals: ClaudeGoals) {
    this.waits = new UsageContinuations(core.store, wait => void this.resumeAtReset(wait).catch((error: unknown) => core.log('Usage continuation: ' + String(error))));
  }
  private get store() { return this.core.store; }
  private get settings() { return this.core.settings; }

  tracks(threadId: string, inputId: string): boolean {
    return this.waits.get(threadId)?.inputId === inputId;
  }
  matches(binding: Binding, wait: UsageContinuation): boolean {
    const { owner } = this.core;
    return this.core.owns(binding) && binding.harness?.owner === owner && wait.owner === owner
      && binding.threadId === wait.threadId && wait.threadId === this.core.id + '/' + binding.harness.nativeId
      && binding.channelId === wait.channelId && binding.cwd === wait.cwd && this.core.host.eligible(binding)
      && this.core.host.config.allowedUserIds.includes(owner);
  }
  private endWait(binding: Binding, wait: UsageContinuation, text: string): void {
    this.store.db.transaction(() => {
      this.waits.forget(wait);
      this.core.publish(binding, wait.inputId, { status: 'interrupted', text });
      this.goals.change(binding, 'paused');
    })();
    this.core.flush();
  }
  cancelWaiting(binding: Binding, text: string): boolean {
    const live = this.core.lives.get(binding.threadId);
    if (live?.limitedTurn) {
      this.core.publish(binding, live.limitedTurn.inputId, { status: 'interrupted', text });
      live.limitedTurn = undefined;
      this.goals.change(binding, 'paused');
      this.core.flush();
      return true;
    }
    const wait = this.waits.get(binding.threadId);
    if (wait?.phase !== 'waiting') return false;
    this.endWait(binding, wait, text);
    return true;
  }
  /** True when a newer message supersedes what is waiting to continue. */
  supersededByInput(binding: Binding): boolean {
    const wait = this.waits.get(binding.threadId);
    return !!this.core.lives.get(binding.threadId)?.limitedTurn || (wait?.phase === 'waiting' && this.waits.hasNewerInput(wait));
  }
  cancel(binding: Binding, token: string): void {
    this.endWait(binding, this.waits.cancellable(binding.threadId, token, wait => this.matches(binding, wait)), 'Automatic continuation cancelled.');
  }

  /** Pick up, after a start, the wait or the cut-off turn of a session this harness owns. */
  restore(binding: Binding): void {
    const cut = this.cutOffTurn(binding);
    let wait = this.waits.get(binding.threadId);
    // A continuation that was running when the bridge stopped is itself the turn to pick up again.
    if (cut && wait?.phase === 'dispatched' && this.settings.autoContinueAfterRestart && this.matches(binding, wait)) { this.waits.forget(wait); wait = null; }
    if (!wait) { if (cut) this.continueAfterRestart(binding, cut); return; }
    this.restoreWait(binding, wait);
  }
  /**
   * A session the Claude host kept running was not cut off, and a continuation it was given is its running turn.
   * Only a wait for a usage limit's reset is still to come.
   */
  restoreHosted(binding: Binding): void {
    const wait = this.waits.get(binding.threadId);
    if (wait?.phase === 'waiting') this.restoreWait(binding, wait);
  }
  private restoreWait(binding: Binding, kept: UsageContinuation): void {
    if (!this.matches(binding, kept)) { this.waits.forget(kept); return; }
    const enabled = kept.reason === 'restart' ? this.settings.autoContinueAfterRestart : this.settings.autoContinueAtUsageLimit;
    this.waits.restore(kept, 'Claude', Boolean(enabled), text => this.endWait(binding, kept, text));
  }
  /** Read and clear the record of the turn that was running when the bridge last stopped. */
  private cutOffTurn(binding: Binding): CutOffTurn | undefined {
    const saved = this.store.getMeta(runningTurnMeta + binding.threadId);
    if (!saved) return undefined;
    this.store.setMeta(runningTurnMeta + binding.threadId, '');
    try { return JSON.parse(saved); } catch { return undefined; }
  }
  /**
   * A Codex turn carries on in its daemon while the bridge restarts, as a Claude turn does in `diswarm claude-host`. Otherwise it ends with the
   * bridge, so with `autoContinueAfterRestart` the session is asked to continue it, under the same
   * checks as a continuation after a usage limit: nothing newer in the thread, and at most three in a row.
   * Three in a row stops a turn that keeps bringing the bridge down. A turn that worked for a while
   * before a restart is not such a turn, so a long task outlives any number of restarts, as on Codex.
   */
  private continueAfterRestart(binding: Binding, cut: CutOffTurn): void {
    const settled = typeof cut.since === 'number' && Date.now() - cut.since >= restartSettledMs;
    const attempt = settled ? 1 : cut.attempt + 1;
    const wait = this.settings.autoContinueAfterRestart && attempt <= maxUsageContinuations
      ? this.waits.schedule(binding, { inputId: cut.inputId, cursor: cut.cursor, resetsAt: Date.now() + restartDelayMs, attempt, reason: 'restart' }) : undefined;
    // The card can already say the turn failed, for example when the setting was turned on while Diswarm was stopped.
    if (wait) this.store.reopenResponse(cut.inputId);
    this.core.publish(binding, cut.inputId, wait
      ? { status: 'paused', cancelContinuation: wait.token, text: `Diswarm restarted during this turn. Continuing it shortly (attempt ${attempt} of ${maxUsageContinuations}).` }
      : { status: 'failed', text: '', error: 'Diswarm restarted during this turn. Send a message to continue.' });
  }
  /** Record the running turn by its newest input, which is the one continued after a restart, as with a usage limit. */
  markRunning(live: Live): void {
    const latest = live.latest;
    if (!latest || !live.turn.includes(latest.uuid)) return;
    const turn: CutOffTurn = { inputId: inputFor(live, latest.uuid), cursor: latest.cursor, attempt: this.restartAttempt(live.key, latest.uuid), since: Date.now() };
    // A turn keeps the time it first started under this attempt, however often Claude announces it.
    const known = this.savedTurn(live.key);
    if (known.inputId === turn.inputId && known.attempt === turn.attempt && typeof known.since === 'number') turn.since = known.since;
    this.store.setMeta(runningTurnMeta + live.key, JSON.stringify(turn));
  }
  /** The attempt of a continuation after a restart that this turn is, or 0. */
  private restartAttempt(threadId: string, uuid: string): number {
    const prior = this.waits.get(threadId);
    return prior?.phase === 'dispatched' && prior.reason === 'restart' && prior.token === uuid ? prior.attempt : 0;
  }
  private savedTurn(threadId: string): Partial<CutOffTurn> {
    try { return JSON.parse(this.store.getMeta(runningTurnMeta + threadId) || '{}'); } catch { return {}; }
  }

  /** Schedule the continuation of a usage-limited turn once its reset time is known. Returns whether it was scheduled. */
  scheduleLimitedTurn(live: Live, binding: Binding): boolean {
    const turn = live.limitedTurn;
    if (!turn || !live.resetsAt || live.latest?.uuid !== turn.uuid) return false;
    const wait = this.waits.schedule(binding, { inputId: turn.inputId, cursor: live.latest.cursor, resetsAt: live.resetsAt, attempt: turn.attempt });
    if (!wait) return false;
    live.limitedTurn = undefined;
    this.core.publish(binding, turn.inputId, { status: 'usageLimited', cancelContinuation: wait.token,
      text: `Usage limit reached. Continuing automatically <t:${Math.ceil(wait.resetsAt / 1000)}:R> (attempt ${wait.attempt} of ${maxUsageContinuations}).` });
    return true;
  }
  updateReset(live: Live, binding: Binding, info: SDKRateLimitInfo): void {
    const reset = info.resetsAt;
    live.resetsAt = info.status === 'rejected' && !info.errorCode && typeof reset === 'number'
      ? (reset > 1e11 ? reset : reset * 1000) : undefined;
    const changed = this.store.db.transaction(() => {
      const wait = this.waits.get(binding.threadId);
      if (wait?.phase === 'waiting' && info.status === 'rejected' && live.resetsAt !== wait.resetsAt && live.latest) {
        this.waits.forget(wait);
        live.limitedTurn = { uuid: live.latest.uuid, inputId: wait.inputId, attempt: wait.attempt };
        this.core.publish(binding, wait.inputId, { status: 'usageLimited', text: 'Claude updated the usage limit. Send a message to continue.' });
      }
      if (!live.limitedTurn) return false;
      this.scheduleLimitedTurn(live, binding);
      return true;
    })();
    if (changed) this.core.flush();
  }
  /** After a usage-limited result, schedule the continuation on the last input's card. */
  limitResult(live: Live, binding: Binding, limited: { last: string; inputId: string; targets: string[]; prior: UsageContinuation | null }): void {
    const { last, inputId, targets, prior } = limited;
    this.goals.change(binding, 'usageLimited', targets);
    const count = prior?.token === last ? prior.attempt : 0;
    if (count >= maxUsageContinuations) {
      this.core.publish(binding, inputId, { status: 'failed', text: 'Usage limit reached after three automatic continuations. Send a message to continue.' });
      return;
    }
    live.limitedTurn = { uuid: last, inputId, attempt: count + 1 };
    if (!this.scheduleLimitedTurn(live, binding)) this.core.publish(binding, inputId, { status: 'usageLimited', text: 'Usage limit reached. No automatic continuation is scheduled. Send a message to continue.' });
  }
  /** The input a closing session's running turn continues from after a restart, ending any other dispatched continuation. */
  closing(live: Live, binding: Binding): string | undefined {
    const saved = this.core.isStopped() && this.settings.autoContinueAfterRestart ? this.store.getMeta(runningTurnMeta + live.key) : null;
    const resumes = saved ? savedInput(saved) : undefined;
    const wait = this.waits.get(binding.threadId);
    // A continuation Claude already started is the turn to pick up after the restart. Any other one may or may not have arrived.
    if (wait?.phase === 'dispatched' && wait.inputId !== resumes) {
      live.pending.delete(wait.token);
      this.endWait(binding, wait, lostContact('Claude'));
    }
    return resumes;
  }

  private async history(wait: UsageContinuation): Promise<History> {
    try { return await this.core.host.hasUserInputAfter(wait.channelId, wait.cursor, wait.owner) ? 'newer' : 'clear'; }
    catch { return 'unknown'; }
  }
  /** Reopen the session for a due continuation, or end the wait. Returns nothing when the wait was settled here. */
  private async reopen(binding: Binding, wait: UsageContinuation): Promise<Live | undefined> {
    try { return await this.core.ensure(binding); }
    catch (error) {
      // Just after a restart the Claude process of the stopped bridge can still be exiting and holds the session.
      if (wait.reason === 'restart' && Date.now() - wait.resetsAt < restartGraceMs && await this.core.sdk.openElsewhere(this.core.nativeIn(binding)))
        {this.waits.arm({ ...wait, resetsAt: Date.now() + 1000 }); return undefined;}
      this.endWait(binding, wait, 'Could not reopen the Claude session: ' + String(error).replace(/\.$/, '') + '. Send a message to continue.');
      return undefined;
    }
  }
  private dispatch(live: Live, binding: Binding, wait: UsageContinuation): void {
    if (!this.waits.claim(wait)) return;
    live.latest = { uuid: wait.token, cursor: wait.cursor };
    live.pending.set(wait.token, { kind: 'input', inputId: wait.inputId });
    live.inbox.send('Continue the interrupted task from where you left off.', { uuid: wait.token });
    this.core.publish(binding, wait.inputId, wait.reason === 'restart'
      ? { status: 'paused', text: 'Diswarm is back. Waiting for Claude to continue the turn.' }
      : { status: 'usageLimited', text: 'Reset reached. Continuing the interrupted task.' });
    this.core.flush();
  }
  /** The session of a due continuation, or nothing after the wait was dropped or ended. */
  private dueBinding(wait: UsageContinuation, history: History): Binding | undefined {
    const binding = this.store.binding(wait.threadId);
    if (!binding || !this.matches(binding, wait)) { this.waits.forget(wait); return undefined; }
    if (history === 'unknown') { this.endWait(binding, wait, 'Diswarm could not verify recent Discord messages. Send a message to continue.'); return undefined; }
    if (history === 'newer' || this.waits.hasNewerInput(wait)) { this.endWait(binding, wait, superseded); return undefined; }
    return binding;
  }
  private async continueDue(wait: UsageContinuation, history: History): Promise<void> {
    if (this.core.isStopped() || !this.waits.pending(wait.threadId, wait.token)) return;
    const binding = this.dueBinding(wait, history);
    if (!binding) return;
    const live = await this.reopen(binding, wait);
    if (!live) return;
    if (this.core.isStopped()) { this.core.close(live, 'Diswarm stopped.'); return; }
    if (live.pending.size || this.waits.hasNewerInput(wait)) { this.endWait(binding, wait, superseded); return; }
    this.dispatch(live, binding, wait);
  }
  private async resumeAtReset(wait: UsageContinuation): Promise<void> {
    if (this.core.isStopped()) return;
    const history = await this.history(wait);
    await this.core.host.serial(() => this.continueDue(wait, history));
  }
}
