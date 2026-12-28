import type { Config } from './config.js';
import { readThread, readTurns, RpcError, threadQueue } from './codex.js';
import { message } from './render.js';
import type { Store } from './store.js';
import { isSwarmWorker } from './swarm-provider.js';
import { connectedAt, type AccountRateLimits, type Binding, type CodexPort, type Turn } from './types.js';
import { maxUsageContinuations, turnedOff, UsageContinuations, type UsageContinuation } from './usage-continuations.js';

export interface ContinuationHost {
  config: Config;
  codex: CodexPort;
  store: Store;
  serial(task: () => Promise<void>): Promise<void>;
  flush(): Promise<void>;
  inProject(binding: Binding | undefined): Binding | undefined;
  owns(binding: Binding | undefined): boolean;
  stopped(): boolean;
  log(text: string): void;
}

const superseded = 'New work in this session superseded the automatic continuation.';

/**
 * A turn that failed on the usage limit is continued when the exhausted allowance resets, up to
 * three times in a row. The wait ends instead when anything else happens in the session first.
 */
export class CodexContinuations {
  private readonly waits: UsageContinuations;

  constructor(private readonly host: ContinuationHost) {
    this.waits = new UsageContinuations(host.store, wait => void this.continueAtReset(wait).catch(error => host.log('Usage continuation: ' + String(error))));
  }
  private get continues(): boolean { return this.host.config.harnesses?.codex?.autoContinueAtUsageLimit === true; }
  private continuationKey(wait: UsageContinuation): string { return 'usage-continuation:' + wait.token; }

  /** Pick up the waits of the sessions this harness owns after a start. */
  restore(): void {
    for (const binding of this.host.store.bindings()) {
      const wait = this.host.owns(binding) ? this.waits.get(binding.threadId) : null;
      if (!wait) continue;
      // Discord messages sent while the bridge was down may not be read yet, so a reset this close is not trusted.
      if (wait.phase === 'waiting' && this.continues && wait.resetsAt - Date.now() < 60_000) this.endWait(wait, 'Diswarm restarted too close to the reset to continue safely. Send a message to continue.');
      else this.waits.restore(wait, 'Codex', this.continues, text => this.endWait(wait, text));
    }
  }
  stop(): void { this.waits.stop(); }

  endWait(wait: UsageContinuation, text: string): void {
    this.host.store.db.transaction(() => {
      this.waits.forget(wait);
      this.host.store.revise(this.continuationKey(wait), message(text));
    })();
    void this.host.flush();
  }
  cancel(binding: Binding, token: string): void {
    this.endWait(this.waits.cancellable(binding.threadId, token, () => this.host.owns(binding)), 'Automatic continuation cancelled.');
  }
  /** End a waiting continuation for the reason given. Returns false when none is waiting. */
  cancelWaiting(threadId: string, text: string): boolean {
    const wait = this.waits.get(threadId);
    if (wait?.phase !== 'waiting') return false;
    this.endWait(wait, text);
    return true;
  }
  /** A newer Discord message supersedes a waiting continuation. */
  checkNewerInput(threadId: string): void {
    const wait = this.waits.get(threadId);
    if (wait?.phase === 'waiting' && this.waits.hasNewerInput(wait)) this.endWait(wait, 'A newer message superseded the automatic continuation.');
  }

