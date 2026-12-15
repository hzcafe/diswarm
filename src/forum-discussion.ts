import type { RecordView } from './forum-agent.js';
import { ComponentType, SnowflakeUtil } from 'discord.js';
import { z } from 'zod';
import { getMessage, previousMessages, type ForumMessage, type ForumThread, type Transport } from './forum-api.js';
import { chatTagged, isSessionStarter, taskStarter } from './session-post.js';
import { controlText } from './forum-task.js';
import { connectionHeading, sessionDirections } from './render.js';

export function taskHistory({ task, messages, accepted }: RecordView) {
  const start = messages.findIndex(m => accepted.has(m.id));
  if (start < 0) return [];
  const history = messages.slice(start);
  if (task.adoption && start && messages[0]) history.unshift(messages[0]);
  return history;
}

export class MissingPost extends Error {}
export class SessionPost extends MissingPost {
  constructor() { super('Post outside the worker board.'); }
}

export function missing(error: unknown) {
  return error instanceof MissingPost || (error instanceof Error && 'status' in error && (error.status === 403 || error.status === 404));
}

const connection = z.object({
  type: z.literal(ComponentType.Container),
  components: z.array(z.object({ type: z.literal(ComponentType.TextDisplay), content: z.string() })).length(1)
});

function connected(message: ForumMessage) {
  if (!message.author.bot || message.webhook_id || message.components.length !== 1) return false;
  const card = connection.safeParse(message.components[0]).data;
  const [heading, directions] = card?.components[0]?.content.split('\n') ?? [];
  return heading?.includes('** · ' + connectionHeading) && directions?.startsWith(sessionDirections);
}

export function humanStarter(thread:ForumThread, starter:ForumMessage) {
  return starter.author.id===thread.owner_id && !starter.author.bot && !starter.edited_timestamp && !starter.webhook_id && !starter.message_reference?.type;
}

export function taskCandidate(thread:ForumThread, starter:ForumMessage, tags:readonly string[], includeChats:boolean) {
  if (!humanStarter(thread,starter)) return false;
  if (/^!task(?:\s|$)/.test(starter.content.trimStart())) return true;
  if (!includeChats || controlText(starter.content) || thread.last_message_id===thread.id) return false;
  return !tags.length || chatTagged(tags,thread.applied_tags);
}

function memberChat(starter: ForumMessage) {
  return !starter.author.bot && (!!starter.edited_timestamp || !taskStarter(starter.content));
}

function check(thread: ForumThread, starter: ForumMessage | undefined, reserved: boolean) {
  if (starter?.id !== thread.id) throw new MissingPost('Missing forum starter or Read Message History permission.');
  if (isSessionStarter(starter) || (reserved && memberChat(starter))) throw new SessionPost();
  if (starter.author.id !== thread.owner_id) throw new MissingPost('The original post owner is unavailable.');
  return starter;
}

type Scope = { rest: Transport; thread: ForumThread; tags: readonly string[] };

function reservedForPickup({ tags, thread }: Scope) {
  return tags.length > 0 && !chatTagged(tags, thread.applied_tags);
}

async function root({ rest, thread }: Scope, reserved: boolean) {
  return check(thread, await getMessage(rest, thread.id, thread.id), reserved);
}

export async function addressedStarter(scope: Scope) {
  const starter = await root(scope, reservedForPickup(scope));
  // A linked post can acquire the chat tag later. The connection is a reply on these member-created posts.
  if (scope.tags.length && memberChat(starter)) await readDiscussion(scope);
  return starter;
}

// Replies in the same millisecond can have smaller snowflakes than their parent.
function pastInput(oldest: string | undefined, start: number | undefined) {
  return start && oldest && SnowflakeUtil.timestampFrom(oldest) < start;
}

export async function readDiscussion(scope: Scope, since?: string) {
  const { tags, thread, rest } = scope;
  const reserved = reservedForPickup(scope);
  // A member's untagged task and a private session look identical in the forum directory.
  if (reserved) await root(scope, true);
  const rows: ForumMessage[] = [];
  const start = since && !tags.length ? SnowflakeUtil.timestampFrom(since) : undefined;
  let oldest: string | undefined;
  for (;;) {
    const page = await previousMessages(rest, thread.id, oldest);
    if (page.some(connected)) throw new SessionPost();
    rows.push(...page);
    oldest = page.at(-1)?.id;
    if (page.length < 100 || oldest === thread.id) break;
    if (pastInput(oldest, start)) {
      await root(scope, false);
      return rows.toReversed();
    }
  }
  check(thread, rows.at(-1), reserved);
  return rows.toReversed();
}
