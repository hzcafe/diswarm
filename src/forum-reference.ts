import type { ForumMessage, ForumThread } from './forum-api.js';

type Destination = Pick<ForumThread, 'id' | 'guild_id'>;

export function replyTo(message: Pick<ForumMessage, 'message_reference'>, thread: Destination) {
  const parent = message.message_reference;
  if (!parent || (parent.type ?? 0) !== 0 || (parent.channel_id ?? thread.id) !== thread.id ||
      (parent.guild_id ?? thread.guild_id) !== thread.guild_id) return undefined;
  return parent.message_id;
}

export function references(message: ForumMessage, thread: Destination, revision: string) {
  return replyTo(message, thread) === revision;
}

export function addressed(message: ForumMessage, me: string) {
  return message.mentions.some(user => user.id === me) || message.content.includes('<@' + me + '>') || message.content.includes('<@!' + me + '>');
}

export function directReason(message: ForumMessage, thread: Destination, me: string, own: Set<string>) {
  if (message.webhook_id) return undefined;
  if (addressed(message, me)) return 'mention';
  const parent = replyTo(message, thread);
  return parent && own.has(parent) ? 'reply' : undefined;
}
