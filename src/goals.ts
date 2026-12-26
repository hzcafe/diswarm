import { escapeMarkdown } from 'discord.js';
import { card, compact } from './render.js';
import { Store } from './store.js';
import { connectedAt, type Binding, type Button, type CodexPort, type Connection, type Delivery, type GoalCardState, type GoalStatus, type ThreadGoal } from './types.js';

const actions = ['create', 'pause', 'resume', 'budget', 'clear', 'refresh'] as const;
export type GoalAction = typeof actions[number];
export interface GoalReply { id: string; edit(delivery: Delivery): Promise<string> }
export interface GoalInput { objective?: string; budget?: string; interactionId?: string }
export interface GoalActRequest { version: string; action: GoalAction; input?: GoalInput; reply?: GoalReply }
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
  const action = actions.find(known => known === value);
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

const goalChanges: Record<Exclude<GoalAction, 'refresh'>, (input: GoalInput) => GoalChange | null> = {
  clear: () => null,
  pause: () => ({ status: 'paused' }),
  resume: () => ({ status: 'active' }),
  budget: input => ({ tokenBudget: parseGoalBudget(input.budget) }),
  create: input => {
    const objective = input.objective?.trim();
    if (!objective || objective.length > 4000) throw new Error('Goal objective must contain 1–4,000 characters.');
    return { objective, status: 'active', tokenBudget: parseGoalBudget(input.budget) };
  },
};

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

type Final = 'Complete' | 'Setup closed' | 'Cleared' | 'Replaced' | undefined;

function budgetLine(goal: ThreadGoal): string {
  if (goal.tokenBudget === null) return `-# ${number.format(goal.tokensUsed)} tokens used · ${elapsed(goal.timeUsedSeconds)} · No token budget`;
  const left = Math.max(0, goal.tokenBudget - goal.tokensUsed);
  const percent = goal.tokenBudget > 0 ? Math.max(0, Math.min(100, left / goal.tokenBudget * 100)) : 0;
  const filled = Math.floor(percent / 10);
  const color = percent <= 10 ? '🟥' : percent <= 20 ? '🟨' : '🟦';
  return `**Goal budget · ${number.format(left)} tokens left**\n${color.repeat(filled)}${'⬛'.repeat(10 - filled)}\n-# ${number.format(goal.tokensUsed)} / ${number.format(goal.tokenBudget)} tokens used · ${elapsed(goal.timeUsedSeconds)}`;
}

function openGoalNotice(goal: ThreadGoal, selfChecked: boolean): string | undefined {
  if (goal.status === 'paused') {return selfChecked ? '-# Claude stops at its next tool boundary. Choose Resume to continue the goal.'
    : '-# Current work may still be running. Use `/diswarm stop` to interrupt it.';}
  if (goal.status === 'budgetLimited') return '-# Increase or remove the budget, then choose Resume.';
  if (goal.status === 'blocked' && selfChecked) return '-# Claude stopped after its goal check kept the turn going too many times in a row. Send a message to continue, or create a new goal.';
  return undefined;
}

function goalLines(goal: ThreadGoal, state: GoalCardState, final: Final): string[] {
  const selfChecked = !!state.selfChecked;
  const notice = final ? undefined : openGoalNotice(goal, selfChecked);
  const completed = final === 'Complete' && selfChecked
    ? '-# Claude’s goal check let the session stop: the condition was met or judged unreachable. The last reply says which.' : undefined;
  return [escapeMarkdown(compact(goal.objective, 900)), budgetLine(goal), ...[notice, completed].filter(line => line !== undefined)];
}

function cardTone(goal: ThreadGoal | null, final: Final, unavailable: string | false | undefined) {
  if (final === 'Complete') return 'success';
  if (final) return 'neutral';
  return unavailable || (goal && goal.status !== 'active') ? 'warning' : 'info';
}

function cardSubtitle(goal: ThreadGoal | null, final: Final, unavailable: string | false | undefined) {
  if (unavailable) return 'Last known state';
  return final ?? (goal ? statuses[goal.status] : 'Not set');
}

function cardFooter(state: GoalCardState) {
  return state.selfChecked ? 'Claude checks the goal after each turn · Budget is separate from account allowance' : 'Goal budget · Separate from account allowance';
}

