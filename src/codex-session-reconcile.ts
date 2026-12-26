import { reconciliationTurns } from './codex.js';
import type { Store } from './store.js';
import { closeChatQuestions, fullTurnItems, type TurnCards } from './turns.js';
import type { Binding, CodexPort, Turn } from './types.js';

export interface ReconcileHost {
  codex: CodexPort;
  store: Store;
  turns: TurnCards;
  confirmInput(binding: Binding, id: string, turnId: string): void;
  refreshApprovals(binding: Binding): void;
  resolveTurnApprovals(binding: Binding, turnId: string): void;
}

/** The turns since the binding's anchors, newest first, and whether an anchor was reached. */
async function turnsSinceAnchor(codex: CodexPort, binding: Binding) {
  const turns: Turn[] = [];
  for await (const turn of reconciliationTurns(codex, binding)) {
    if (turn.id === binding.checkpoint) return { turns, done: true };
    turns.push(turn);
    if (turn.id === binding.initialTurnId) return { turns, done: true };
  }
  return { turns, done: false };
}

/**
 * thread/revert can remove both anchors while retaining pre-attachment history.
 * Live turns, existing cards, and turns containing a known Discord input can be identified.
 */
function reanchor(store: Store, binding: Binding, turns: Turn[]): Turn[] {
  binding.checkpoint = turns.find(turn => turn.status !== 'inProgress')?.id ?? null;
  binding.initialTurnId = turns.find(turn => turn.status === 'inProgress')?.id ?? null;
  const known = (turn: Turn, clientId: string) => store.hasInput(clientId, binding.threadId) || store.pendingSteer(clientId, binding.threadId, turn.id);
  return turns.filter(turn => turn.status === 'inProgress' || store.turnState(binding.threadId, turn.id) ||
    fullTurnItems(turn)?.some(item => item.type === 'userMessage' && item.clientId && known(turn, item.clientId)));
}

/** Bring one turn's items, approvals and card up to date. Returns whether the turn's history was complete. */
function applyTurn(host: ReconcileHost, binding: Binding, turn: Turn, latest: boolean): boolean {
  const snapshot = fullTurnItems(turn);
  for (const item of snapshot ?? []) {
    host.store.saveItem(binding.threadId, item);
    if (item.type === 'userMessage' && item.clientId) host.confirmInput(binding, item.clientId, turn.id);
  }
  host.refreshApprovals(binding);
  host.turns.reconcile(binding, turn);
  if (!latest && snapshot?.some(i => i.delivery === 'async')) closeChatQuestions(host.store, { ...binding, checkpoint: turn.id });
  return !!snapshot;
}

/** Bring a session's cards, inputs and approvals up to date with its Codex history. */
export async function reconcileSession(host: ReconcileHost, binding: Binding): Promise<void> {
  const found = await turnsSinceAnchor(host.codex, binding);
  if (found.turns.length || !found.done) closeChatQuestions(host.store, binding);
  const reanchored = !found.done && Boolean(binding.checkpoint || binding.initialTurnId);
  const turns = reanchored ? reanchor(host.store, binding, found.turns) : found.turns;
  let canAdvanceCheckpoint = !reanchored;
  const ordered = turns.toReversed();
  for (const turn of ordered) {
    const complete = applyTurn(host, binding, turn, turn === ordered.at(-1));
    if (turn.status === 'inProgress') continue;
    host.resolveTurnApprovals(binding, turn.id);
    if (!complete) canAdvanceCheckpoint = false;
    if (canAdvanceCheckpoint) binding.checkpoint = turn.id;
  }
  host.store.saveBinding(binding);
}
