import { Store } from './store.js';
import { chatQuestions, turnResponse } from './render.js';
import type { Binding, Item, Turn, TurnState } from './types.js';

export function fullTurnItems(turn: Turn): Item[] | undefined {
  return turn.itemsView === undefined || turn.itemsView === 'full' ? turn.items : undefined;
}

const terminalItemStatus = new Set<unknown>(['completed', 'failed', 'declined', 'interrupted']);

function mergeLiveSnapshot(state: TurnState, snapshot: Item[]): Item[] {
  const items = state.turn.items ?? [];
  const positions = new Map<string, number>();
  for (const [index, item] of items.entries()) if (!positions.has(item.id)) positions.set(item.id, index);
  const completed = new Set(state.completedItemIds);
  for (const item of snapshot) {
    const index = positions.get(item.id);
    if (index === undefined) {
      positions.set(item.id, items.length);
      items.push(item);
      if (item.type !== 'userMessage') state.lastItemId = item.id;
    } else if (!completed.has(item.id)) items[index] = item;
    if (!completed.has(item.id) && terminalItemStatus.has(item.status)) {
      completed.add(item.id);
      state.completedItemIds.push(item.id);
    }
  }
  return items;
}

function upsertItem(state: TurnState, item: Item): void {
  const items = state.turn.items ??= [];
  const index = items.findIndex(i => i.id === item.id);
  if (index < 0) items.push(item); else items[index] = item;
}

type ReconcileSource = 'history' | 'started' | 'completed';

// An empty list on a completion notification predating itemsView did not mean the history was empty.
function authoritativeSnapshot(turn: Turn, source: ReconcileSource): Item[] | undefined {
  const snapshot = fullTurnItems(turn);
  if (!snapshot || source === 'started') return undefined;
  return source !== 'completed' || turn.itemsView === 'full' || snapshot.length ? snapshot : undefined;
}

function applySnapshot(state: TurnState, turn: Turn, snapshot: Item[]): Item[] {
  if (turn.status === 'inProgress') return mergeLiveSnapshot(state, snapshot);
  state.completedItemIds = snapshot.map(item => item.id);
  return snapshot;
}

export function closeChatQuestions(store: Store, binding: Binding) {
  if (!binding.checkpoint || binding.parentThreadId) return;
  const state = store.turnState(binding.threadId, binding.checkpoint);
  if (!state || state.questionsClosed || !chatQuestions(state.turn)) return;
  state.questionsClosed = true;
  store.publishTurn(binding, state, turnResponse(state));
}

/** One durable presentation per agent turn. */
export class TurnCards {
  constructor(private readonly store: Store) {}

  private selectedModel(binding: Binding): TurnState['model'] {
    return binding.model ? { name: binding.model, effort: binding.reasoningEffort ?? null, source: 'selected' } : null;
  }
  private state(binding: Binding, turnId: string): TurnState {
    return this.store.turnState(binding.threadId, turnId) ?? { turn: { id: turnId, status: 'inProgress', items: [] }, completedItemIds: [], lastItemId: null };
  }
  private publish(binding: Binding, state: TurnState): void {
    // Capture once while live, including upgrades of existing active cards.
    // A reply from older history gets none: today's settings are not its own.
    if (state.model === undefined) state.model = state.turn.status === 'inProgress' ? this.selectedModel(binding) : null;
    const waiting = state.turn.status === 'inProgress' && this.store.pendingApprovalTokens(binding.threadId, state.turn.id).length > 0;
    this.store.publishTurn(binding, state, turnResponse(state, waiting));
  }
  item(binding: Binding, turnId: string, item: Item, completed: boolean): void {
    const state = this.state(binding, turnId);
    // A final assistant item can arrive after turn/completed. Accept its
    // authoritative content without allowing late activity to reopen the turn.
    if (state.turn.status !== 'inProgress' && !(completed && item.type === 'agentMessage')) return;
    const wasCompleted = state.completedItemIds.includes(item.id);
    if (wasCompleted && !completed) return;
    upsertItem(state, item);
    if (!wasCompleted) {
      if (completed) state.completedItemIds.push(item.id);
      // A replayed completion is older than the activity now shown.
      if (item.type !== 'userMessage') state.lastItemId = item.id;
    }
    this.publish(binding, state);
  }
  reconcile(binding: Binding, turn: Turn, source: ReconcileSource = 'history'): void {
    const state = this.state(binding, turn.id);
    if (state.turn.status !== 'inProgress' && (source === 'started' || turn.status === 'inProgress')) return;
    const snapshot = authoritativeSnapshot(turn, source);
    const items = snapshot ? applySnapshot(state, turn, snapshot) : state.turn.items;
    state.turn = { ...state.turn, ...turn, items };
    this.publish(binding, state);
  }
  refresh(binding: Binding, turnId: string, create = false): void {
    const state = create ? this.state(binding, turnId) : this.store.turnState(binding.threadId, turnId);
    if (state) this.publish(binding, state);
  }
  rerouted(binding: Binding, turnId: string, model: string): void {
    const state = this.state(binding, turnId);
    // The reroute identifies the model, but does not report its reasoning effort.
    state.model = { name: model, effort: null, source: 'rerouted' };
    this.publish(binding, state);
  }
}