function cardButtons({ binding, state, final, ended }: { binding: Binding; state: GoalCardState; final: Final; ended?: 'Cleared' | 'Replaced' }) {
  if (ended) return [];
  return !final || state.offerNewGoal || state.unavailable ? goalButtons(binding, state) : [];
}

function finalState(goal: ThreadGoal | null, ended?: 'Cleared' | 'Replaced'): Final {
  if (goal?.status === 'complete') return 'Complete';
  return !goal && ended ? 'Setup closed' : ended;
}

export function goalCard(binding: Binding, state: GoalCardState, ended?: 'Cleared' | 'Replaced'): Delivery {
  const goal = state.goal;
  const final = finalState(goal, ended);
  const unavailable = !ended && state.unavailable;
  const lines: string[] = unavailable ? [unavailable] : [];
  if (goal) lines.push(...goalLines(goal, state, final));
  else if (!state.unavailable) lines.push('No goal set.');
  const delivery = card(lines.join('\n\n'), { title: 'Session goal', subtitle: cardSubtitle(goal, final, unavailable),
    tone: cardTone(goal, final, unavailable), footer: cardFooter(state) }, 'goal.md', cardButtons({ binding, state, final, ended }));
  if (goal && goal.objective.length > 900) delivery.file = { name: 'goal.txt', content: goal.objective };
  return delivery;
}

function sameGoal(previous: ThreadGoal | null, goal: ThreadGoal | null): boolean {
  if (!previous || !goal) return previous === goal;
  return previous.createdAt === goal.createdAt && !(previous.status === 'complete' && goal.status !== 'complete');
}

function retiredCard(binding: Binding, previous: GoalCardState, goal: ThreadGoal | null) {
  const key = previous.deliveryKey;
  return key ? { key, delivery: goalCard(binding, previous, goal ? 'Replaced' : 'Cleared') } : undefined;
}

function keepsCard(previous: GoalCardState | null, goal: ThreadGoal | null, created?: boolean): previous is GoalCardState {
  if (!previous) return false;
  return created ? !previous.goal : sameGoal(previous.goal, goal);
}

function spentBudget(goal: ThreadGoal | null): boolean {
  return goal?.tokenBudget != null && goal.tokensUsed >= goal.tokenBudget;
}

function actionResult(goal: ThreadGoal, action: GoalAction, stopHint: string): string {
  if (goal.status === 'paused' && action === 'pause') return 'Goal paused. ' + stopHint;
  const budget = action === 'budget' ? (goal.tokenBudget === null ? 'No token budget. ' : `Token budget set to ${number.format(goal.tokenBudget)}. `) : '';
  return `${budget}Goal status: ${statuses[goal.status]}.`;
}

function keptFields(kept: GoalCardState, goal: ThreadGoal | null): Partial<GoalCardState> {
  const fields: Partial<GoalCardState> = { interactionId: kept.interactionId };
  if (goal?.status === 'complete' && kept.offerNewGoal) fields.offerNewGoal = true;
  return fields;
}

const movedGoal: Delivery = { content: '↪ Goal card moved further down.', card: { title: 'Session goal', compact: true, hideHeader: true } };
const unavailableGoal = 'Goal data is unavailable. Use Refresh to try again.';

export class Goals {
  constructor(private readonly store: Store, private readonly backend: GoalBackend) {}

