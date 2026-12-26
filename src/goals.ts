import { escapeMarkdown } from 'discord.js';
import { card, compact } from './render.js';
import { Store } from './store.js';
import { connectedAt, type Binding, type Button, type CodexPort, type Connection, type Delivery, type GoalCardState, type GoalStatus, type ThreadGoal } from './types.js';

const actions = ['create', 'pause', 'resume', 'budget', 'clear', 'refresh'] as const;
export type GoalAction = typeof actions[number];
export interface GoalReply { id: string; edit(delivery: Delivery): Promise<string> }
export interface GoalInput { objective?: string; budget?: string; interactionId?: string }
export type GoalChange =
  | { objective: string; status: 'active'; tokenBudget: number | null }
  | { status: 'active' | 'paused'; objective?: never; tokenBudget?: never }
  | { tokenBudget: number | null; objective?: never; status?: never };
/** The agent that owns the goal. */
export interface GoalBackend extends Connection {
  readonly name: string;
  /** The agent checks the goal itself after each turn, so completion means it let the session stop. */
  readonly selfChecked?: true;
  get(binding: Binding): Promise<ThreadGoal | null>;
  set(binding: Binding, change: GoalChange, interactionId?: string): Promise<ThreadGoal>;
  clear(binding: Binding, interactionId?: string): Promise<boolean>;
}

export function codexGoals(codex: CodexPort): GoalBackend {
  return {
    name: 'Codex',
    get epoch() { return codex.epoch; },
    get connected() { return codex.connected; },
    async get(binding) {
      const response = await codex.request<{ goal?: ThreadGoal | null }>('thread/goal/get', { threadId: binding.threadId });
      if (response.goal !== null && response.goal?.threadId !== binding.threadId) throw new Error('Invalid goal response');
      return response.goal;
    },
    async set(binding, change) {
      const response = await codex.request<{ goal?: ThreadGoal | null }>('thread/goal/set', { threadId: binding.threadId, origin: 'user', ...change });
      if (response.goal?.threadId !== binding.threadId) throw new Error('Invalid goal response');
      return response.goal;
    },
    async clear(binding) {
      const response = await codex.request<{ cleared?: unknown }>('thread/goal/clear', { threadId: binding.threadId, origin: 'user' });
      if (typeof response.cleared !== 'boolean') throw new Error('Invalid goal clear response');
      return response.cleared;
    },
  };
}
const statuses: Record<GoalStatus, string> = { active: 'Active', paused: 'Paused', blocked: 'Blocked',
  usageLimited: 'Usage limited', budgetLimited: 'Budget reached', complete: 'Complete' };
const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

export function parseGoalControl(id: string): { threadId: string; version: string; action: GoalAction } {
  const [prefix, kind, threadId, version, value, extra] = id.split(':');
  const action = actions.find(action => action === value);
  if (prefix !== 'dx' || kind !== 'goal' || !threadId || !version || !action || extra !== undefined) {
    throw new Error('Unknown goal control. Run `/diswarm goal` again.');
  }
  return { threadId, version, action };
}

export function parseGoalBudget(input: string | undefined): number | null {
  const text = (input ?? '').trim();
  if (!text) return null;
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)) || Number(text) <= 0) {
    throw new Error('Token budget must be a positive whole number, or blank to remove the explicit budget.');
  }
  return Number(text);
}

function offered(goal: ThreadGoal | null): GoalAction[] {
  if (!goal) return ['create', 'refresh'];
  if (goal.status === 'complete') return ['create', 'clear', 'refresh'];
  return [goal.status === 'active' ? 'pause' : 'resume', 'budget', 'clear', 'refresh'];
}

function goalChange(action: Exclude<GoalAction, 'refresh'>, input: GoalInput): GoalChange | null {
  switch (action) {
    case 'clear': return null;
    case 'pause': return { status: 'paused' };
    case 'resume': return { status: 'active' };
    case 'budget': return { tokenBudget: parseGoalBudget(input.budget) };
    case 'create': {
      const objective = input.objective?.trim();
      if (!objective || objective.length > 4000) throw new Error('Goal objective must contain 1–4,000 characters.');
      return { objective, status: 'active', tokenBudget: parseGoalBudget(input.budget) };
    }
  }
}

