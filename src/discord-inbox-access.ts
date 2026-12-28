import { ChannelType, type Client } from 'discord.js';
import type { Config } from './config.js';
import type { DecisionAccess } from './decision-access.js';
import { discordNotFound } from './chat.js';
import { discordDecisionAccess } from './discord-decisions.js';

type Settings = Pick<Config, 'allowedUserIds' | 'boardForumId' | 'guildId'>;
const batchSize = 16;

function inaccessible(error: unknown) {
  return discordNotFound(error, 10003) ||
    (typeof error === 'object' && error !== null && 'status' in error && error.status === 403);
}

async function publicPost(client: Client, config: Settings, id: string) {
  try {
    const post = await client.channels.fetch(id, { force: true });
    if (post?.id === id && post.type === ChannelType.PublicThread &&
        post.guildId === config.guildId && post.parentId === config.boardForumId) return post.name;
    return undefined;
  } catch (error) {
    if (inaccessible(error)) return undefined;
    throw error;
  }
}

export function discordBoardAccess(client: Client, config: Settings): DecisionAccess {
  const access: DecisionAccess = (owner, channel, mode, message) =>
    discordDecisionAccess(client, config, { owner, id: channel, mode, message });
  access.readPosts = async (owner, ids) => {
    const names = new Map<string, string>();
    const forum = config.boardForumId;
    if (!forum || !config.allowedUserIds.includes(owner)) return null;
    for (let i = 0; i < ids.length; i += batchSize) {
      await Promise.all(ids.slice(i, i + batchSize).map(async id => {
        const name = await publicPost(client, config, id);
        if (name !== undefined) names.set(id, name);
      }));
    }
    // Public posts inherit their audience from the forum. Check it after even the slowest post lookup.
    return await access(owner, forum, 'read') ? names : null;
  };
  return access;
}
