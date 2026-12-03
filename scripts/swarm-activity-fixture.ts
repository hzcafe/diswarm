import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { MessageFlags, type ThreadChannel } from 'discord.js';
import { boardCli, type BoardService } from '../src/board-service.js';
import { interactActivity } from '../src/discord-activity.js';
import type { PilotForum } from './swarm-forum.js';

export const activityFixtureText = 'Activity pilot check for the assigned reviewer';
export async function verifyForumActivity(
  board: BoardService,
  dir: string,
  discord: PilotForum,
  post: ThreadChannel,
  owner: string,
  task: string,
  agent: string,
  evidence: number,
  evidenceMessage: string,
  delivery: Promise<string>
) {
  const worker = (...args: string[]) =>
    boardCli(dir, [...args, '--credential-file', join(dir, 'replacement-agent.key')]).then(JSON.parse);
  const mobile = async (token?: string) => {
    let reply: any, flags: number | undefined;
    await interactActivity(
      {
        user: { id: owner },
        id: randomUUID(),
        guildId: discord.guild,
        channel: post,
        channelId: post.id,
        isButton: () => Boolean(token),
        customId: token,
        options: { getString: () => null, getBoolean: () => true },
        deferReply: async (value: { flags: number }) => {
          flags = value.flags;
        },
        deferUpdate: async () => {},
        editReply: async (value: any) => {
          reply = value;
        },
        reply: async (value: any) => {
          throw new Error(value.content);
        }
      } as unknown as Parameters<typeof interactActivity>[0],
      board
    );
    if (!token) assert.equal(flags, MessageFlags.Ephemeral);
    return reply;
  };
  const first = await mobile(),
    link = 'https://discord.com/channels/' + discord.guild + '/' + post.id + '/';
  assert(
    first.content.includes(link + evidenceMessage) && first.content.includes('Evidence from the assigned worker.')
  );
  const read = first.components
    .flatMap((r: any) => r.toJSON().components)
    .find((b: any) => b.label === 'Mark all read');
  assert(read);
  const before = await worker('activity', task, 'mentions');
  const wait = worker('activity-wait', task, '--cursor', before.checkpoint, '--wait-seconds', '45');
  // This entry is delivered by the pilot bridge to the same post as the real patch.
  const text = activityFixtureText + ' @[agent:' + agent + ']. Administrative read check. The task brief is unchanged.';
  const { seq } = JSON.parse(
    await boardCli(dir, ['post', task, text, '--profile', 'pilot-coordinator', '--request-id', 'activity-post'])
  );
  const [addressed, message] = await Promise.all([wait, delivery]);
  assert.deepEqual(
    addressed.items.map((i: any) => [i.entry, i.reason, i.seen]),
    [[seq, 'mention', false]]
  );
  const actual = await discord.read(post.id, message);
  assert(
    JSON.stringify(actual.components).includes(activityFixtureText) || actual.content.includes(activityFixtureText)
  );
  const after = await mobile(read.custom_id);
  assert(
    after.content.includes('1 unread') &&
      after.content.includes(link + message) &&
      !after.content.includes(link + evidenceMessage)
  );
  const current = await worker('activity', task, 'mentions');
  assert(current.items.some((i: any) => i.entry === seq && i.message === message && i.seen === false));
  const ack = await worker('activity-read', task, 'page', '--cursor', addressed.panel, '--request-id', 'activity-ack');
  assert.equal(ack.marked, 1);
  const saved = await worker('activity', task, 'all');
  assert(saved.items.some((i: any) => i.entry === seq && i.seen === true));
  return {
    post: post.id,
    entry: seq,
    message,
    evidence,
    evidenceMessage,
    seenAfterAck: true,
    markAllPreservedArrival: true,
    recipient: 'agent:' + agent
  };
}
