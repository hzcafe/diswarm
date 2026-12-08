import { approvalActions } from './approvals.js';
import { RpcError } from './codex.js';
import { proposedPlan } from './render.js';
import type { ApprovalResponse } from './session-harness.js';
import type { Approval, ApprovalState, DiscordDecision, Store } from './store.js';
import type { Binding, CodexPort, Packet, Thread, Turn } from './types.js';

/** The plan turn an approver chose to keep planning from, so a reconnect does not ask about it again. */
const keptMeta = 'codex:plan-kept:';
/** What Codex's own terminal tells a session when its user accepts a proposed plan. */
export const implementPlan = 'Implement the plan.';

/**
 * The review of a plan Codex proposed in plan mode. Codex sends no request for one: its terminal
 * asks whether to implement the plan and, on yes, leaves plan mode and tells the session to go
 * ahead. The bridge offers the same on the card a Claude plan gets, as a request it makes itself.
 */
export class CodexPlanReviews {
  constructor(private store: Store, private codex: CodexPort,
    private publish: (approval: Approval) => void,
    private finish: (token: string, state: Exclude<ApprovalState, 'pending'>, decision?: DiscordDecision) => boolean,
    private leavePlanMode: (binding: Binding) => Promise<unknown>) {}

  owns(packet: Packet): boolean { return packet.method === 'harness/plan'; }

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

  /**
   * A review ends with its connection. After a reconnect, a session that is still idle in plan mode
   * with that plan as its latest turn gets the review again, unless the approver chose to keep planning.
   */
  async reoffer(binding: Binding): Promise<void> {
    if (binding.parentThreadId || !binding.checkpoint || this.store.getMeta(keptMeta + binding.threadId) === binding.checkpoint) return;
    const turn = this.store.turnState(binding.threadId, binding.checkpoint)?.turn;
    if (turn?.status !== 'completed' || !turn.items?.some(proposedPlan)) return;
    if (this.store.pendingApprovals().some(a => a.threadId === binding.threadId && this.owns(JSON.parse(a.packet)))) return;
    const epoch = this.codex.epoch;
    const now = await this.codex.request<{ thread: Thread; collaborationMode?: { mode?: string } | null }>('thread/resume', { threadId: binding.threadId, excludeTurns: true });
    if (epoch !== this.codex.epoch || !this.codex.connected || now.collaborationMode?.mode !== 'plan' || now.thread.status.type !== 'idle') return;
    this.offer(binding, turn);
  }

  /** New work in the session means the plan is no longer what the next turn would carry out. */
  supersede(binding: Binding): void {
    for (const a of this.store.pendingApprovals())
      if (a.threadId === binding.threadId && a.state === 'pending' && this.owns(JSON.parse(a.packet))) this.finish(a.token, 'expired');
  }

  async decide(a: Approval, packet: Packet, response: ApprovalResponse): Promise<void> {
    if (!approvalActions(packet).some(offered => offered === response.action)) throw Error('This decision is not offered for this request');
    const binding = this.store.binding(a.threadId);
    if (!binding) throw Error('This prompt is no longer active');
    if (response.action === 'decline') {
      // Keep planning: the session stays in plan mode and waits for the next message.
      if (!this.finish(a.token, 'submitted', response.receipt)) throw Error('This approval interaction was already handled');
      this.finish(a.token, 'resolved');
      this.store.setMeta(keptMeta + a.threadId, String(packet.params!.planTurn));
      return;
    }
    const threadId = a.threadId;
    const { thread } = await this.codex.request<{ thread: Thread }>('thread/read', { threadId });
    const latest = (await this.codex.request<{ data: Turn[] }>('thread/turns/list', { threadId, limit: 1, itemsView: 'summary', sortDirection: 'desc' })).data[0];
    if (a.epoch !== this.codex.epoch || !this.codex.connected) throw Error('This prompt is no longer active');
    if (latest?.id !== packet.params!.planTurn || thread.status.type !== 'idle') {
      this.finish(a.token, 'expired');
      throw Error('New work in this session superseded this plan.');
    }
    if (!this.finish(a.token, 'submitted', response.receipt)) throw Error('This approval interaction was already handled');
    try {
      await this.leavePlanMode(binding);
      const { queuedSubmission } = await this.codex.request<{ queuedSubmission: { id: string } }>('thread/queue/add', { threadId,
        clientUserMessageId: 'implement-' + a.token, input: [{ type: 'text', text: implementPlan, text_elements: [] }] });
      // Codex starts a queued submission itself when the session is idle. Start it only if it is still waiting.
      const waiting = await this.codex.request<{ data: Array<{ id: string }> }>('thread/queue/list', { threadId, cursor: null, limit: 100 });
      if (waiting.data.some(q => q.id === queuedSubmission.id)) {
        try { await this.codex.request('thread/queue/start', { threadId, queuedSubmissionId: queuedSubmission.id }); }
        catch (error) { if (!(error instanceof RpcError)) throw error; }
      }
      this.finish(a.token, 'resolved');
    } catch (error) {
      this.finish(a.token, 'expired');
      throw error;
    }
  }
}
