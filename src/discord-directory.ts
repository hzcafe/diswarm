import type { Client } from 'discord.js';
import { discordNotFound } from './chat.js';

export async function discordDirectoryNames(
  client: Client,
  guildId: string,
  forum: string,
  kind: 'actor' | 'post',
  id: string
) {
  try {
    if (kind === 'post') {
      const channel = await client.channels.fetch(id, { force: true });
      return channel?.isThread() && channel.guildId === guildId && channel.parentId === forum ? [channel.name] : [];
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
      return [];
    throw error;
  }
}