  /** When every exhausted allowance resets, if Codex says. A swarm worker's failed turn is left to the swarm. */
  private async resetTime(binding: Binding): Promise<{ worker: true } | { worker: false; resetsAt?: number }> {
    try {
      const thread = await readThread(this.host.codex, binding.threadId);
      // The swarm decides what happens to a worker whose turn failed.
      if (isSwarmWorker(thread)) return { worker: true };
      const { rateLimits } = await this.host.codex.request<AccountRateLimits>('account/rateLimits/read', { excludeResetCreditDetails: true });
      const resets = [rateLimits?.primary, rateLimits?.secondary].flatMap(w => w && w.usedPercent >= 100 && typeof w.resetsAt === 'number' ? [w.resetsAt * 1000] : []);
      return resets.length ? { worker: false, resetsAt: Math.max(...resets) } : { worker: false };
    } catch (error) {
      this.host.log(`Usage limit reset for ${binding.threadId}: ${String(error)}`);
      return { worker: false };
    }
  }
  private eligibleFailure(binding: Binding, turn: Turn): boolean {
    return this.continues && !binding.parentThreadId && turn.status === 'failed' && turn.error?.codexErrorInfo === 'usageLimitExceeded';
  }
  /** The turn that follows a dispatched continuation settles it, whatever its outcome. Returns the attempt a new wait would be. */
  private settlePrior(binding: Binding, turn: Turn): number {
    const prior = this.waits.get(binding.threadId);
    if (prior?.phase !== 'dispatched') return 1;
    this.endWait(prior, turn.status === 'completed' ? 'Continued after the usage limit reset.' : 'The continued turn ended as ' + turn.status + '.');
    return prior.attempt + 1;
  }
  /** Discord messages newer than this one supersede the continuation. */
  private inputCursor(threadId: string): string {
    return this.host.store.db.query<{ id: string }, [string]>('SELECT id FROM inputs WHERE threadId = ? ORDER BY length(id) DESC, id DESC LIMIT 1').get(threadId)?.id ?? '0';
  }
  async afterUsageLimit(binding: Binding, turn: Turn): Promise<void> {
    const attempt = this.settlePrior(binding, turn);
    if (!this.eligibleFailure(binding, turn)) return;
    const notice = (text: string) => { this.host.store.enqueue('usage-limit:' + binding.threadId + ':' + turn.id, binding.channelId, message(text)); };
    if (attempt > maxUsageContinuations) { notice('Usage limit reached after three automatic continuations. Send a message to continue.'); return; }
    const epoch = this.host.codex.epoch;
    const reset = await this.resetTime(binding);
    if (reset.worker) return;
    const { resetsAt } = reset;
    if (!connectedAt(this.host.codex, epoch)) return;
    const wait = resetsAt === undefined ? undefined : this.waits.schedule(binding, { inputId: turn.id, cursor: this.inputCursor(binding.threadId), resetsAt, attempt });
    if (!wait) { notice('Usage limit reached. No automatic continuation is scheduled. Send a message to continue.'); return; }
    this.host.store.enqueue(this.continuationKey(wait), binding.channelId, message(
      `Usage limit reached. Continuing automatically <t:${Math.ceil(wait.resetsAt / 1000)}:R> (attempt ${wait.attempt} of ${maxUsageContinuations}).`,
      undefined, [{ id: 'dx:cancel-continue:' + wait.token, label: 'Cancel', style: 'secondary' }]));
    void this.host.flush();
  }

  /** End or drop a due continuation that is blocked. Returns true when it was settled here. */
  private settledBlocked(wait: UsageContinuation): boolean {
    const binding = this.host.inProject(this.host.store.binding(wait.threadId));
    if (!binding || binding.channelId !== wait.channelId || binding.cwd !== wait.cwd) { this.waits.forget(wait); return true; }
    if (!this.continues) { this.endWait(wait, turnedOff); return true; }
    if (!this.host.codex.connected) { this.endWait(wait, 'Codex was not connected at the reset time. Send a message to continue.'); return true; }
    if (this.waits.hasNewerInput(wait)) { this.endWait(wait, 'A newer message superseded the automatic continuation.'); return true; }
    return false;
  }
  /** Continue only the turn that hit the limit, and only if nothing has run since, in any client. Returns false after ending the wait. */
  private async stillCurrent(wait: UsageContinuation, epoch: string): Promise<boolean> {
    const page = await readTurns(this.host.codex, wait.threadId, { limit: 1, itemsView: 'notLoaded', sortDirection: 'desc' });
    const thread = await readThread(this.host.codex, wait.threadId);
    if (!connectedAt(this.host.codex, epoch)) { this.endWait(wait, 'Codex reconnected at the reset time. Send a message to continue.'); return false; }
    if (page.data[0]?.id !== wait.inputId || thread.status.type !== 'idle' || thread.canAcceptDirectInput === false || this.waits.hasNewerInput(wait))
      {this.endWait(wait, superseded); return false;}
    return true;
  }
  private async dispatch(wait: UsageContinuation): Promise<void> {
    const epoch = this.host.codex.epoch;
    let dispatched = false;
    try {
      if (!await this.stillCurrent(wait, epoch) || !this.waits.claim(wait)) return;
      dispatched = true;
      await threadQueue(this.host.codex, wait.threadId).submit('continue-' + wait.token, 'Continue the interrupted task from where you left off.', 'all');
      this.host.store.revise(this.continuationKey(wait), message('Reset reached. Continuing the interrupted task.'));
      void this.host.flush();
    } catch (error) {
      this.host.log(`Usage continuation ${wait.threadId}: ${String(error)}`);
      // A refusal is certain. Anything else after dispatch may have reached Codex.
      if (!dispatched || error instanceof RpcError) this.endWait(wait, 'Codex could not continue the interrupted task. Send a message to continue.');
      else this.endWait(wait, 'Diswarm lost contact after dispatching the continuation. Codex may already have acted. Check the session before continuing.');
    }
  }
  private async continueAtReset(wait: UsageContinuation): Promise<void> {
    if (this.host.stopped()) return;
    await this.host.serial(async () => {
      if (this.host.stopped() || !this.waits.pending(wait.threadId, wait.token)) return;
      if (!this.settledBlocked(wait)) await this.dispatch(wait);
    });
  }
}
