import { ApplicationCommandType, ChannelFlags, ChannelType, Events, GatewayDispatchEvents, type Client, type ForumChannel,
  type Interaction } from 'discord.js';
import { TopicPickup } from './topic-pickup.js';
import { ClaudeSdkSessions, claudeSdkHarness } from './claude-sdk.js';
import { hasTable } from './sqlite-columns.js';
import { diswarmCommand } from './discord-commands.js';
import { discordDirectoryNames } from './discord-directory.js';
import { discordPlanPublisher } from './discord-plan-post.js';
import { discordBoardAccess } from './discord-inbox-access.js';
import { BoardService } from './board-service.js';
import { DiscordBoardReactions, discordReactionSnapshot } from './discord-reactions.js';
import { BoardInbox } from './board-inbox.js';
import { Swarm } from './swarm.js';
import type { Bridge } from './bridge.js';
import type { Config } from './config.js';
import type { Store } from './store.js';
import type { DiscordHost } from './discord-adapter-host.js';
import { inboxNotice } from './discord-adapter-send.js';
import { readStarter } from './discord-adapter-inbox.js';

const gatewayErrors = new Map([
  [4014, 'Enable Message Content Intent in the Discord Developer Portal bot settings, then restart Diswarm'],
  [4004, 'Discord rejected the bot token'], [4013, 'Discord rejected the requested Gateway intents'],
]);

async function connectGateway(client: Client, token: string) {
  const ready = Promise.withResolvers<void>();
  const disconnected = ({ code }: { code: number }) => {
    const message = gatewayErrors.get(code);
    if (message) ready.reject(new Error(message));
  };
  const timer = setTimeout(() => ready.reject(new Error('Discord Gateway connection timed out')), 30_000);
  const connected = () => ready.resolve();
  client.once(Events.ClientReady, connected);
  client.once(Events.Error, ready.reject);
  client.on(Events.ShardDisconnect, disconnected);
  try { await Promise.all([client.login(token), ready.promise]); }
  finally {
    clearTimeout(timer);
    client.off(Events.ClientReady, connected);
    client.off(Events.Error, ready.reject);
    client.off(Events.ShardDisconnect, disconnected);
  }
}

async function sessionForum(client: Client, config: Config): Promise<ForumChannel> {
  const forum = await client.channels.fetch(config.sessionForumId);
  if (forum?.type !== ChannelType.GuildForum || forum.guildId !== config.guildId)
    {throw new Error('sessionForumId must identify a forum channel in the configured guild');}
  // Session posts carry no tags, so a forum that requires one would refuse every session.
  if (forum.flags.has(ChannelFlags.RequireTag)) throw new Error('The session forum requires a tag on new posts. Turn that off for sessionForumId.');
  return forum;
}

/** Connects to the Gateway, checks the configured channels and registers `/diswarm`. Returns the session forum. */
export async function login(host: Pick<DiscordHost, 'client' | 'config'> & { store: Store }, token: string): Promise<ForumChannel> {
  const { client, config } = host;
  await connectGateway(client, token);
  const channel = await client.channels.fetch(config.channelId);
  if (channel?.type !== ChannelType.GuildText || channel.guildId !== config.guildId) throw new Error('channelId must identify a text channel in the configured guild');
  const forum = await sessionForum(client, config);
  const command = diswarmCommand(config, host.store.db);
  const commands = channel.guild.commands;
  const registered = await commands.fetch();
  const old = registered.find(c => c.type === ApplicationCommandType.ChatInput && c.name === 'codex');
  const current = registered.find(c => c.type === ApplicationCommandType.ChatInput && c.name === 'diswarm');
  if (old && !current) await commands.edit(old.id, command.toJSON());
  else await commands.create(command);
  return forum;
}

function startPickup(host: DiscordHost, { bridge, board, key }: { bridge: Bridge; board: BoardService; key: string }): TopicPickup {
  const sessions = bridge.runtimes.provider(claudeSdkHarness.id);
  if (!(sessions instanceof ClaudeSdkSessions)) throw new Error('pickupSession needs harnesses.claudeSdk.');
  const pickup = new TopicPickup(bridge, board, {
    base: () => host.store.binding(key),
    fork: (base, post, title) => sessions.forkInto(base, post, title),
    tracksInput: (thread, input) => sessions.tracksInput(thread, input),
    starter: post => readStarter(host, post)
  });
  pickup.start();
  return pickup;
}

