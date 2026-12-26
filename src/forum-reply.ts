import { sha256Hex } from './digest.js';
import { attachmentBytes, type ForumMessage } from './forum-api.js';
import { fileLimit } from './forum-task.js';

const name = 'reply.md';
const marker = '\n\n-# Full reply attached · SHA-256 ';
export type FullReply = { name: string; data: Buffer; hash: string };

function markedHash(content: string) {
  const index = content.lastIndexOf(marker);
  if (index < 0) return undefined;
  return content.slice(index + marker.length).match(/^`([0-9a-f]{64})`$/)?.[1];
}

function preview(text: string, hash: string) {
  const fragment = text.slice(0, 1100).replace(/[\ud800-\udbff]$/, '').trimEnd();
  const close = (fragment.match(/^```/gm)?.length ?? 0) % 2 ? '\n```' : '';
  return fragment + '…' + close + marker + '`' + hash + '`';
}

export function prepareReply(text: string, inlineLimit = 2000): { content: string; full?: FullReply } {
  if (text.length <= inlineLimit && !markedHash(text)) return { content: text };
  if (!text.trim() || Buffer.byteLength(text) > fileLimit) throw new Error('Use nonempty reply text up to 10 MiB.');
  const data = Buffer.from(text);
  const hash = sha256Hex(data);
  return { content: preview(text, hash), full: { name, data, hash } };
}

export function attachedReply(message: ForumMessage) {
  return !!markedHash(message.content) || message.attachments.some(file => file.filename === name);
}

export function replyHash(message: ForumMessage) {
  const [file] = message.attachments;
  const hash = markedHash(message.content);
  const named = file?.filename === name;
  if (!hash && !named) return undefined;
  if (!hash || !message.author.bot || message.webhook_id || message.edited_timestamp ||
      message.attachments.length !== 1 || !named)
    {throw new Error('The full reply is missing or changed. Check the original answer.');}
  return hash;
}

export async function readReply(message: ForumMessage, hash: string, limit = fileLimit) {
  const [file] = message.attachments;
  if (!file || replyHash(message) !== hash) throw new Error('Discord did not confirm the full reply.');
  const data = await attachmentBytes(file, message.channel_id, limit);
  if (sha256Hex(data) !== hash) throw new Error('Full reply digest mismatch.');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  if (preview(text, hash) !== message.content) throw new Error('The preview and full reply disagree.');
  return text;
}
