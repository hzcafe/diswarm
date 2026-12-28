import { ChannelType, PermissionFlagsBits, type Channel, type Client, type ForumChannel, type GuildMember } from 'discord.js';
import type { Config } from './config.js';
import { discordNotFound, discordStatus } from './chat.js';
import { discordBotId } from './discord-directory.js';
import type { DecisionAccess } from './board-decisions.js';

type AccessMode = 'read' | 'write';
type AccessConfig = Pick<Config, 'allowedUserIds' | 'guildId'>;
export interface ThreadAccessRequest { parentId: string | undefined; owner: string; id: string; mode: AccessMode; message?: string | undefined }
type ResolvedRequest = ThreadAccessRequest & { parentId: string };

export async function discordDecisionAccess(client: Client, config: AccessConfig & Pick<Config, 'boardForumId'>,
  request: Omit<ThreadAccessRequest, 'parentId'>): ReturnType<DecisionAccess> {
  return discordThreadAccess(client, config, { ...request, parentId: config.boardForumId });
}

export async function discordThreadAccess(client: Client, config: AccessConfig, request: ThreadAccessRequest): ReturnType<DecisionAccess> {
  const { parentId } = request;
  if (!config.allowedUserIds.includes(request.owner) || !parentId) return false;
  try {
    return await threadAccess(client, config, { ...request, parentId });
  } catch (error) {
    if (accessDenied(error)) return false;
    throw error;
  }
}

function accessDenied(error: unknown) {
  return discordNotFound(error, 10003) || discordNotFound(error, 10007) || discordNotFound(error, 10008) || discordStatus(error) === 403;
}

async function threadAccess(client: Client, config: AccessConfig, request: ResolvedRequest): ReturnType<DecisionAccess> {
  const found = await accessibleChannel(client, config, request);
  if (!found) return false;
  const { channel, parent } = found;
  const bot = await discordBotId(client);
  const people = [...new Set([request.owner, bot])];
  const [forum, members] = await Promise.all([
    parent ? channel : client.channels.fetch(request.parentId, { force: true }),
    Promise.all(people.map(user => channel.guild.members.fetch({ user, force: true }))),
    channel.guild.roles.fetch()
  ]);
  if (!configuredForum(forum, config.guildId) || lockedForWrite(channel, request.mode)) return false;
  if (!members.every(member => memberPermitted(forum, member, request.mode))) return false;
  if (request.message && !(await messageInThread(channel, request.id, request.message))) return false;
  return { name: channel.name };
}

async function accessibleChannel(client: Client, config: AccessConfig, request: ResolvedRequest) {
  const channel = await client.channels.fetch(request.id, { force: true });
  const parent = channel?.type === ChannelType.GuildForum && channel.id === request.parentId;
  if (!channel || (!parent && (channel.type !== ChannelType.PublicThread || channel.parentId !== request.parentId))
    || channel.guildId !== config.guildId) {return null;}
  return { channel, parent };
}
type AccessibleChannel = NonNullable<Awaited<ReturnType<typeof accessibleChannel>>>['channel'];

function configuredForum(forum: Channel | null, guildId: string): forum is ForumChannel {
  return forum?.type === ChannelType.GuildForum && forum.guildId === guildId;
}

function lockedForWrite(channel: AccessibleChannel, mode: AccessMode) {
  return mode === 'write' && channel.type === ChannelType.PublicThread && (channel.archived || channel.locked);
}

function memberPermitted(forum: ForumChannel, member: GuildMember, mode: AccessMode) {
  const rights = forum.permissionsFor(member);
  if (!rights.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) return false;
  return mode !== 'write' || (!member.isCommunicationDisabled() && rights.has(PermissionFlagsBits.SendMessagesInThreads));
}

async function messageInThread(channel: AccessibleChannel, id: string, message: string) {
  if (channel.type !== ChannelType.PublicThread) return false;
  const target = await channel.messages.fetch({ message, force: true });
  return target.id === message && target.channelId === id;
}
