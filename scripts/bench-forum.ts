import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApplicationFlags, ChannelType, REST, Routes, type APIChannel } from 'discord.js';
import { sha256Json } from '../src/digest.js';
import { ForumAgent } from '../src/forum-agent.js';
import { compareIds, discordId } from '../src/forum-task.js';
import { configPath, discordToken } from '../src/install.js';
import { KeyedQueue } from '../src/keyed-queue.js';

type Source = { forum: string; get: REST['get'] };

function simulated(): Source {
  const guild = '100000000000000001'; const forum = '100000000000000002'; const user = '100000000000000003';
  const threads = Array.from({ length: 243 }, (_, i) => {
    const id = String(200000000000000000n + BigInt(i));
    return { id, name: 'Task ' + i, owner_id: user, guild_id: guild, parent_id: forum, type: ChannelType.PublicThread, last_message_id: id };
  });
  const pages = new Map<string, string>(threads.map(t => [Routes.channelMessages(t.id), t.id]));
  return { forum, async get(route) {
    await sleep(10);
    if (route === Routes.channel(forum)) return { id: forum, guild_id: guild, type: ChannelType.GuildForum };
    if (route === Routes.user('@me')) return { id: user, bot: true };
    if (route === Routes.currentApplication()) return { id: user, flags: ApplicationFlags.GatewayMessageContentLimited };
    if (route === Routes.guildActiveThreads(guild)) return { threads };
    const id = pages.get(route);
    assert(id);
    return [{ id, channel_id: id, author: { id: user }, content: '!task', attachments: [] }];
  }};
}

async function pilot(before?: string): Promise<Source> {
  const config = await Bun.file(configPath()).json();
  const forum = discordId(process.env.DISWARM_PILOT_FORUM_ID);
  const token = discordToken();
  assert(token && config.boardForumId === forum, 'Check the pilot bot and forum ID');
  const rest = new REST({ retries: 0 }).setToken(token);
  const parent = await rest.get(Routes.channel(forum)) as APIChannel;
  assert('guild_id' in parent && parent.guild_id === config.guildId && parent.name === 'swarm-pilot');
  assert(before || config.sessionForumId !== forum, 'Supply a post ID before the first linked session in this shared forum');
  if (!before) return { forum, get: rest.get.bind(rest) };
  const limit = discordId(before);
  return { forum, async get(route, options) {
    const channel = route.match(/^\/channels\/(\d+)/)?.[1];
    if (channel && channel !== forum) assert(compareIds(channel, limit) < 0, 'Outside benchmark window');
    const result = await rest.get(route, options);
    if (route !== Routes.guildActiveThreads(config.guildId)) return result;
    const { threads } = result as { threads: Array<{ id: string }> };
    return { threads: threads.filter(t => compareIds(t.id, limit) < 0) };
  } };
}

// The same scan on both sides keeps pagination, permissions and replay identical.
async function measure(source: Source, serial: boolean) {
  const queue = new KeyedQueue();
  let reads = 0; let active = 0; let peak = 0;
  const agent = await ForumAgent.connect({
    get(route, options) {
      const request = async () => {
        reads++;
        peak = Math.max(peak, ++active);
        try { return await source.get(route, options); }
        finally { active--; }
      };
      return serial ? queue.run('discord', request) : request();
    },
    async post() { throw new Error('Read-only benchmark'); }
  }, source.forum);
  const start = performance.now();
  const result = await agent.scan();
  const ms = performance.now() - start;
  assert(result.items.length > 0, 'No accessible posts to compare');
  return { ms, reads, peak, posts: result.items.length, unavailable: result.unavailable.length, digest: sha256Json(result) };
}

const mode = process.argv[2] ?? '--simulated';
assert(mode === '--simulated' || mode === '--pilot', 'Use bun scripts/bench-forum.ts [--pilot [BEFORE_POST]]');
const before = process.argv[3];
const source = mode === '--pilot' ? await pilot(before) : simulated();
const serial = await measure(source, true);
const concurrent = await measure(source, false);
assert.equal(serial.digest, concurrent.digest, 'Results differ. Check for activity during the scan.');
assert.equal(serial.reads, concurrent.reads, 'Discord request counts differ');
console.log(JSON.stringify({ mode, before, serial, concurrent, speedup: serial.ms / concurrent.ms }, null, 2));