  /** What happens to work already running when a goal is paused or cleared. */
  private stopHint(): string {
    return this.backend.selfChecked ? this.backend.name + ' stops at its next tool boundary.' : 'Use `/diswarm stop` to interrupt a running turn.';
  }
  private selfChecked() {
    return this.backend.selfChecked ? { selfChecked: true as const } : {};
  }
  private publish(binding: Binding, goal: ThreadGoal | null, options: { force?: boolean; unavailable?: string; created?: boolean } = {}): GoalCardState | null {
    const previous = this.store.goalCard(binding.threadId);
    if (!goal && !previous && !options.force) return null;
    const kept = keepsCard(previous, goal, options.created) ? previous : null;
    const state = this.nextState({ binding, goal, previous, kept, unavailable: options.unavailable });
    const retired = previous && previous.deliveryKey !== state.deliveryKey ? retiredCard(binding, previous, goal) : undefined;
    this.store.publishGoal(binding, state, state.deliveryKey ? goalCard(binding, state) : null, { retired });
    return state;
  }
  private nextState({ binding, goal, previous, kept, unavailable }: {
    binding: Binding; goal: ThreadGoal | null; previous: GoalCardState | null; kept: GoalCardState | null; unavailable?: string;
  }): GoalCardState {
    const deliveryKey = kept?.deliveryKey || (goal ? `goal:${binding.threadId}:${crypto.randomUUID()}` : null);
    const state: GoalCardState = { deliveryKey, goal, epoch: this.backend.epoch, version: previous?.version ?? '', unavailable, ...this.selfChecked() };
    if (kept) Object.assign(state, keptFields(kept, goal));
    if (!previous || previous.deliveryKey !== deliveryKey || controls(previous) !== controls(state)) state.version = crypto.randomUUID().slice(0, 12);
    return state;
  }
  private async publishReply(binding: Binding, goal: ThreadGoal | null, reply: GoalReply,
    options: { unavailable?: string; created?: boolean } = {}): Promise<void> {
    const previous = this.store.goalCard(binding.threadId);
    const state: GoalCardState = { deliveryKey: `goal:${binding.threadId}:${crypto.randomUUID()}`, interactionId: reply.id, version: crypto.randomUUID().slice(0, 12),
      goal, epoch: this.backend.epoch, unavailable: options.unavailable, offerNewGoal: goal?.status === 'complete' ? true : undefined, ...this.selfChecked() };
    const delivery = goalCard(binding, state);
    const replyId = await reply.edit(delivery);
    const moved = !options.created && previous && sameGoal(previous.goal, goal);
    const retired = previous?.deliveryKey ? { key: previous.deliveryKey,
      delivery: moved ? movedGoal : goalCard(binding, previous, goal ? 'Replaced' : 'Cleared') } : undefined;
    this.store.publishGoal(binding, state, delivery, { retired, replyId });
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
      await this.publishReply(binding, this.store.goalCard(binding.threadId)?.goal ?? null, reply, { unavailable: unavailableGoal });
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
  private async checkedAction(binding: Binding, request: GoalActRequest): Promise<{ done: string } | { action: Exclude<GoalAction, 'refresh'> }> {
    const { version, action } = request;
    const previous = this.store.goalCard(binding.threadId);
    const state = await this.read(binding, true);
    if (action === 'refresh' && previous?.version === version) return { done: 'Goal card refreshed.' };
    if (!state || state.version !== version || action === 'refresh' || !offered(state.goal).includes(action)) {
      throw new Error('The goal changed since this control was opened. Run `/diswarm goal` to see the current goal.');
    }
    if (action === 'resume' && spentBudget(state.goal)) {
      throw new Error('This goal has used its token budget. Increase or remove the budget before resuming.');
    }
    return { action };
  }
  private async applyChange(binding: Binding, change: GoalChange | null, interactionId?: string): Promise<ThreadGoal | boolean> {
    const epoch = this.backend.epoch;
    try {
      const result = change ? await this.backend.set(binding, change, interactionId) : await this.backend.clear(binding, interactionId);
      if (!connectedAt(this.backend, epoch)) throw new Error(this.backend.name + ' disconnected during the goal action');
      return result;
    } catch (error) {
      // The reply was uncertain, so the goal is read from the daemon again.
      this.unavailable(binding, 'Goal action could not be confirmed. Refresh before trying again.');
      throw new Error(`Could not confirm the goal action. Refresh before retrying. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  private async showResult(binding: Binding, goal: ThreadGoal, action: GoalAction, reply?: GoalReply): Promise<void> {
    if (!reply || action !== 'create') {
      this.publish(binding, goal, { created: action === 'create' });
      return;
    }
    try { await this.publishReply(binding, goal, reply, { created: true }); }
    catch { throw new Error('The goal was created. Discord could not confirm its card. Run `/diswarm goal` to open it.'); }
  }
  async act(binding: Binding, request: GoalActRequest): Promise<string> {
    const { input = {}, reply } = request;
    const checked = await this.checkedAction(binding, request);
    if ('done' in checked) return checked.done;
    const { action } = checked;
    const result = await this.applyChange(binding, goalChanges[action](input), input.interactionId ?? reply?.id);
    if (typeof result === 'boolean') {
      this.publish(binding, null, { force: true });
      return result ? 'Goal cleared. ' + this.stopHint() : 'There was no goal to clear.';
    }
    await this.showResult(binding, result, action, reply);
    return actionResult(result, action, this.stopHint());
  }
}