function controls(state: GoalCardState): string {
  const g = state.goal;
  // Usage updates keep controls valid. Goal replacement, policy/status changes,
  // and reconnects invalidate buttons and any modals opened from them.
  return JSON.stringify([state.epoch, state.unavailable, g && [g.createdAt, g.objective, g.status, g.tokenBudget], state.selfChecked]);
}

function elapsed(seconds: number): string {
  const value = Math.max(0, Math.floor(seconds));
  if (value < 60) return `${value}s`;
  if (value < 3600) return `${Math.floor(value / 60)}m ${value % 60}s`;
  return `${Math.floor(value / 3600)}h ${Math.floor(value % 3600 / 60)}m`;
}

export function goalButtons(binding: Binding, state: GoalCardState): Button[] {
  const labels: Record<GoalAction, string> = { create: state.goal ? 'New goal' : 'Create goal', pause: 'Pause', resume: 'Resume', budget: 'Edit budget', clear: 'Clear', refresh: 'Refresh' };
  const available: GoalAction[] = state.unavailable ? ['refresh'] : offered(state.goal);
  return available.map(action => ({ id: `dx:goal:${binding.threadId}:${state.version}:${action}`, label: labels[action],
    style: action === 'clear' ? 'danger' : action === 'create' || action === 'resume' ? 'primary' : 'secondary' }));
}

export function goalCard(binding: Binding, state: GoalCardState, ended?: 'Cleared' | 'Replaced'): Delivery {
  const goal = state.goal;
  const final = goal?.status === 'complete' ? 'Complete' : !goal && ended ? 'Setup closed' : ended;
  const unavailable = !ended && state.unavailable;
  const lines: string[] = [];
  if (unavailable) lines.push(unavailable);
  if (goal) {
    lines.push(escapeMarkdown(compact(goal.objective, 900)));
    if (goal.tokenBudget !== null) {
      const left = Math.max(0, goal.tokenBudget - goal.tokensUsed);
      const percent = goal.tokenBudget > 0 ? Math.max(0, Math.min(100, left / goal.tokenBudget * 100)) : 0;
      const filled = Math.floor(percent / 10);
      const color = percent <= 10 ? '🟥' : percent <= 20 ? '🟨' : '🟦';
      lines.push(`**Goal budget · ${number.format(left)} tokens left**\n${color.repeat(filled)}${'⬛'.repeat(10 - filled)}\n-# ${number.format(goal.tokensUsed)} / ${number.format(goal.tokenBudget)} tokens used · ${elapsed(goal.timeUsedSeconds)}`);
    } else {
      lines.push(`-# ${number.format(goal.tokensUsed)} tokens used · ${elapsed(goal.timeUsedSeconds)} · No token budget`);
    }
    if (!final && goal.status === 'paused') {lines.push(state.selfChecked ? '-# Claude stops at its next tool boundary. Choose Resume to continue the goal.'
      : '-# Current work may still be running. Use `/diswarm stop` to interrupt it.');}
    if (!final && goal.status === 'budgetLimited') lines.push('-# Increase or remove the budget, then choose Resume.');
    if (!final && goal.status === 'blocked' && state.selfChecked) lines.push('-# Claude stopped after its goal check kept the turn going too many times in a row. Send a message to continue, or create a new goal.');
    if (final === 'Complete' && state.selfChecked) lines.push('-# Claude’s goal check let the session stop: the condition was met or judged unreachable. The last reply says which.');
  } else if (!state.unavailable) lines.push('No goal set.');
  const buttons = !ended && (!final || state.offerNewGoal || unavailable) ? goalButtons(binding, state) : [];
  const delivery = card(lines.join('\n\n'), { title: 'Session goal', subtitle: unavailable ? 'Last known state' : final ?? (goal ? statuses[goal.status] : 'Not set'),
    tone: final === 'Complete' ? 'success' : final ? 'neutral' : unavailable || (goal && goal.status !== 'active') ? 'warning' : 'info',
    footer: state.selfChecked ? 'Claude checks the goal after each turn · Budget is separate from account allowance' : 'Goal budget · Separate from account allowance' }, 'goal.md', buttons);
  if (goal && goal.objective.length > 900) delivery.file = { name: 'goal.txt', content: goal.objective };
  return delivery;
}

