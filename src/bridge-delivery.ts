import type { Config } from './config.js';
import { InactiveBoardPost, invalidDelivery, MissingMessageError, MissingThreadError } from './chat.js';
import type { Artifacts } from './artifacts.js';
import type { Outgoing, Store } from './store.js';
import { prepareUploads } from './uploads.js';
import { deliveryNonce, message } from './render.js';
import { sentMessage, storedApproval, type ChatPort, type Delivery, type DeliveryReceipt } from './types.js';

export type DeliveryContext = {
  store: Store;
  chat: ChatPort;
  artifacts: Artifacts;
  config: Config;
  log: (text: string) => void;
  /** Starts recovery of a deleted thread without waiting for it. */
  recover: (channel: string) => void;
};

async function withArtifacts({ artifacts, log }: DeliveryContext, row: Outgoing, source: Delivery): Promise<Delivery> {
  try { return await artifacts.prepare(row.key, source); }
  catch (error) {
    log(`Attachment preparation failed: ${String(error)}`);
    return { ...source, artifactNotes: ['Referenced files could not be prepared.'] };
  }
}

function nonceKey(row: Outgoing, delivery: Delivery) {
  if (delivery.boardTask?.scopedNonce) return JSON.stringify([row.key, row.channel, delivery.boardTask.id, row.generation]);
  return row.generation ? `${row.key}:${row.channel}:${row.generation}` : row.key;
}

function prepared(context: DeliveryContext, delivery: Delivery) {
  return delivery.approvalReview ? prepareUploads(delivery, [], context.config.artifacts).delivery : delivery;
}

function sendNonce({ store }: DeliveryContext, row: Outgoing, delivery: Delivery) {
  const firstSendRevision = store.beginSend(row);
  if (firstSendRevision === undefined) return undefined;
  return { nonce: deliveryNonce(nonceKey(row, delivery)), revised: firstSendRevision !== row.revision };
}

function markSent({ store, chat }: DeliveryContext, row: Outgoing, delivery: Delivery, sent: ReturnType<typeof sentMessage>) {
  if (sent.needsEdit) store.rememberMessage(row, sent.id);
  else store.delivered(row, sent.id, sent.approvalReview ?? delivery.approvalReview, sent.retryAttachments);
  if (delivery.boardTask) chat.boardMessageDelivered?.(row.channel, sent.id);
}

function markEdited({ store }: DeliveryContext, row: Outgoing, delivery: Delivery, receipt: void | DeliveryReceipt) {
  if (row.message) store.delivered(row, row.message, receipt?.approvalReview ?? delivery.approvalReview, receipt?.retryAttachments);
}

function offerPrivateReview(store: Store, row: Outgoing, { approvalReview, card, buttons }: Delivery) {
  if (!card || !approvalReview || row.key !== 'approval:' + approvalReview.token) return false;
  const approval = store.approval(approvalReview.token);
  if (approval?.state !== 'pending' || storedApproval(approval).method !== 'harness/permission') return false;
  const review = { id: 'dx:review:' + approval.token, label: 'Review privately' };
  const controls = [...(buttons ?? []).filter(b => b.id !== review.id), review];
  store.revise(row.key, {
    ...message('The tool preview could not be displayed. Approve once allows the entire tool call.', undefined, controls),
    approvalReview: { token: approval.token, state: 'unavailable' },
  });
  return true;
}

const receiptKinds = ['decision', 'plan', 'assigned', 'publication'] as const;
const correction = (delivery: Delivery) => !!(delivery.boardTask?.publication || delivery.boardTask?.contributor?.correction);

function boardReceipt(delivery: Delivery) {
  const { swarmRun, boardTask } = delivery;
  return !!swarmRun || receiptKinds.some(kind => boardTask?.[kind]) || correction(delivery);
}

function rejectionWarning(row: Outgoing, { boardTask }: Delivery): Delivery {
  if (boardTask) return { content: `Discord rejected the card for task ${boardTask.id}. Its current state is available in /diswarm task list.`, boardTask };
  if (row.key.startsWith('approval:')) {
    return message('Discord rejected the card format. Open the private review to inspect the approval.', undefined,
      [{ id: 'dx:review:' + row.key.slice(9), label: 'Review privately' }]);
  }
  return message('Discord could not display a message because it rejected the message format. Other messages can still arrive here.');
}

function blockInvalid({ store, log }: DeliveryContext, row: Outgoing, error: unknown) {
  if (store.blockDelivery(row, String(error)) && !row.key.startsWith('delivery-warning:')) {
    const payload: Delivery = JSON.parse(row.payload);
    if (offerPrivateReview(store, row, payload)) return;
    if (boardReceipt(payload)) { log(`Discord board receipt delivery blocked (${row.key}): ${String(error)}`); return; }
    store.enqueue(`delivery-warning:${row.key}:${row.generation}:${row.revision}`, row.channel, rejectionWarning(row, payload));
  }
  log(`Discord delivery blocked (${row.key}): ${String(error)}`);
}

const messageRemoved = (error: unknown, row: Outgoing) =>
  error instanceof MissingMessageError && error.channelId === row.channel && error.messageId === row.message;

function retryFailed({ store, log, recover }: DeliveryContext, row: Outgoing, error: unknown) {
  if (messageRemoved(error, row)) {
    const delivery: Delivery = JSON.parse(row.payload);
    if (correction(delivery)) store.blockDelivery(row, 'The published Discord message was removed.');
    else store.recreateMessage(row);
  } else {
    store.retry(row);
    if (error instanceof MissingThreadError && error.channelId === row.channel) recover(row.channel);
  }
  log(`Discord delivery failed: ${String(error)}`);
}

function deliveryBlocked(context: DeliveryContext, row: Outgoing, error: unknown) {
  if (error instanceof InactiveBoardPost) context.store.blockDelivery(row, InactiveBoardPost.code);
  else if (invalidDelivery(error)) blockInvalid(context, row, error);
  else {
    retryFailed(context, row, error);
    return false;
  }
  return true;
}

const holdsChannel = (context: DeliveryContext, row: Outgoing, error: unknown) => !deliveryBlocked(context, row, error) && !row.partial;

/** Sends or edits every queued delivery. A channel whose delivery failed for a retryable reason waits for the next flush. */
export async function flushDeliveries(context: DeliveryContext): Promise<void> {
  const failedChannels = new Set<string>();
  // Each row awaits only Discord itself and any referenced files, so a send starts in the same tick as the flush.
  for (const row of context.store.outgoing()) {
    if (failedChannels.has(row.channel) || !context.store.currentDelivery(row)) continue;
    try {
      const source: Delivery = JSON.parse(row.payload);
      const delivery = prepared(context, source.artifactRequest ? await withArtifacts(context, row, source) : source);
      if (!context.store.currentDelivery(row)) continue;
      if (row.message) {
        markEdited(context, row, delivery, await context.chat.edit(row.channel, row.message, delivery));
        continue;
      }
      const send = sendNonce(context, row, delivery);
      if (!send) continue;
      markSent(context, row, delivery, sentMessage(await context.chat.send(row.channel, delivery, send.nonce, { revisedWithoutReceipt: send.revised, unconfirmedSend: row.firstSendRevision != null })));
    } catch (error) {
      if (holdsChannel(context, row, error)) failedChannels.add(row.channel);
    }
  }
}
