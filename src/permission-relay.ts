import { approvalControls } from './approvals.js';
import { reviewOptions } from './approval-options.js';
import { approvalDelivery } from './render.js';
import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import type { Approval, DiscordDecision, Store } from './store.js';
import type { Binding, Packet } from './types.js';

/** Show an approval's current state on its Discord card. */
export function publishApprovalCard(store: Store, approval: Approval, binding: Binding | undefined, channelId: string): void {
  const key = 'approval:' + approval.token;
  const delivery = approvalDelivery(approval, binding);
  store.enqueue(key, channelId, delivery);
  store.revise(key, delivery);
}

/** True when Discord offered this action for this exact request, on its card or in the private review. */
export function decisionOffered(approval: Approval, response: { action: string; privateReview?: string }, packet?: Packet): boolean {
  return response.privateReview === undefined ? approvalControls(approval).some(o => o === response.action)
    : response.privateReview === approval.packet && reviewOptions(packet ?? JSON.parse(approval.packet)).some(o => o.action === response.action);
}

/**
 * Requests that an agent process is waiting on, for one connection epoch: tool permissions and
 * input requested by an MCP server.
 *
 * Each request is one stored approval: pending while Discord shows it, then resolved by a
 * decision, or expired when the agent cancels it or `end` closes the turn or the process. A
 * request leaves this relay exactly once, so the agent's callback is never answered twice.
 * `refused` builds the answer for a request that closes without a decision.
 */
export class PermissionRelay {
  private open = new Map<string, { resolve: (result: any) => void; refused: (reason: string) => unknown; input: Record<string, unknown> }>();

  /** `ordered` runs a cancellation in the caller's event order, such as the bridge's serial queue. */
  constructor(private store: Store, readonly epoch: string, private ordered: (work: () => void) => void = work => work()) {}

  get size(): number { return this.open.size; }
  has(token: string): boolean { return this.open.has(token); }
  /** The tool input behind an open request. */
  input(token: string): Record<string, unknown> | undefined { return this.open.get(token)?.input; }
  private publish(token: string): void {
    const approval = this.store.approval(token);
    const binding = approval && this.store.binding(approval.threadId);
    if (approval && binding) publishApprovalCard(this.store, approval, binding, binding.channelId);
  }

  /** Record and show a request. `settled` runs after the agent cancels it. */
  ask<T = PermissionResult>(binding: Binding, packet: Packet, input: Record<string, unknown>, signal: AbortSignal, settled: () => void = () => {},
    refused: (reason: string) => T = message => ({ behavior: 'deny', message }) as T): Promise<T> {
    return new Promise<T>(resolve => {
      const approval = this.store.addApproval(this.epoch, packet, binding.channelId);
      // A request ID that was already decided or expired has no card to answer, so it must not wait.
      if (approval.state !== 'pending') return resolve(refused('This request was already closed.'));
      this.open.set(approval.token, { resolve, refused, input });
      this.publish(approval.token);
      signal.addEventListener('abort', () => this.ordered(() => {
        if (!this.open.delete(approval.token)) return;
        if (this.store.approvalState(approval.token, 'expired')) this.publish(approval.token);
        resolve(refused('The request was cancelled.'));
        settled();
      }), { once: true });
    });
  }

  /** Deliver a reviewed Discord decision to the waiting agent. */
  answer(approval: Approval, result: unknown, receipt?: DiscordDecision): void {
    const entry = this.open.get(approval.token);
    if (!entry || approval.epoch !== this.epoch || approval.state !== 'pending') throw Error('This permission cannot be answered from this thread.');
    if (!this.store.approvalState(approval.token, 'submitted', receipt)) throw Error('This permission was already handled.');
    this.open.delete(approval.token);
    entry.resolve(result);
    this.store.approvalState(approval.token, 'resolved');
    this.publish(approval.token);
  }

  /** Deny every open request, for example when the turn or the process ends. */
  end(reason: string): void {
    for (const [token, entry] of [...this.open]) {
      this.open.delete(token);
      entry.resolve(entry.refused(reason));
      if (this.store.approvalState(token, 'expired')) this.publish(token);
    }
  }
}
