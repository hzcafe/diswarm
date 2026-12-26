import { offeredChoice } from './approvals.js';
import { readThread, readTurns, threadQueue } from './codex.js';
import { proposedPlan } from './render.js';
import type { ApprovalResponse } from './session-harness.js';
import type { Approval, ApprovalState, DiscordDecision, Store } from './store.js';
import type { ApprovalRequest, Binding, CodexPort, Thread, Turn } from './types.js';

/** The plan turn an approver chose to keep planning from, so a reconnect does not ask about it again. */
const keptMeta = 'codex:plan-kept:';
/** What Codex's own terminal tells a session when its user accepts a proposed plan. */
export const implementPlan = 'Implement the plan.';

export interface PlanReviewPorts {
  store: Store;
  codex: CodexPort;
  publish: (approval: Approval) => void;
  finish: (token: string, state: Exclude<ApprovalState, 'pending'>, decision?: DiscordDecision) => boolean;
  leavePlanMode: (binding: Binding) => Promise<unknown>;
}

const proposesPlan = (turn: Turn | undefined): turn is Turn => turn?.status === 'completed' && !!turn.items?.some(proposedPlan);

/**
 * The review of a plan Codex proposed in plan mode. Codex sends no request for one: its terminal
 * asks whether to implement the plan and, on yes, leaves plan mode and tells the session to go
 * ahead. The bridge offers the same on the card a Claude plan gets, as a request it makes itself.
 */
export class CodexPlanReviews {
  private readonly store: Store;
  private readonly codex: CodexPort;
  private readonly publish: PlanReviewPorts['publish'];
  private readonly finish: PlanReviewPorts['finish'];
  private readonly leavePlanMode: PlanReviewPorts['leavePlanMode'];

  constructor(ports: PlanReviewPorts) {
    this.store = ports.store;
    this.codex = ports.codex;
    this.publish = ports.publish;
    this.finish = ports.finish;
    this.leavePlanMode = ports.leavePlanMode;
  }

  owns(packet: { method?: string }): boolean { return packet.method === 'harness/plan'; }

  /** Offer the review once the turn that proposed a plan is complete. The plan itself is that turn's answer. */
  offer(binding: Binding, turn: Turn): void {
    if (turn.status !== 'completed' || binding.parentThreadId) return;
    const items = this.store.turnState(binding.threadId, turn.id)?.turn.items ?? turn.items ?? [];
    if (!items.some(proposedPlan)) return;
    const approval = this.store.addApproval(this.codex.epoch, { id: 'plan-' + turn.id, method: 'harness/plan', params: { threadId: binding.threadId,
      planTurn: turn.id, plan: 'Codex proposed the plan above.', autoAccept: false,
      approveNote: 'Approving switches this session to its default mode and tells Codex to implement the plan.' } }, binding.channelId);
    if (approval.state === 'pending') this.publish(approval);
  }

  private reviewedTurn(binding: Binding) {
    if (binding.parentThreadId || !binding.checkpoint || this.store.getMeta(keptMeta + binding.threadId) === binding.checkpoint) return undefined;
    const turn = this.store.turnState(binding.threadId, binding.checkpoint)?.turn;
    if (!proposesPlan(turn)) return undefined;
    if (this.store.pendingApprovals().some(a => a.threadId === binding.threadId && this.owns(JSON.parse(a.packet)))) return undefined;
    return turn;
  }

  /**
   * A review ends with its connection. After a reconnect, a session that is still idle in plan mode
   * with that plan as its latest turn gets the review again, unless the approver chose to keep planning.
   */
  async reoffer(binding: Binding): Promise<void> {
    const turn = this.reviewedTurn(binding);
    if (!turn) return;
    const epoch = this.codex.epoch;
    const now = await this.codex.request<{ thread: Thread; collaborationMode?: { mode?: string } | null }>('thread/resume', { threadId: binding.threadId, excludeTurns: true });
    if (epoch !== this.codex.epoch || !this.codex.connected || now.collaborationMode?.mode !== 'plan' || now.thread.status.type !== 'idle') return;
    this.offer(binding, turn);
  }

  /** New work in the session means the plan is no longer what the next turn would carry out. */
  supersede(binding: Binding): void {
    for (const a of this.store.pendingApprovals())
      {if (a.threadId === binding.threadId && a.state === 'pending' && this.owns(JSON.parse(a.packet))) this.finish(a.token, 'expired');}
  }

  private submit(a: Approval, response: ApprovalResponse) {
    if (!this.finish(a.token, 'submitted', response.receipt)) throw new Error('This approval interaction was already handled');
  }

  private keepPlanning(a: Approval, packet: ApprovalRequest, response: ApprovalResponse) {
    // Keep planning: the session stays in plan mode and waits for the next message.
    this.submit(a, response);
    this.finish(a.token, 'resolved');
    this.store.setMeta(keptMeta + a.threadId, String(packet.params.planTurn));
  }

  private async checkStillCurrent(a: Approval, packet: ApprovalRequest) {
    const threadId = a.threadId;
    const thread = await readThread(this.codex, threadId);
    const latest = (await readTurns(this.codex, threadId, { limit: 1, itemsView: 'summary', sortDirection: 'desc' })).data[0];
    if (a.epoch !== this.codex.epoch || !this.codex.connected) throw new Error('This prompt is no longer active');
    if (latest?.id !== packet.params.planTurn || thread.status.type !== 'idle') {
      this.finish(a.token, 'expired');
      throw new Error('New work in this session superseded this plan.');
    }
  }

  async decide(a: Approval, packet: ApprovalRequest, response: ApprovalResponse): Promise<void> {
    offeredChoice(a, packet, response);
    const binding = this.store.binding(a.threadId);
    if (!binding) throw new Error('This prompt is no longer active');
    if (response.action === 'decline') { this.keepPlanning(a, packet, response); return; }
    await this.checkStillCurrent(a, packet);
    this.submit(a, response);
    try {
      await this.leavePlanMode(binding);
      await threadQueue(this.codex, a.threadId).submit('implement-' + a.token, implementPlan, 'first');
      this.finish(a.token, 'resolved');
    } catch (error) {
      this.finish(a.token, 'expired');
      throw error;
    }
  }
}
