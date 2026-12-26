import { PermissionFlagsBits, type Message } from 'discord.js';
import { messagesAfter, MissingThreadError } from './chat.js';
import type { Binding } from './types.js';
import { connectedBridge, type DiscordHost } from './discord-adapter-host.js';
import { prepareInput, type InboxSource } from './discord-adapter-input.js';
import { permitsInput } from './discord-adapter-inbox.js';

export async function hasUserInputAfter(host: DiscordHost, { channelId, cursor, owner }: { channelId: string; cursor: string; owner: string }): Promise<boolean> {
  const channel = await host.channel(channelId, false, true);
  const me = channel.guild.members.me ?? await channel.guild.members.fetchMe();
  if (!channel.permissionsFor(me).has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]))
    {throw new Error('Discord message history is unavailable.');}
  const after = BigInt(cursor);
  const isInput = (msg: Message) => msg.author.id === owner && !msg.author.bot && !msg.webhookId
    && BigInt(msg.id) > after && Boolean(msg.content.trim() || msg.attachments.size);
  for await (const msg of messagesAfter(channel, cursor)) {
    if (isInput(msg)) return true;
  }
  return host.buffered.get(channelId)?.some(isInput) ?? false;
}

/** Reads the messages a channel received after its saved cursor. */
async function readHistory(host: DiscordHost, binding: Binding, retry: Set<string>) {
  const key = `inbox-cursor:${binding.channelId}`;
  // A Discord thread's snowflake is a natural lower boundary for its messages.
  const cursor = host.store.getMeta(key) ?? binding.channelId;
  const channel = await host.channel(binding.channelId, false, true);
  for await (const msg of messagesAfter(channel, cursor, { cache: true, active: () => !host.closed })) {
    if (host.closed) break;
    await host.receive(msg);
    if (host.config.allowedUserIds.includes(msg.author.id)) retry.delete(msg.id);
    host.store.setMeta(key, msg.id);
  }
}

async function historyFailed(host: DiscordHost, binding: Binding, error: unknown) {
  if (host.closed || !(error instanceof MissingThreadError)) {
    console.error(`Discord history recovery for ${binding.channelId}: ${String(error)}`);
    return;
  }
  const bridge = connectedBridge(host);
  await bridge.serial(() => bridge.recoverChannel(binding.channelId))
    .catch((failure: unknown) => console.error(`Discord thread recovery for ${binding.channelId}: ${String(failure)}`));
}

/** Prepares again the inputs that were still preparing when the bridge stopped. */
async function retryPreparing(host: DiscordHost, binding: Binding, retry: Set<string>) {
  for (const id of retry) {
    if (host.closed) break;
    const input = host.store.inputPreparation(id);
    if (input?.state !== 'preparing' || !input.source) continue;
    const source: InboxSource = JSON.parse(input.source);
    if (!permitsInput(host, binding, source.userId)) {
      host.store.dropPreparingInput(id);
      continue;
    }
    await host.runInput(id, binding.threadId, () => prepareInput(host, id, source))
      .catch((error: unknown) => console.error(`Discord inbox recovery for ${id}: ${String(error)}`));
  }
}

async function drainBuffer(host: DiscordHost, buffer: Message[]) {
  for (let msg = buffer.shift(); !host.closed && msg; msg = buffer.shift()) {
    await host.receive(msg).catch((error: unknown) => console.error(`Discord input: ${String(error)}`));
  }
}

async function recoverBinding(host: DiscordHost, binding: Binding): Promise<void> {
  if (!connectedBridge(host).eligible(binding)) return;
  const buffer: Message[] = [];
  const retry = new Set(host.store.preparingInputIds(binding.threadId));
  host.buffered.set(binding.channelId, buffer);
  try {
    await readHistory(host, binding, retry);
  } catch (error) {
    await historyFailed(host, binding, error);
  } finally {
    await retryPreparing(host, binding, retry);
    // Keep this channel gated until its whole backlog is drained; other
    // channels can deliver while this one's history/download is pending.
    await drainBuffer(host, buffer);
    host.buffered.delete(binding.channelId);
  }
}

export async function recoverInbox(host: DiscordHost): Promise<void> {
  const roots = host.store.bindings().filter(binding => !binding.parentThreadId);
  for (const result of await Promise.allSettled(roots.map(binding => recoverBinding(host, binding))))
    {if (result.status === 'rejected') console.error(`Discord history recovery: ${String(result.reason)}`);}
}
