import { totalResponseTokens } from './claude-query.js';
import type { ClaudeCore, Live } from './claude-sdk-state.js';
import { Goals, type GoalBackend, type GoalChange } from './goals.js';
import type { Binding, ThreadGoal } from './types.js';

interface GoalRun {
  goal: ThreadGoal; tokensAtStart: number; trigger?: string;
  /**
   * The bridge cleared Claude's own goal, to pause it or because its token budget ran out.
   */
  held?: true;
}
const heldGoalMeta = 'claude-sdk:goal-held:';

/** A prompt the bridge sends itself. `now` ends the running turn at its next tool boundary; `quiet` shows only a failure. */
export interface BridgePrompt { text: string; interactionId?: string; now?: boolean; quiet?: boolean }
export type SendPrompt = (binding: Binding, prompt: BridgePrompt) => Promise<string>;

/** Goals set with Claude's `/goal`, tracked from the command until Claude lets the session stop. */
export class ClaudeGoals {
  readonly goals: Goals;
  private readonly runs = new Map<string, GoalRun | null>();

  constructor(private readonly core: ClaudeCore, private readonly send: SendPrompt) {
    this.goals = new Goals(core.store, this.backend());
  }
  private get store() { return this.core.store; }

  /** A `/goal` sent to Claude, from the goal card or typed in the thread, starts or ends the tracked goal. */
  noteCommand(binding: Binding, argument: string, trigger: string, publish = true): void {
    if (!argument) return;
    this.store.setMeta(heldGoalMeta + binding.threadId, '');
    if (/^(clear|stop|off|reset|none|cancel)$/i.test(argument)) {
      this.runs.set(binding.threadId, null);
      const live = this.core.lives.get(binding.threadId);
      if (live?.latest?.uuid === trigger) live.latest = undefined;
    }
    else {
      const now = Math.floor(Date.now() / 1000);
      this.runs.set(binding.threadId, { trigger, tokensAtStart: this.tokensNow(binding),
        goal: { threadId: binding.threadId, objective: argument, status: 'active', tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: now, updatedAt: now } });
    }
    // The goal card's own actions publish their result; a typed `/goal` updates the card here.
    if (publish) void this.goals.read(binding, true).catch(() => {});
  }
  /** The session's tokens so far, including the responses of the turn now running. */
  private tokensNow(binding: Binding): number {
    const running = this.core.lives.get(binding.threadId)?.responses;
    return (this.store.tokenUsage(binding.threadId)?.total.totalTokens ?? 0) + totalResponseTokens(running);
  }
  /** The goal this bridge tracks. After a restart the last published goal is the record; Claude keeps its goal in the session. */
  private tracked(binding: Binding): GoalRun | null {
    const existing = this.runs.get(binding.threadId);
    if (existing !== undefined) return existing;
    const stored = this.store.goalCard(binding.threadId)?.goal;
    const run: GoalRun | null = stored ? { goal: stored, tokensAtStart: this.tokensNow(binding) - stored.tokensUsed,
      ...(this.store.getMeta(heldGoalMeta + binding.threadId) ? { held: true as const } : {}) } : null;
    this.runs.set(binding.threadId, run);
    return run;
  }
  private current(binding: Binding): ThreadGoal | null {
    const run = this.tracked(binding);
    return run && this.measured(binding, run);
  }
  private measured(binding: Binding, run: GoalRun): ThreadGoal {
    const now = Math.floor(Date.now() / 1000);
    const used = Math.max(0, this.tokensNow(binding) - run.tokensAtStart);
    const active = run.goal.status === 'active';
    return { ...run.goal, tokensUsed: active ? used : run.goal.tokensUsed,
      timeUsedSeconds: active ? run.goal.timeUsedSeconds + Math.max(0, now - run.goal.updatedAt) : run.goal.timeUsedSeconds, updatedAt: now };
  }
  /** The tracked goal, for a change that needs one. */
  private required(binding: Binding): { run: GoalRun; goal: ThreadGoal } {
    const run = this.tracked(binding);
    if (!run) throw new Error('There is no goal to change. Create one first.');
    return { run, goal: this.measured(binding, run) };
  }
  change(binding: Binding, status: 'active' | 'usageLimited' | 'paused', targets?: string[]): void {
    const run = this.tracked(binding);
    // A held goal is not running in Claude, so a new turn or a usage limit does not change it.
    if (!run || run.held) return;
    const previous = run.goal;
    if (previous.status === status || previous.status === 'complete' || previous.status === 'blocked') return;
    if (run.trigger && !targets?.includes(run.trigger)) return;
    const goal = this.measured(binding, run);
    const updated = { ...goal, status };
    this.runs.set(binding.threadId, { goal: updated, tokensAtStart: this.tokensNow(binding) - goal.tokensUsed });
    this.goals.updated(binding, updated);
  }
  /** Stop Claude pursuing the goal but keep it, with its usage, for Resume. The caller sends `/goal clear`. */
  private hold(binding: Binding, status: 'paused' | 'budgetLimited'): void {
    const goal = { ...this.required(binding).goal, status };
    this.runs.set(binding.threadId, { goal, tokensAtStart: this.tokensNow(binding) - goal.tokensUsed, held: true });
    this.store.setMeta(heldGoalMeta + binding.threadId, '1');
    this.goals.updated(binding, goal);
  }
  /** Claude's goal has no budget of its own, so the bridge counts the tokens and ends the goal's turn when they run out. */
  enforceBudget(binding: Binding): void {
    const run = this.tracked(binding);
    if (!run || run.held || run.goal.status !== 'active' || run.goal.tokenBudget === null) return;
    if (this.measured(binding, run).tokensUsed < run.goal.tokenBudget) return;
    this.hold(binding, 'budgetLimited');
    void this.send(binding, { text: '/goal clear', now: true, quiet: true }).catch((error: unknown) => this.core.log('Claude goal budget: ' + String(error)));
  }
  /**
   * While a goal is active, Claude's goal check blocks every stop until it judges the condition met
   * or unreachable. So a turn that ends normally after the goal was sent ends the goal, and one that
   * Claude ended at its Stop hook cap leaves it blocked. An interrupted or failed turn leaves it active.
   */
  settle(live: Live, binding: Binding, answered: string[], unfinished: boolean): void {
    const blocked = live.goalBlocked;
    live.goalBlocked = false;
    const run = this.tracked(binding);
    if (!run || run.held || run.goal.status !== 'active') return;
    // Turns that ended before the goal command's own turn are not checked against the goal.
    if (run.trigger) {
      if (!answered.includes(run.trigger)) return;
      run.trigger = undefined;
    }
    if (unfinished) return;
    run.goal = { ...this.measured(binding, run), status: blocked ? 'blocked' : 'complete' };
    this.goals.read(binding, true).catch(() => {});
  }
  private async create(binding: Binding, change: Extract<GoalChange, { objective: string }>, interactionId?: string) {
    const id = await this.send(binding, { text: '/goal ' + change.objective, interactionId });
    this.noteCommand(binding, change.objective, id, false);
    const created = this.required(binding).run;
    created.goal = { ...created.goal, tokenBudget: change.tokenBudget };
    return this.required(binding).goal;
  }
  private async resume(binding: Binding, run: GoalRun, interactionId?: string) {
    // Claude starts the goal again from its condition. The usage so far stays on the card.
    const goal = { ...this.measured(binding, run), status: 'active' as const };
    const id = await this.send(binding, { text: '/goal ' + goal.objective, interactionId });
    this.runs.set(binding.threadId, { goal, tokensAtStart: this.tokensNow(binding) - goal.tokensUsed, trigger: id });
    this.store.setMeta(heldGoalMeta + binding.threadId, '');
  }
  private async update(binding: Binding, change: Exclude<GoalChange, { objective: string }>, interactionId?: string) {
    const { run, goal } = this.required(binding);
    if (run.goal.status === 'complete') throw new Error('There is no goal to change. Create one first.');
    if (change.tokenBudget !== undefined) {
      const budgeted = { ...goal, tokenBudget: change.tokenBudget };
      this.runs.set(binding.threadId, { ...run, goal: budgeted, tokensAtStart: this.tokensNow(binding) - budgeted.tokensUsed });
    } else if (change.status === 'paused') {
      if (run.held) throw new Error('This goal is already stopped. Choose Resume to continue it.');
      this.hold(binding, 'paused');
      await this.send(binding, { text: '/goal clear', interactionId, now: true, quiet: true });
    } else await this.resume(binding, run, interactionId);
    // A lowered budget may already be spent.
    this.enforceBudget(binding);
    return this.required(binding).goal;
  }
  private backend(): GoalBackend {
    return {
      name: 'Claude', epoch: 'claude', connected: true, selfChecked: true,
      get: async binding => this.current(binding),
      set: async (binding, change, interactionId) => change.objective !== undefined
        ? this.create(binding, change, interactionId)
        : this.update(binding, change, interactionId),
      clear: async (binding, interactionId) => {
        const goal = this.current(binding);
        const had = !!goal && goal.status !== 'complete';
        const id = await this.send(binding, { text: '/goal clear', interactionId, now: true, quiet: true });
        this.noteCommand(binding, 'clear', id, false);
        return had;
      },
    };
  }
}
