import { expect, spyOn, test } from 'bun:test';
import { ChannelType, REST, Routes, type Client } from 'discord.js';
import { discordPlanPublisher } from '../src/discord-plan-post.js';
import type { Config } from '../src/config.js';

test('publish a Diswarm forum post and recover current or legacy starters after a rename', async () => {
  const guildId = '71';
    const forumId = '72';
    const origin = '81';
    const launcher = '111';
    const bot = '222';
    const key = 'Pipeline abc · task 1';
  const step = { title: 'Original title', marker: key, launcher, origin };
  const body = key + '\nReplies in this post are recorded in the task work log.';
  const starter = 'Diswarm ' + body;
  let archivedStarter = starter;
  let allow = true;
    let duplicate = false;
    let omitted = false;
    let scans = 0;
  const parent = {
    id: forumId,
    type: ChannelType.GuildForum,
    availableTags: [],
    flags: { has: () => false },
    permissionsFor: () => ({ has: () => allow }),
    guild: {
      members: { fetch: async () => ({ isCommunicationDisabled: () => false }) },
      roles: { fetch: async () => [] }
    }
  };
  const thread = (id: string, changes: Record<string, unknown> = {}) => ({
    id,
    type: ChannelType.PublicThread,
    guild_id: guildId,
    parent_id: forumId,
    owner_id: bot,
    name: 'Renamed by moderator',
    thread_metadata: { archive_timestamp: '2026-10-01T00:00:00Z' },
    ...changes
  });
  const api = {
    get: async (path: string, opts?: { query: URLSearchParams }) => {
      if (path === Routes.guildActiveThreads(guildId))
        {return { threads: [thread('90', { owner_id: launcher }), thread('91', { parent_id: '999' }), thread('92')] };}
      if (path === Routes.channelThreads(forumId, 'public')) {
        scans++;
        return opts?.query.has('before')
          ? { threads: omitted ? [] : [thread('95')], has_more: false }
          : { threads: [thread('93')], has_more: true };
      }
      if (path === Routes.channelMessage('92', '92'))
        {return { id: '92', channel_id: '92', author: { id: launcher }, content: starter };}
      if (path === Routes.channelMessage('93', '93'))
        {return { id: '93', channel_id: '93', author: { id: bot }, content: duplicate ? starter : 'Another task' };}
      if (path === Routes.channelMessage('95', '95'))
        {return { id: '95', channel_id: '95', author: { id: bot }, content: archivedStarter };}
      throw new Error('Unexpected forum read ' + path);
    }
  };
  const client = {
    user: { id: bot },
    token: 'test-only',
    channels: {
      fetch: async (id: string) =>
        id === forumId
          ? parent
          : {
              id: origin,
              type: ChannelType.PublicThread,
              parentId: forumId,
              guildId,
              appliedTags: [],
              createdTimestamp: 1
            }
    },
    rest: api
  } as unknown as Client;
  const partial: Partial<Config> = { guildId, boardForumId: forumId };
  const planConfig = partial as Config;
  const p = discordPlanPublisher(client, planConfig);
  await p.check(origin, launcher);
  const create = spyOn(REST.prototype, 'post').mockResolvedValue(thread('95'));
  try {
    expect(await p.publish(step, () => true, async () => {})).toBe('95');
    expect(create).toHaveBeenCalledWith(Routes.threads(forumId), {
      body: { name: step.title, applied_tags: [], message: { content: starter, allowed_mentions: { parse: [] } } }
    });
  } finally {
    create.mockRestore();
  }
  // A lost creation response surfaces as itself from a client that makes one attempt. The loop below
  // then finds the post by lookup, as the planner does once an attempt is on record.
  const lost = new Error('socket hang up');
  let retries: number | undefined;
  const dropped = spyOn(REST.prototype, 'post').mockImplementation(function (this: REST) {
    retries = this.options.retries;
    return Promise.reject(lost);
  });
  try {
    await expect(p.publish(step, () => true, async () => {})).rejects.toBe(lost);
    expect(dropped).toHaveBeenCalledTimes(1);
    expect(retries).toBe(0);
  } finally {
    dropped.mockRestore();
  }
  for (const name of ['Diswarm', 'Agent Disboard', 'Discordex']) {
    archivedStarter = name + ' ' + body;
    scans = 0;
    expect(
      await p.publish(
        step,
        () => false,
        async () => {}
      )
    ).toBe('95');
    expect(scans).toBe(2);
  }
  duplicate = true;
  await expect(
    p.publish(
      step,
      () => false,
      async () => {}
    )
  ).rejects.toThrow(/More than one/);
  duplicate = false;
  omitted = true;
  await expect(
    p.publish(
      step,
      () => false,
      async () => {}
    )
  ).rejects.toThrow(/unconfirmed/);
  allow = false;
  await expect(p.check(origin, launcher)).rejects.toThrow(/permission/);
  await expect(
    p.publish(
      step,
      () => {
        throw new Error('Premature attempt');
      },
      async () => {}
    )
  ).rejects.toThrow(/permission/);
});