function boardInbox(host: DiscordHost, board: BoardService, forum: string) {
  const { client, config, store } = host;
  return new BoardInbox(board, store, config, {
    channel: id => host.channel(id, false, true, forum),
    downloadSlot: work => host.media.run(work),
    reactions: new DiscordBoardReactions(store, board, config, discordReactionSnapshot(client.rest, new Set(config.allowedUserIds)))
  });
}

function watchBoardEvents(client: Client, inbox: BoardInbox, guildId: string) {
  // Dispatch events include IDs even for posts, users and reactions absent from discord.js caches.
  for (const [event,action] of [[GatewayDispatchEvents.MessageReactionAdd,'add'],[GatewayDispatchEvents.MessageReactionRemove,'remove'],
    [GatewayDispatchEvents.MessageReactionRemoveAll,'clear'],[GatewayDispatchEvents.MessageReactionRemoveEmoji,'clear']] as const) {
    client.ws.on(event,data=>{void inbox.observeReaction(action,data).catch(error=>console.error('Board reaction:',error));});
  }
  const recoverBoard = () => { void inbox.catchUp().catch(error => console.error('Board history recovery:', error)); };
  client.on(Events.ShardResume, recoverBoard);
  client.on(Events.ShardReady, recoverBoard);
  client.on(Events.MessageUpdate, (_, msg) => {
    if (msg.guildId === guildId) void inbox.receive(msg).catch(error => console.error('Board edit:', error));
  });
  client.ws.on(GatewayDispatchEvents.MessageDelete, (data) => {
    void inbox
      .observeRemovals(data.guild_id, data.channel_id, [data.id])
      .catch((error) => console.error('Board delete:', error));
  });
  client.ws.on(GatewayDispatchEvents.MessageDeleteBulk, (data) => {
    void inbox
      .observeRemovals(data.guild_id, data.channel_id, data.ids)
      .catch((error) => console.error('Board bulk delete:', error));
  });
  recoverBoard();
}

/** Starts the task board on the configured forum, with its inbox, pickup and swarm. */
export function connectBoard(host: DiscordHost, bridge: Bridge, forum: string): void {
  const { client, config, store } = host;
  const board = new BoardService({ store, forum, flush: () => { void bridge.flush(); }, config,
    discordAccess: discordBoardAccess(client, config),
    sendNotice: (owner,marker,retry,allowed) => inboxNotice(host, { owner, forum, marker, retry, allowed }),
    directoryNames: (kind,id)=>discordDirectoryNames(client,{ guildId: config.guildId, forum },kind,id) });
  host.board = board;
  board.onNativeCard = () => { void host.deliverNativeCards().catch(error => console.error('Native task card:',error)); };
  board.listen(config.stateDir);
  host.pickup = config.pickupSession ? startPickup(host, { bridge, board, key: config.pickupSession }) : undefined;
  if (config.swarm || hasTable(store.db, 'board_workers'))
    {host.swarm = new Swarm(bridge, board, discordPlanPublisher(client, config));}
  board.onMemberReinstated=()=>{void host.boardInbox?.retryPending().catch(error=>console.error('Board pending messages:',error));};
  const inbox = boardInbox(host, board, forum);
  host.boardInbox = inbox;
  watchBoardEvents(client, inbox, config.guildId);
}

/** Routes Discord messages, interactions and deleted session posts to the adapter. */
export function listenForInput(host: DiscordHost, bridge: Bridge, interact: (interaction: Interaction) => Promise<void>): void {
  const { client, config, store } = host;
  client.on(Events.MessageCreate, msg => {
    const buffer = host.buffered.get(msg.channelId);
    if (buffer) buffer.push(msg);
    else void host.receive(msg).catch((error: unknown) => console.error(`Discord input: ${String(error)}`));
  });
  client.on(Events.InteractionCreate, interaction => { void interact(interaction).catch((error: unknown) => console.error(`Discord interaction: ${String(error)}`)); });
  client.on(Events.Error, error => console.error(`Discord: ${error.message}`));
  client.on(Events.ThreadDelete, channel => {
    if (host.closed || channel.guildId !== config.guildId) return;
    if (store.byChannel(channel.id)) {
      void bridge.serial(() => bridge.recoverChannel(channel.id)).catch((error: unknown) => console.error(`Discord thread recovery: ${String(error)}`));
      return;
    }
    const board = host.board;
    if (board && channel.parentId === config.boardForumId && !board.sourceFenced()) board.unlink(channel.id);
  });
}
