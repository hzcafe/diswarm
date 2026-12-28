import { addColumns } from './sqlite-columns.js';
import type { Store } from './store.js';
import type { Binding } from './types.js';

export const maxUsageContinuations = 3;
const maxResetDelay = 24 * 60 * 60 * 1000;

export interface UsageContinuation {
  threadId: string;
  inputId: string;
  owner: string;
  cwd: string;
  channelId: string;
  cursor: string;
  token: ReturnType<typeof crypto.randomUUID>;
  resetsAt: number;
  attempt: number;
  phase: 'waiting' | 'dispatched';
  /** Why the turn stopped: the usage limit, or a restart of the bridge that ran it. */
  reason: 'usage' | 'restart';
}

/** The input a continuation resumes, when it may run, and why the turn stopped. */
export interface ContinuationRequest {
  inputId: string;
  cursor: string;
  resetsAt: number;
  attempt: number;
  reason?: UsageContinuation['reason'];
}

/** A continuation was sent and the process stopped before the agent confirmed it. */
export const turnedOff = 'Automatic continuation was turned off. Send a message to continue.';
export const lostContact = (agent: string) => `Diswarm lost contact after dispatching the continuation. ${agent} may already have acted. Check the session before continuing.`;
export class UsageContinuations {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  constructor(private readonly store: Store, private readonly due: (wait: UsageContinuation) => void) {
    addColumns(store.db, 'usage_continuations', { reason: "TEXT NOT NULL DEFAULT 'usage'" });
  }

  get(threadId: string): UsageContinuation | null {
    return this.store.db.query<UsageContinuation, [string]>('SELECT * FROM usage_continuations WHERE threadId = ?').get(threadId);
  }

  pending(threadId: string, token: string): UsageContinuation | undefined {
    const wait = this.get(threadId);
    return wait?.phase === 'waiting' && wait.token === token ? wait : undefined;
  }

  schedule(binding: Binding, request: ContinuationRequest): UsageContinuation | undefined {
    const { inputId, cursor, resetsAt, attempt, reason = 'usage' } = request;
    const delay = resetsAt - Date.now();
    // A harness without an owner serves every allowed contributor.
    const owner = binding.harness?.owner ?? '';
    if (!Number.isSafeInteger(resetsAt) || delay <= 0 || delay > maxResetDelay || attempt > maxUsageContinuations) return undefined;
    const wait: UsageContinuation = { threadId: binding.threadId, inputId, owner, cwd: binding.cwd,
      channelId: binding.channelId, cursor, token: crypto.randomUUID(), resetsAt, attempt, phase: 'waiting', reason };
    if (this.hasNewerInput(wait)) return undefined;
    this.store.db.query(`INSERT INTO usage_continuations
      (threadId,inputId,owner,cwd,channelId,cursor,token,resetsAt,attempt,phase,reason) VALUES (?,?,?,?,?,?,?,?,?,'waiting',?)`)
      .run(wait.threadId, inputId, wait.owner, wait.cwd, wait.channelId, cursor, wait.token, resetsAt, attempt, reason);
    this.arm(wait);
    return wait;
  }

  hasNewerInput(wait: UsageContinuation): boolean {
    return !!this.store.db.query(`SELECT 1 FROM inputs WHERE threadId = ? AND
      (length(id), id) > (length(?), ?) LIMIT 1`).get(wait.threadId, wait.cursor, wait.cursor);
  }

  /** The waiting continuation a Cancel button names, for a session that may still use it. */
  cancellable(threadId: string, token: string, allowed: (wait: UsageContinuation) => boolean): UsageContinuation {
    const wait = this.pending(threadId, token);
    if (!wait || !allowed(wait)) throw new Error('This automatic continuation is no longer pending.');
    return wait;
  }

  /** What becomes of a continuation the previous process left behind. `end` closes it with the reason its card shows. */
  restore(wait: UsageContinuation, agent: string, enabled: boolean, end: (text: string) => void): void {
    if (wait.phase === 'dispatched') end(lostContact(agent));
    else if (!enabled) end(turnedOff);
    else this.arm(wait);
  }

  arm(wait: UsageContinuation): void {
    clearTimeout(this.timers.get(wait.token));
    const timer = setTimeout(() => {
      this.timers.delete(wait.token);
      this.due(wait);
    }, Math.max(0, wait.resetsAt - Date.now()));
    this.timers.set(wait.token, timer);
  }

  claim(wait: UsageContinuation): boolean {
    return !!this.store.db.query("UPDATE usage_continuations SET phase = 'dispatched' WHERE token = ? AND phase = 'waiting'").run(wait.token).changes;
  }

  forget(wait: UsageContinuation): void {
    clearTimeout(this.timers.get(wait.token));
    this.timers.delete(wait.token);
    this.store.db.query('DELETE FROM usage_continuations WHERE token = ?').run(wait.token);
  }

  stop(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