function sameGoal(previous: ThreadGoal | null, goal: ThreadGoal | null): boolean {
  if (!previous || !goal) return previous === goal;
  return previous.createdAt === goal.createdAt && !(previous.status === 'complete' && goal.status !== 'complete');
}

const movedGoal: Delivery = { content: '↪ Goal card moved further down.', card: { title: 'Session goal', compact: true, hideHeader: true } };
const unavailableGoal = 'Goal data is unavailable. Use Refresh to try again.';

export class Goals {
  constructor(private readonly store: Store, private readonly backend: GoalBackend) {}

  /** What happens to work already running when a goal is paused or cleared. */
  private stopHint(): string {
    return this.backend.selfChecked ? this.backend.name + ' stops at its next tool boundary.' : 'Use `/diswarm stop` to interrupt a running turn.';
  }
  private publish(binding: Binding, goal: ThreadGoal | null, options: { force?: boolean; unavailable?: string; created?: boolean } = {}): GoalCardState | null {
    const previous = this.store.goalCard(binding.threadId);
    if (!goal && !previous && !options.force) return null;
    const keepCard = previous && (options.created ? !previous.goal : sameGoal(previous.goal, goal));
    const deliveryKey = keepCard && previous.deliveryKey ? previous.deliveryKey : goal ? `goal:${binding.threadId}:${crypto.randomUUID()}` : null;
    const state: GoalCardState = { deliveryKey, goal, epoch: this.backend.epoch, version: previous?.version ?? '', unavailable: options.unavailable,
      ...(this.backend.selfChecked ? { selfChecked: true as const } : {}) };
    if (keepCard) state.interactionId = previous.interactionId;
    if (keepCard && goal?.status === 'complete' && previous.offerNewGoal) state.offerNewGoal = true;
    if (!previous || previous.deliveryKey !== deliveryKey || controls(previous) !== controls(state)) state.version = crypto.randomUUID().slice(0, 12);
    const retired = previous?.deliveryKey && previous.deliveryKey !== deliveryKey ? {
      key: previous.deliveryKey, delivery: goalCard(binding, previous, goal ? 'Replaced' : 'Cleared'),
    } : undefined;
    this.store.publishGoal(binding, state, deliveryKey ? goalCard(binding, state) : null, retired);
    return state;
  }
  private async publishReply(binding: Binding, goal: ThreadGoal | null, reply: GoalReply, unavailable?: string, created = false): Promise<void> {
    const previous = this.store.goalCard(binding.threadId);
    const state: GoalCardState = { deliveryKey: `goal:${binding.threadId}:${crypto.randomUUID()}`, interactionId: reply.id, version: crypto.randomUUID().slice(0, 12),
      goal, epoch: this.backend.epoch, unavailable, offerNewGoal: goal?.status === 'complete' ? true : undefined, ...(this.backend.selfChecked ? { selfChecked: true as const } : {}) };
    const delivery = goalCard(binding, state);
    const replyId = await reply.edit(delivery);
    const moved = !created && previous && sameGoal(previous.goal, goal);
    const retired = previous?.deliveryKey ? { key: previous.deliveryKey,
      delivery: moved ? movedGoal : goalCard(binding, previous, goal ? 'Replaced' : 'Cleared') } : undefined;
    this.store.publishGoal(binding, state, delivery, retired, replyId);
  }
  async show(binding: Binding, reply: GoalReply): Promise<void> {
    const lastInteraction = this.store.goalCard(binding.threadId)?.interactionId;
    if (lastInteraction && BigInt(reply.id) < BigInt(lastInteraction)) {
      await reply.edit(movedGoal);
      return;
    }
    let goal: ThreadGoal | null;
    try { goal = await this.fetchGoal(binding); }
    catch {
      await this.publishReply(binding, this.store.goalCard(binding.threadId)?.goal ?? null, reply, unavailableGoal);
      return;
    }
    await this.publishReply(binding, goal, reply);
  }
  unavailable(binding: Binding, message = this.backend.name + ' is reconnecting. Refresh after it reconnects.', force = false): void {
    const previous = this.store.goalCard(binding.threadId);
    if (previous || force) this.publish(binding, previous?.goal ?? null, { force: true, unavailable: message });
  }
  updated(binding: Binding, goal: ThreadGoal): void { this.publish(binding, goal); }
  private async fetchGoal(binding: Binding): Promise<ThreadGoal | null> {
    const epoch = this.backend.epoch;
    if (!this.backend.connected) throw new Error(this.backend.name + ' is reconnecting');
    const goal = await this.backend.get(binding);
    if (!connectedAt(this.backend, epoch)) throw new Error(this.backend.name + ' reconnected during the goal read');
    return goal;
  }
  async read(binding: Binding, force = false): Promise<GoalCardState | null> {
    try { return this.publish(binding, await this.fetchGoal(binding), { force }); }
    catch (error) {
      this.unavailable(binding, unavailableGoal, force);
      throw error;
    }
  }
  form(binding: Binding, version: string, action: 'create' | 'budget'): GoalCardState {
    const state = this.store.goalCard(binding.threadId);
    if (!state || state.unavailable || !connectedAt(this.backend, state.epoch) || state.version !== version || !offered(state.goal).includes(action)) {
      throw new Error('This goal control is out of date. Run `/diswarm goal` to see the current goal.');
    }
    return state;
  }
  async act(binding: Binding, version: string, action: GoalAction, input: GoalInput = {}, reply?: GoalReply): Promise<string> {
    const previous = this.store.goalCard(binding.threadId);
    const state = await this.read(binding, true);
    if (action === 'refresh' && previous?.version === version) return 'Goal card refreshed.';
    if (!state || state.version !== version || action === 'refresh' || !offered(state.goal).includes(action)) {
      throw new Error('The goal changed since this control was opened. Run `/diswarm goal` to see the current goal.');
    }
    if (action === 'resume' && state.goal?.tokenBudget != null && state.goal.tokensUsed >= state.goal.tokenBudget) {
      throw new Error('This goal has used its token budget. Increase or remove the budget before resuming.');
    }
    const change = goalChange(action, input);
    const interactionId = input.interactionId ?? reply?.id;
    const epoch = this.backend.epoch;
    let goal: ThreadGoal;
    try {
      const result = change ? await this.backend.set(binding, change, interactionId) : await this.backend.clear(binding, interactionId);
      if (!connectedAt(this.backend, epoch)) throw new Error(this.backend.name + ' disconnected during the goal action');
      if (typeof result === 'boolean') {
        this.publish(binding, null, { force: true });
        return result ? 'Goal cleared. ' + this.stopHint() : 'There was no goal to clear.';
      }
      goal = result;
    } catch (error) {
      // The reply was uncertain, so the goal is read from the daemon again.
      this.unavailable(binding, 'Goal action could not be confirmed. Refresh before trying again.');
      throw new Error(`Could not confirm the goal action. Refresh before retrying. ${error instanceof Error ? error.message : String(error)}`);
    }
    if (reply && action === 'create') {
      try { await this.publishReply(binding, goal, reply, undefined, true); }
      catch { throw new Error('The goal was created. Discord could not confirm its card. Run `/diswarm goal` to open it.'); }
    } else this.publish(binding, goal, { created: action === 'create' });
    if (goal.status === 'paused' && action === 'pause') return 'Goal paused. ' + this.stopHint();
    const budget = action === 'budget' ? (goal.tokenBudget === null ? 'No token budget. ' : `Token budget set to ${number.format(goal.tokenBudget)}. `) : '';
    return `${budget}Goal status: ${statuses[goal.status]}.`;
  }
}
