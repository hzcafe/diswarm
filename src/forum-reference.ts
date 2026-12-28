import type { ForumTask } from './forum-task.js';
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

export const firstLine = (text: string) => (text.split('\n', 1)[0] ?? '').trim();

export const writingFooter = (digest: string) => '\n-# Inputs SHA-256 `' + digest + '`';

export function completion(text: string, bot?: boolean) {
  const digest = bot && text.match(/`([0-9a-f]{64})`$/)?.[1];
  if (digest && text.endsWith(writingFooter(digest)))
    {return { result:text.slice(0, -writingFooter(digest).length), writtenInputs:digest };}
  return { result:text };
}

export function commandTarget(task: ForumTask, content: string) {
  if (firstLine(content) === '!resume' && task.hold) return task.hold.id;
  if (/^!clarify(?:\s|$)/.test(content.trimStart()) && task.questionId) return task.questionId;
  return task.revision;
}

function resumeReply(task: ForumTask, thread: ForumThread, message: ForumMessage) {
  if (task.hold) return references(message, thread, task.hold.id);
  if (!message.message_reference) return !message.author.bot;
  return references(message, thread, task.revision) || (!!task.questionId && references(message, thread, task.questionId));
}

// Bot commands reply to the transition they observed. Two competing claims can share a parent.
export function current(task: ForumTask, thread: ForumThread, message: ForumMessage) {
  if (firstLine(message.content) === '!resume') return resumeReply(task, thread, message);
  const directed = /^!(ask|clarify|stop-plan)(?:\s|$)/.test(message.content.trimStart());
  if (message.id === thread.id || (!directed && !message.author.bot && (!task.lease || task.holder !== message.author.id))) return true;
  return references(message, thread, commandTarget(task, message.content));
}
