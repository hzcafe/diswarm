import type { Message } from 'discord.js';
import { chatTagIds, chatTagged, taskStarter } from './session-post.js';
import { threadIn } from './discord-board-interaction.js';
import { discordNotFound } from './chat.js';
import { compact, deliveryNonce } from './render.js';
import type { Binding } from './types.js';
import type { Store } from './store.js';
import { connectedBridge, type DiscordHost } from './discord-adapter-host.js';
import { prepareInput, type InboxSource } from './discord-adapter-input.js';

type InputPreparation = ReturnType<Store['inputPreparation']>;

/** The attachments of a message. A partial message can arrive without them. */
const attachmentsOf = (msg: { attachments?: Message['attachments'] }) => msg.attachments;
const quiet = { parse: [], repliedUser: false };

export function permitsInput(host: DiscordHost, binding: Binding, userId: string): boolean {
  return connectedBridge(host).runtimes.canUse(binding, userId);
}

function workerChat(host: DiscordHost, channel: Message['channel']) {
  const post = threadIn(channel, host.config.boardForumId);
  return chatTagged(chatTagIds(host.sessionForum?.availableTags), post?.appliedTags);
}

function skipsPickup(host: DiscordHost, msg: Message, channel: Message['channel']) {
  return msg.id !== msg.channelId || msg.author.bot || !!msg.webhookId || !host.config.allowedUserIds.includes(msg.author.id)
    || taskStarter(msg.content) || workerChat(host, channel);
}

export function topicStarter(host: DiscordHost, msg: Message, channel = msg.channel) {
  if (skipsPickup(host, msg, channel)) return undefined;
  return { post: msg.channelId, message: msg.id, author: msg.author.id, name: msg.member?.displayName ?? msg.author.username, text: msg.content };
}

function unavailableStarter(error: unknown) {
  return discordNotFound(error, 10003) || discordNotFound(error, 10008) ||
    (typeof error === 'object' && error !== null && 'status' in error && error.status === 403);
}

export async function readStarter(host: DiscordHost, post: string) {
  try {
    const channel = threadIn(await host.client.channels.fetch(post, { force: true }), host.config.boardForumId);
    if (!channel || channel.guildId !== host.config.guildId || channel.id !== post || channel.archived || channel.locked) return undefined;
    const msg = await channel.messages.fetch({ message: post, force: true });
    return msg.guildId === host.config.guildId && msg.channelId === post ? topicStarter(host, msg, channel) : undefined;
  } catch (error) {
    if (unavailableStarter(error)) return undefined;
    throw error;
  }
}

async function receiveTopic(host: DiscordHost, msg: Message) {
  const starter = topicStarter(host, msg);
  if (starter && host.pickup && (await host.pickup.pick(starter) || host.store.byChannel(msg.channelId))) return;
  await host.boardInbox?.receive(msg);
}

async function warnEmpty(host: DiscordHost, msg: Message): Promise<void> {
  const key = `non-text-reply:${msg.id}`;
  if (host.store.getMeta(key)) return;
  await msg.reply({ content: 'This message has no text or file attachment to forward.',
    nonce: deliveryNonce(key), enforceNonce: true, allowedMentions: quiet });
  host.store.setMeta(key, 'sent');
}

function freshSource(msg: Message): InboxSource {
  return {
    userId: msg.author.id, name: msg.member?.displayName ?? msg.author.username, content: msg.content,
    attachments: Array.from(attachmentsOf(msg) ?? [], ([id, { name, url, contentType, size }]) => [id, { name, url, contentType, size }]),
  };
}

/** The saved source of a retried input, with attachment URLs refreshed from the message. */
function inputSource(host: DiscordHost, msg: Message, binding: Binding, input: InputPreparation): InboxSource {
  const source: InboxSource = input?.source ? JSON.parse(input.source) : freshSource(msg);
  if (!input) host.store.reserveInput(msg.id, binding.threadId, JSON.stringify(source));
  else for (const [id, file] of source.attachments) file.url = attachmentsOf(msg)?.get(id)?.url ?? file.url;
  return source;
}

async function forwardInput(host: DiscordHost, msg: Message, source: InboxSource) {
  try {
    const reaction = await prepareInput(host, msg.id, source);
    if (reaction) await msg.react(reaction);
  } catch (error) {
    await msg.reply({ content: compact(String(error)), allowedMentions: quiet });
    throw error;
  }
}

function settled(input: InputPreparation, binding: Binding) {
  return !!input && (input.threadId !== binding.threadId || input.state !== 'preparing');
}

function routeMessage(host: DiscordHost, msg: Message): Promise<void> {
  // A session post can share the board forum; it is not a task, so the session gets its messages.
  const binding = host.store.byChannel(msg.channelId);
  if (!binding && threadIn(msg.channel, host.config.boardForumId)) return receiveTopic(host, msg);
  if (!binding || !permitsInput(host, binding, msg.author.id)) return Promise.resolve();
  const input = host.store.inputPreparation(msg.id);
  if (settled(input, binding)) return Promise.resolve();
  if (!input && !msg.content.trim() && !attachmentsOf(msg)?.size) {
    return host.runInput(msg.id, binding.threadId, () => warnEmpty(host, msg));
  }
  const source = inputSource(host, msg, binding, input);
  return host.runInput(msg.id, binding.threadId, () => forwardInput(host, msg, source));
}

function ignored(host: DiscordHost, msg: Message) {
  return host.closed || !host.bridge || msg.guildId !== host.config.guildId || msg.author.bot || !!msg.webhookId;
}

export function receiveMessage(host: DiscordHost, msg: Message): Promise<void> {
  if (ignored(host, msg)) return Promise.resolve();
  const pickup = host.pickup;
  if (pickup && threadIn(msg.channel, host.config.boardForumId)) {
    if (msg.id !== msg.channelId) return pickup.afterStarter(msg.channelId, () => routeMessage(host, msg));
    if (host.store.byChannel(msg.channelId)) return Promise.resolve();
  }
  return routeMessage(host, msg);
}
