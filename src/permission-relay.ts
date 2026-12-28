import { offeredChoice } from './approvals.js';
import { approvalDelivery } from './approval-card.js';
import { compact } from './render.js';
import type { CanUseTool, PermissionResult, PermissionUpdate } from '@anthropic-ai/claude-agent-sdk';
import type { ApprovalResponse } from './session-harness.js';
import type { Approval, Store } from './store.js';
import { storedApproval, type Binding } from './types.js';

/** Show an approval's current state on its Discord card. */
export function publishApprovalCard(store: Store, approval: Approval, binding: Binding | undefined, channelId: string): void {
  const key = 'approval:' + approval.token;
  const delivery = approvalDelivery(approval, binding);
  store.enqueue(key, channelId, delivery);
  store.revise(key, delivery);
}

function publishLinkedApproval(store: Store, token: string): void {
  const approval = store.approval(token);
  const binding = approval && store.binding(approval.threadId);
  if (approval && binding) publishApprovalCard(store, approval, binding, binding.channelId);
}

export function expireLinkedApproval(store: Store, token: string): void {
  if (store.approvalState(token, 'expired')) publishLinkedApproval(store, token);
}

type Answer<T> = (submit: (result: T) => void, answers: ApprovalResponse['answers']) => void | Promise<void>;
export type Review<T> = { id: string; params: Record<string, unknown> & { threadId?: never } } & (
  | { method: 'harness/permission'; actions: Record<'accept' | 'decline' | 'cancel', Answer<T>> & { acceptForSession?: Answer<T> } }
  | { method: 'harness/plan'; actions: Record<'accept' | 'acceptEdits' | 'decline', Answer<T>> }
  | { method: 'item/tool/requestUserInput'; actions: Record<'answer' | 'skip', Answer<T>> }
  | { method: 'mcpServer/elicitation/request'; actions: Record<'accept' | 'form' | 'decline' | 'cancel', Answer<T>> }
);

export function denyPermission(message: string): PermissionResult {
  return { behavior: 'deny', message };
}

export function toolPermissionReview(tool: string, input: Record<string, unknown>, options: Parameters<CanUseTool>[2],
  scope: { turnId: string; cancelled(): void } | { suggestions: PermissionUpdate[]; sessionRule: string; remember(): void; cancelled(): void }): Review<PermissionResult> {
  const toolUseID = options.toolUseID;
  const session = 'suggestions' in scope && scope.suggestions.length ? scope : undefined;
  const cancel = scope.cancelled;
  const request = { tool: compact(tool, 256), description: compact(options.title ?? options.decisionReason ?? 'Use ' + tool, 16384),
    preview: compact(JSON.stringify(input, null, 2), 65536) };
  return {
    id: toolUseID, method: 'harness/permission', params: { ...('turnId' in scope && { turnId: scope.turnId }), request, cancellable: true,
      ...(session && { suggestions: session.suggestions, sessionRule: session.sessionRule }) },
    actions: {
      accept: submit => submit({ behavior: 'allow', toolUseID }),
      decline: submit => submit({ behavior: 'deny', message: 'Declined from Discord.', toolUseID }),
      // Declining and ending the turn in one step, as "Cancel turn" does on a Codex request.
      cancel: submit => { cancel(); submit({ behavior: 'deny', message: 'The user cancelled this turn from Discord.', interrupt: true, toolUseID }); },
      ...(session && { acceptForSession: submit => {
        submit({ behavior: 'allow', toolUseID, updatedPermissions: session.suggestions });
        session.remember();
      } }),
    },
  };
}

interface PendingReview {
  answer(response: ApprovalResponse): void | Promise<void>;
  cancel(reason: string): void;
}

export interface AskOutcome<T> {
  signal: AbortSignal;
  refused: (reason: string) => T;
  cancelled: () => void;
}

export class PermissionRelay {
  private readonly open = new Map<string, PendingReview>();

  constructor(private readonly store: Store, readonly epoch: string, private readonly ordered: (work: () => void) => void = work => work()) {}

  get size(): number { return this.open.size; }
  has(token: string): boolean { return this.open.has(token); }

  ask<T>(binding: Binding, review: Review<T>, outcome: AskOutcome<T>): Promise<T> {
    const { signal, refused, cancelled } = outcome;
    return new Promise<T>(resolve => {
      const { actions, id, method, params } = review;
      const previous = this.store.resolveApproval(this.epoch, id);
      const { state, token } = this.store.addApproval(this.epoch, { id, method, params: { threadId: binding.threadId, ...params } }, binding.channelId);
      if (previous && previous.token !== token) {
        this.open.get(previous.token)?.cancel('This request was replaced.');
        publishLinkedApproval(this.store, previous.token);
      }
      if (state !== 'pending') return resolve(refused('This request was already closed.'));
      if (this.open.has(token)) return resolve(refused('This request is already pending.'));
      const { ordered, open } = this;
      const finish = (result: T) => {
        this.open.delete(token);
        signal.removeEventListener('abort', abort);
        resolve(result);
      };
      const cancel = (reason: string) => {
        finish(refused(reason));
        expireLinkedApproval(this.store, token);
      };
      function abort() { ordered(() => { if (open.has(token)) { cancel('The request was cancelled.'); cancelled(); } }); }
      const handlers = new Map<string, Answer<T>>(Object.entries(actions));
      this.open.set(token, { cancel, answer: response => {
        const answer = handlers.get(response.action);
        if (!answer) throw new Error('This decision is not offered for this request.');
        return answer(result => {
          if (!this.store.approvalState(token, 'submitted', response.receipt)) throw new Error('This permission was already handled.');
          finish(result);
          this.store.approvalState(token, 'resolved');
          publishLinkedApproval(this.store, token);
        }, response.answers);
      } });
      publishLinkedApproval(this.store, token);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  answer(approval: Approval, response: ApprovalResponse): void | Promise<void> {
    const entry = this.open.get(approval.token);
    if (!entry || approval.epoch !== this.epoch || approval.state !== 'pending') throw new Error('This permission cannot be answered from this thread.');
    offeredChoice(approval, storedApproval(approval), response);
    return entry.answer(response);
  }

  /** Close the request with this id, which Claude Code withdrew. Its card can be from an earlier bridge of the same epoch. */
  withdraw(id: string): void {
    const approval = this.store.resolveApproval(this.epoch, id);
    if (!approval) return;
    this.open.get(approval.token)?.cancel('The request was cancelled.');
    expireLinkedApproval(this.store, approval.token);
  }

  end(reason: string): void {
    for (const entry of this.open.values()) entry.cancel(reason);
  }
}
