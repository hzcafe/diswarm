import { enrichApproval, offeredChoice, reviewedResponse } from './approvals.js';
import { CodexPlanReviews } from './codex-plan-review.js';
import { publishApprovalCard } from './permission-relay.js';
import { approvalDelivery } from './approval-card.js';
import type { ApprovalResponse } from './session-harness.js';
import type { Approval, ApprovalChange, Store } from './store.js';
import type { TurnCards } from './turns.js';
import { connectedAt, storedApproval, type ApprovalRequest, type Binding, type CodexPort, type ServerRequest } from './types.js';

export interface ApprovalHost {
  codex: CodexPort;
  store: Store;
  turns: TurnCards;
  inProject(binding: Binding | undefined): Binding | undefined;
  owns(binding: Binding | undefined): boolean;
  workerApprovalStopped?: (threadId: string, turnId?: string) => boolean;
  flush(): Promise<void>;
  leavePlanMode(binding: Binding): Promise<unknown>;
}

// These callbacks belong to the client that provides the tool or account credentials.
const foreignCallbacks = new Set(['account/chatgptAuthTokens/refresh', 'attestation/generate', 'item/tool/call']);

/** The approval requests Codex sends, their Discord cards and the answers sent back. */
export class CodexApprovals {
  readonly plans: CodexPlanReviews;

  constructor(private readonly host: ApprovalHost) {
    const { store, codex } = host;
    this.plans = new CodexPlanReviews({ store, codex, publish: approval => this.publish(approval),
      finish: (token, state, decision) => state === 'submitted' ? this.finish(token, state, decision) : this.finish(token, state),
      leavePlanMode: binding => host.leavePlanMode(binding) });
  }
  private get store() { return this.host.store; }
  private stored(token: string): Approval {
    const approval = this.store.approval(token);
    if (!approval) throw new Error('The approval ' + token + ' is no longer stored.');
    return approval;
  }
  private stopped(threadId: string, turnId?: string): boolean {
    return this.host.workerApprovalStopped?.(threadId, turnId) ?? false;
  }

  async serverRequest(event: ServerRequest): Promise<void> {
    const { method, params } = event;
    if (!params || foreignCallbacks.has(method)) return;
    const packet = { ...event, params: method === 'execCommandApproval' || method === 'applyPatchApproval'
      ? { ...params, threadId: params.conversationId } : params };
    const binding = this.host.inProject(this.store.binding(packet.params.threadId));
    if (!binding || this.stopped(binding.threadId, packet.params.turnId)) return;
    const request = enrichApproval(packet, this.store.item(binding.threadId, packet.params.itemId));
    const previous = this.store.resolveApproval(this.host.codex.epoch, packet.id);
    const approval = this.store.addApproval(this.host.codex.epoch, request, binding.channelId);
    if (previous && previous.token !== approval.token) this.publish(this.stored(previous.token));
    this.publish(approval);
    if (packet.params.turnId) this.host.turns.refresh(binding, packet.params.turnId, true);
    void this.host.flush();
  }
  publish(approval: Approval): void {
    publishApprovalCard(this.store, approval, this.store.binding(approval.threadId), approval.channel);
  }
  refresh(binding: Binding): void {
    for (const a of this.store.pendingApprovals(binding.threadId)) {
      if (a.state !== 'pending' || a.epoch !== this.host.codex.epoch) continue;
      const packet = storedApproval(a);
      const enriched = enrichApproval(packet, this.store.item(binding.threadId, packet.params.itemId));
      if (this.store.updateApprovalPacket(a.token, enriched)) this.publish(this.stored(a.token));
    }
  }
  finish(token: string, ...change: ApprovalChange): boolean {
    if (!this.store.approvalState(token, ...change)) return false;
    const approval = this.stored(token);
    const binding = this.store.binding(approval.threadId);
    this.store.revise(`approval:${token}`, approvalDelivery(approval, binding));
    const packet = storedApproval(approval);
    if (binding && packet.params.turnId) this.host.turns.refresh(binding, packet.params.turnId);
    return true;
  }
  resolveTurn(binding: Binding, turnId: string): void {
    for (const token of this.store.pendingApprovalTokens(binding.threadId, turnId)) this.finish(token, 'resolved');
  }
  expireAll(): void {
    for (const a of this.store.pendingApprovals()) if (this.host.owns(this.store.binding(a.threadId))) this.finish(a.token, 'expired');
  }
  expireStoppedWorker(threadId: string): void {
    for (const a of this.store.pendingApprovals(threadId)) {
      if (a.state === 'pending' && this.stopped(threadId, storedApproval(a).params.turnId)) this.finish(a.token, 'expired');
    }
  }
  async decide(a: Approval, response: ApprovalResponse): Promise<void> {
    if (!connectedAt(this.host.codex, a.epoch)) throw new Error('This prompt is no longer active');
    const p = storedApproval(a);
    if (this.plans.owns(p)) return this.plans.decide(a, p, response);
    if (this.stopped(a.threadId, p.params.turnId)) {
      this.finish(a.token, 'expired');
      throw new Error('This worker no longer holds an active task');
    }
    const choice = offeredChoice(a, p, response);
    const fallback = response.action === 'interrupt' || response.action === 'unsupported';
    const result = fallback ? undefined : await reviewedResponse(p, choice, response.answers);
    if (!connectedAt(this.host.codex, a.epoch) || this.store.approval(a.token)?.packet !== a.packet) throw new Error('This prompt changed. Open a fresh review.');
    if (!this.finish(a.token, 'submitted', response.receipt)) throw new Error('This approval interaction was already handled');
    return this.answer(a, p, { action: response.action, result });
  }
  private async answer(a: Approval, p: ApprovalRequest, { action, result }: { action: ApprovalResponse['action']; result: unknown }) {
    try {
      if (action === 'interrupt') await this.host.codex.request('turn/interrupt', { threadId: a.threadId, turnId: p.params.turnId });
      else if (action === 'unsupported') await this.host.codex.respond(p.id, undefined, { code: -32601, message: 'Discord approver rejected an unsupported request.' });
      else await this.host.codex.respond(p.id, result);
    }
    catch (error) {
      this.finish(a.token, connectedAt(this.host.codex, a.epoch) ? 'uncertain' : 'expired');
      throw error;
    }
  }
}
