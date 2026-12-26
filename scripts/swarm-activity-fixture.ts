import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { MessageFlags, type ThreadChannel } from 'discord.js';
import { boardCli, type BoardService } from '../src/board-service.js';
import { chatDevice } from './swarm-chat-fixture.js';
import { interactOperations } from '../src/discord-operations.js';
import type { Config } from '../src/config.js';
import { interactPresence } from '../src/discord-presence.js';
import { interactActivity } from '../src/discord-activity.js';
import type { PilotForum } from './swarm-forum.js';

interface ActivityReply {
  content: string;
  components: Array<{ toJSON(): { components: Array<{ label?: string; custom_id: string }> } }>;
}
interface ActivityItem { entry: number; reason: string; seen: boolean; message: string }

export const analyticsReply='Acknowledged the published evidence for the scripted analytics check.';
export const activityFixtureText = 'Activity pilot check for the assigned reviewer';
export async function verifyForumActivity({ board, dir, discord, post, owner, task, agent, evidence, evidenceMessage, delivery, historyConfig, answerDelivery }: {
  board: BoardService;
  dir: string;
  discord: PilotForum;
  post: ThreadChannel;
  owner: string;
  task: string;
  agent: string;
  evidence: number;
  evidenceMessage: string;
  delivery: Promise<string>;
  historyConfig?: Config;
  answerDelivery?: Promise<string>;
}) {
  const worker = (...args: string[]) =>
    boardCli(dir, [...args, '--credential-file', join(dir, 'replacement-agent.key')]).then(JSON.parse);
  const mobile = async (token?: string) => {
    let reply: ActivityReply | undefined;
    let flags: number | undefined;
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
        editReply: async (value: ActivityReply) => {
          reply = value;
        },
        reply: async (value: { content: string }) => {
          throw new Error(value.content);
        }
      } as unknown as Parameters<typeof interactActivity>[0],
      board
    );
    if (!token) assert.equal(flags, MessageFlags.Ephemeral);
    assert(reply);
    return reply;
  };
  const first = await mobile();
    const link = 'https://discord.com/channels/' + discord.guild + '/' + post.id + '/';
  assert(
    first.content.includes(link + evidenceMessage) && first.content.includes('Evidence from the assigned worker.')
  );
  const read = first.components
    .flatMap((r) => r.toJSON().components)
    .find((b) => b.label === 'Mark all read');
  assert(read);
  const before = await worker('activity', task, 'mentions');
  const presence = chatDevice({ invoke: i=>interactPresence(i as Parameters<typeof interactPresence>[0],board), guild: discord.guild, forum: board.tasks.forum, channel: post.id, owner });
  const list = await presence({command:'presence'});
  const show = await presence({select:list.control('Choose an agent'),values:[agent]});
  assert.equal(list.flags,MessageFlags.Ephemeral);
  assert(show.content.includes('Initial read · backlog unknown'));
  await worker('activity-poll',task,'--cursor',before.checkpoint);
  const quiet=await worker('presence');
  assert.equal(quiet.poll.waiting,false);
  assert.equal(quiet.poll.scope.task,task);
  const wait = worker('activity-wait', task, '--cursor', before.checkpoint, '--wait-seconds', '45');
  const stop=Date.now()+15_000;
  let phone=await presence({button:show.control('Refresh')});
  while(!phone.content.includes('Waiting for messages') && Date.now()<stop) {
    await Bun.sleep(50);
    phone=await presence({button:show.control('Refresh')});
  }
  assert(phone.content.includes('Waiting for messages'));
  assert(phone.content.includes('<#'+post.id+'>'));
  let health;
  if (historyConfig) {
    const host=JSON.parse(await boardCli(dir,['health']));
    const member=JSON.parse(await boardCli(dir,['health',owner]));
    assert(host.ready && host.registryReadable && host.host.waits>=1 && host.storage.databaseBytes>0 && host.storage.freeBytes>0);
    assert(member.ready && member.visibleHeldAgents===1 && !('host' in member));
    const ops=chatDevice({ invoke: i=>interactOperations(i as Parameters<typeof interactOperations>[0],board,historyConfig), guild: discord.guild, forum: board.tasks.forum, channel: post.id, owner });
    const dash=await ops({command:'operations'}); const service=await ops({button:dash.control('Service health')});
    assert.equal(dash.flags,MessageFlags.Ephemeral);
    assert(service.content.includes('Board service health** · Ready') && service.content.includes('Visible agents holding a poll · 1'));
    health={hostWaits:host.host.waits,visibleHeld:member.visibleHeldAgents,registryBytes:host.storage.databaseBytes,
      walBytes:host.storage.walBytes,freeBytes:host.storage.freeBytes,operatorPanel:true};
  }
  // This entry is delivered by the pilot bridge to the same post as the real patch.
  const text = activityFixtureText + ' @[agent:' + agent + ']. Administrative read check. The task brief is unchanged.';
  const { seq } = JSON.parse(
    await boardCli(dir, ['post', task, text, '--profile', 'pilot-coordinator', '--request-id', 'activity-post'])
  );
  const [addressed, message] = await Promise.all([wait, delivery]);
  assert.deepEqual(
    addressed.items.map((i: ActivityItem) => [i.entry, i.reason, i.seen]),
    [[seq, 'mention', false]]
  );
  const pending=await worker('presence');
  assert.equal(pending.poll.cursor,quiet.poll.cursor);
  assert.equal(pending.poll.waiting,true);
  assert.equal(pending.poll.held,false);
  assert(pending.poll.waitingSince>=quiet.poll.polledAt);
  const delivered=await presence({button:show.control('Refresh')});
  assert(delivered.content.includes('Matching work observed since'));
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
  if(health) {
    const refreshed=JSON.parse(await boardCli(dir,['health',owner]));
    assert.equal(refreshed.visibleHeldAgents,0);
  }
  const current = await worker('activity', task, 'mentions');
  assert(current.items.some((i: ActivityItem) => i.entry === seq && i.message === message && !i.seen));
  const ack = await worker('activity-read', task, 'page', '--cursor', addressed.panel, '--request-id', 'activity-ack');
  assert.equal(ack.marked, 1);
  const saved = await worker('activity', task, 'all');
  assert(saved.items.some((i: ActivityItem) => i.entry === seq && i.seen));
  await worker('activity-poll',task,'--cursor',addressed.checkpoint);
  let advanced=await worker('presence');
  assert.equal(advanced.poll.waiting,false);
  assert(advanced.poll.cursor>pending.poll.cursor);
  let listeners; let analytics;
  if (historyConfig) {
    // Keep the real consumer polling until the daemon's regular sampler sees it.
    const until=Date.now()+80_000; const from=new Date(quiet.poll.polledAt-60_000).toISOString();
    let sampledAt:number|undefined;
    while(Date.now()<until) {
      const report=JSON.parse(await boardCli(dir,['listeners',owner,from,new Date(Date.now()+1).toISOString()]));
      sampledAt=report.series.findLast((bucket:{max:number|null})=>bucket.max===1)?.at;
      if(sampledAt!==undefined) break;
      await Bun.sleep(3_000);
      await worker('activity-poll',task,'--cursor',addressed.checkpoint);
    }
    assert(sampledAt!==undefined,'The regular sampler must observe the assigned worker.');
    const bounds=[sampledAt,sampledAt+60_000].map(v=>new Date(v).toISOString());
    const report=JSON.parse(await boardCli(dir,['listeners',owner,...bounds]));
    assert.deepEqual(report.series,[{at:sampledAt,count:1,min:1,max:1,samples:1,expectedSamples:1}]);
    const ops=chatDevice({ invoke: i=>interactOperations(i as Parameters<typeof interactOperations>[0],board,historyConfig), guild: discord.guild, forum: board.tasks.forum, channel: post.id, owner });
    const dashboard=await ops({command:'operations'});
    assert.equal(dashboard.flags,MessageFlags.Ephemeral);
    const panel=await ops({button:dashboard.control('Listener history')});
    assert(panel.content.includes('Peak · 1 visible'));
    listeners={bounds,sampledAt,count:1,operatorPanel:true};
    const question=await discord.analyticsQuestion(post.id,agent);
    const source={channel:post.id,message:question.id};
    await board.recordDiscordReply({ actor: 'discord:'+owner,request: question.id,input: source,task: board.scopedTask(task),entry: {text:question.content,source},files: [] });
    const analyticsStart=new Date(quiet.poll.polledAt-120_000).toISOString();
    const readAnalytics=()=>boardCli(dir,['analytics',owner,analyticsStart,new Date(Date.now()+1).toISOString()]).then(JSON.parse);
    const beforeAnswer=await readAnalytics();
    const pendingAgent=beforeAnswer.responses.byAgent.find((a:{agent:string})=>a.agent==='agent:'+agent);
    assert(pendingAgent && pendingAgent.unanswered>=2,'The host and scripted member each addressed the same worker.');
    assert(answerDelivery);
    await worker('post',task,analyticsReply,'--request-id','analytics-ack');
    const answer=await answerDelivery;
    const actualAnswer=await discord.read(post.id,answer);
    assert((JSON.stringify(actualAnswer.components)+actualAnswer.content).includes(analyticsReply));
    const analyticsEnd=new Date(Date.now()+1).toISOString();
    const stats=JSON.parse(await boardCli(dir,['analytics',owner,analyticsStart,analyticsEnd]));
    const answered=stats.responses.byAgent.find((a:{agent:string})=>a.agent==='agent:'+agent);
    assert.equal(answered.answered,pendingAgent.answered+pendingAgent.unanswered);
    assert.equal(answered.unanswered,0);
    assert(stats.files.byUploader.some((u:{actor:string;bytes:number})=>u.actor==='agent:'+agent && u.bytes>0));
    assert(stats.interactions.links.some((e:{mentions:number})=>e.mentions>=1));
    const summary=await ops({button:dashboard.control('Message analytics')});
    assert(summary.content.includes('Board message analytics'));
    assert((await ops({button:summary.control('Responses')})).content.includes('90th percentile'));
    analytics={question:question.id,answer,bounds:[analyticsStart,analyticsEnd],messages:stats.messages.messages,words:stats.messages.words,files:stats.files,
      responses:stats.responses,interactions:stats.interactions,operatorPanel:true};
    advanced=await worker('presence');
  }
  return {
    listeners,analytics,health,
    presence:{quietCursor:quiet.poll.cursor, advancedCursor:advanced.poll.cursor, observedBacklogAt:pending.poll.waitingSince, heldInOwnerPanel:true, checkedAt:advanced.poll.polledAt},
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
