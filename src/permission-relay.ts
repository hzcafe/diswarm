import { approvalControls } from './approvals.js';
import { reviewOptions } from './approval-options.js';
import { approvalDelivery } from './render.js';
import type { Approval, Store } from './store.js';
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
