import { ComponentType, type APIMessageComponent, type APIUnfurledMediaItem, type Message } from 'discord.js';
import { card } from './render.js';
import { attachmentReceiptKey } from './board-publication.js';
import type { Store } from './store.js';
import type { prepareDiscordPayload } from './components.js';
import { rejectedReviewNotice, retryingReviewNotice, withoutGeneratedFile } from './uploads.js';
import type { Delivery, DeliveryReceipt, UploadedFile } from './types.js';

export type DiscordPayload = ReturnType<typeof prepareDiscordPayload>;
export type ReceiptFooter = { exact: string } | { marker: string };
export type Written = { message: Message; plan: DiscordPayload } & DeliveryReceipt;
export type MessageWrite = { kind: 'send'; nonce: string } | { kind: 'edit'; id: string };
type Components = ReadonlyArray<{ toJSON(): APIMessageComponent }>;
/** The parts of a message that carry files. A partial message can arrive without them. */
export type FileCarrier = { attachments?: Message['attachments']; components?: Components };

export function requiresDeliveryCheck(delivery: Delivery, kind: MessageWrite['kind']): boolean {
  const task = delivery.boardTask;
  return Boolean((kind === 'send' && delivery.swarmRun) || task?.audit || task?.contributor || task?.publication || task?.managedReply);
}

export function turnControlCard(content: string, tone: 'success' | 'warning'): Delivery {
  return card(content, { title: 'Diswarm', hideHeader: true, tone });
}

function fileNotes(delivery: Delivery, retrying: boolean): string[] {
  if (delivery.file?.requiredForActions) return [retrying ? retryingReviewNotice : rejectedReviewNotice];
  if (retrying) return ['Attachments are temporarily unavailable. Diswarm is retrying automatically; you do not need to do anything.'];
  return ['Discord rejected the file upload; the text reply is shown here.',
    ...(delivery.file ? ['The full text attachment could not be delivered.'] : [])];
}

export const withoutFiles = (delivery: Delivery, retrying: boolean): Delivery => ({ ...withoutGeneratedFile(delivery), artifacts: undefined,
  artifactNotes: [...delivery.artifactNotes ?? [], ...fileNotes(delivery, retrying)] });

export function hasReceiptFooter(message: Message, receipt: ReceiptFooter) {
  return message.components.some(part => {
    const group = part.toJSON();
    if (group.type !== ComponentType.Container) return false;
    if ('exact' in receipt) return group.components.findLast(c => c.type === ComponentType.TextDisplay)?.content === receipt.exact;
    const last = group.components.at(-1);
    return last?.type === ComponentType.TextDisplay && last.content.startsWith('-# ') && last.content.endsWith(' · ' + receipt.marker);
  });
}

export function containerText(parts: Components) {
  return parts.flatMap(part => {
    const group = part.toJSON();
    return group.type === ComponentType.Container ? group.components.filter(c => c.type === ComponentType.TextDisplay).map(c => c.content) : [];
  });
}

/** V2 file/gallery uploads may be present only in components, with an empty attachments collection. */
export function messageFiles(message: FileCarrier): Array<{ id: string; name: string; url?:string }> {
  const files = [...message.attachments?.values() ?? []].map(a => ({ id: a.id, name: a.name, url:a.url }));
  const media = (item: APIUnfurledMediaItem, name?: string | null) => {
    if (item.attachment_id && name && !files.some(file => file.id === item.attachment_id)) {
      files.push({ id: item.attachment_id, name, url:item.url });
    }
  };
  const visit = (component: APIMessageComponent) => {
    if (component.type === ComponentType.File) media(component.file, component.name);
    // Our outgoing gallery sets its item description to the upload filename.
    else if (component.type === ComponentType.MediaGallery) component.items.forEach(item => media(item.media, item.description));
    if ('components' in component) component.components.forEach(visit);
  };
  for (const component of message.components ?? []) visit(component.toJSON());
  return files;
}

export function fileReceipt(store: Store, channelId: string, { message, plan, approvalReview, retryAttachments }: Written): DeliveryReceipt {
  const uploaded: UploadedFile[] = [];
  const available = messageFiles(message); const expected = plan.files;
  for (const file of expected) {
    const attachment = available.find(a => a.name === file.name);
    if (attachment) uploaded.push({ name: file.name, hash: file.hash, id: attachment.id });
  }
  if (uploaded.length !== expected.length || uploaded.length !== available.length) {
    return { retryAttachments: true, approvalReview: approvalReview && { ...approvalReview, state: 'unavailable' } };
  }
  store.setMeta(attachmentReceiptKey(channelId, message.id, plan.source), JSON.stringify(uploaded));
  return { approvalReview, ...(retryAttachments ? { retryAttachments: true } : {}) };
}
