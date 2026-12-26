import { threadIn } from './discord-board-interaction.js';
import type { Client } from 'discord.js';
import { discordNotFound } from './chat.js';

export async function discordBotId(client: Client) {
  return client.user?.id ?? (await client.users.fetch('@me', { cache: false, force: true })).id;
}

export async function discordDirectoryNames(
  client: Client,
  guildId: string,
  forum: string,
  kind: 'actor' | 'post',
  id: string
) {
  try {
    if (kind === 'post') {
      const channel = threadIn(await client.channels.fetch(id, { force: true }), forum);
      return channel?.guildId === guildId ? [channel.name] : [];
    }
    const guild = await client.guilds.fetch(guildId);
    const member = await guild.members.fetch({ user: id, force: true });
    return [member.displayName, member.user.username];
  } catch (error) {
    if (
      discordNotFound(error, 10007) ||
      discordNotFound(error, 10003) ||
      (error as { status?: number })?.status === 403
    )
      {return [];}
    throw error;
  }
}
