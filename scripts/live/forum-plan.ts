import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Routes } from 'discord.js';
import { z } from 'zod';
import { discord, forum as fixtureForum, guild as fixtureGuild } from '../../test/fixtures/forum.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { ForumAgent, type RecordView } from '../../src/forum-agent.js';
import { forumThreads, postReceipt, type Transport } from '../../src/forum-api.js';
import { forumCommand } from '../../src/forum-cli.js';
import { discordId } from '../../src/forum-task.js';
import { temporaryDirectory } from '../../src/temporary-directory.js';
import { archivedTrial } from './forum-transfer.js';

const first = 'Scripted plan · first task'; const last = 'Scripted plan · dependent task';
const fixture = 'Testing plan recovery. No action needed.';
const receipt = z.object({ plan: z.string(), release: z.string(), tasks: z.array(z.object({ id: z.string() })) });

function scoped(rest: Transport, site: ForumAgent, created: (post: string) => void, stopping: boolean) {
  const posts: string[] = [];
  const allowed = new Set<string>([Routes.user('@me'), Routes.currentApplication(), Routes.channel(site.forum)]);
  let writes = 0; let disconnected = false;
  const transport: Transport = {
    async get(path, options) {
      if (disconnected) throw new Error('Scripted disconnect');
      const archive = path === Routes.channelThreads(site.forum, 'public');
      if (archive || path === Routes.guildActiveThreads(site.guild)) {
        const threads = [];
        for await (const thread of forumThreads(rest, site, archive))
          {if (posts.includes(thread.id) && !!thread.thread_metadata?.archived === archive) threads.push(thread);}
        return { threads, has_more: false };
      }
      assert(allowed.has(path), 'Unexpected read outside the plan');
      return rest.get(path, options);
    },
    async post(path, options) {
      const creating = path === Routes.threads(site.forum);
      assert(!disconnected && writes < 12);
      assert(creating ? posts.length < 3 : posts.some(p => path === Routes.channelMessages(p)));
      const response = await rest.post(path, options);
      writes++;
      if (creating) {
        const post = discordId(postReceipt.parse(response).id);
        posts.push(post);
        created(post);
        allowed.add(Routes.channel(post));
        allowed.add(Routes.channelMessage(post, post));
        allowed.add(Routes.channelMessages(post));
      }
      if (writes === 7 || writes === 8 || (stopping && writes === 12)) {
        disconnected = true;
        throw new Error('Scripted disconnect');
      }
      return response;
    }
  };
  return { posts, get writes() { return writes; }, reconnect() {
    disconnected = false;
    return ForumAgent.connect(transport, site.forum);
  } };
}

async function replayPhone(plan: RecordView, tasks: RecordView[]) {
  const d = discord();
  for (const { thread, messages } of [plan, ...tasks]) {
    assert(thread.thread_metadata);
    d.posts.set(thread.id, {
      thread: { ...thread, thread_metadata:thread.thread_metadata, guild_id:fixtureGuild, parent_id:fixtureForum },
      messages: messages.map(m => ({ ...m, message_reference: m.message_reference && { ...m.message_reference, guild_id:fixtureGuild } }))
    });
  }
  await using ui = phone(d);
  for (const { thread } of [plan, ...tasks]) {
    const page = await ui.interact('plan', undefined, true, { channelId:thread.id });
    assert(page.content.includes(plan.task.stopped ? 'Stopped' : 'Completed'));
    const queue = await ui.interact(page.press('Work queue'),undefined,true,{channelId:thread.id});
    assert(queue.content.includes('No tasks in this view.') && queue.press('Ready 0'));
    if (plan.task.stopped) {
      assert(page.content.includes('1/2 done') && page.content.includes('1 cancelled'));
      assert(page.buttons.some(b => b.url?.endsWith('/' + plan.thread.id + '/' + plan.task.stopped?.id)));
    } else assert(page.content.includes('2/2 done'));
    assert(page.buttons.some(b => b.url?.endsWith('/' + plan.thread.id + '/' + plan.task.revision)));
    for (const [i,item] of tasks.entries()) {
      const button = page.buttons.find(b => b.label === 'Open ' + (i + 1));
      assert(button?.url?.endsWith('/' + item.thread.id + '/' + item.task.revision));
    }
  }
  return { interaction:'simulated', entries:3, targetsMatched:true };
}

async function check(agent: ForumAgent, posts: string[], stopping = false) {
  const read = agent.snapshot();
  const [plan, before, after] = await Promise.all(posts.map(id => read(id)));
  assert(plan && before && after);
  assert(before.thread.name === first && after.thread.name === last && plan.thread.name.startsWith('Publish plan · '));
  for (const item of [plan, before, after]) {
    const count: number = stopping ? (item === plan ? 5 : item === after ? 3 : 4) : 4;
    assert.equal(item.messages.length, count);
    assert.equal(item.accepted.size, count - 1);
    assert(item.messages.every(m => m.author.id === agent.me && m.author.bot && !m.webhook_id && !m.edited_timestamp));
    assert.equal(item.task.state, stopping && item === after ? 'cancelled' : 'done');
  }
  assert.deepEqual(before.task.needs, [plan.thread.id]);
  assert.deepEqual(after.task.needs, [plan.thread.id, before.thread.id]);
  assert(after.prerequisiteResults);
  assert.deepEqual(after.prerequisiteResults.map(p => p.message), [plan.task.revision, before.task.revision]);
  assert.equal(after.prerequisiteResults[1]?.result, 'First result.');
  const status = z.object({ phase:z.enum(['completed','stopped']), terminal:z.literal(true),
    queue:z.object({counts:z.object({all:z.literal(0)}),items:z.array(z.unknown()).length(0)}),
    counts: z.record(z.string(),z.number()), tasks: z.array(z.object({ id:z.string() })) })
    .parse(await forumCommand(agent,['plan',plan.thread.id]));
  if (stopping) {
    assert.equal(plan.task.operator, agent.me);
    assert.deepEqual(plan.task.stopped, { id:plan.messages[4]?.id, by:agent.me });
    assert.deepEqual(after.task.stopped, plan.task.stopped);
    assert(!after.task.lease && !after.task.holder);
  }
  assert.equal(status.phase, stopping ? 'stopped' : 'completed');
  assert.deepEqual(status.counts, stopping ? { done:1, cancelled:1 } : { done:2 });
  assert.deepEqual(status.tasks.map(t => t.id), [after.thread.id, before.thread.id]);
  return { posts, openQueue:status.queue.counts.all, phase:status.phase, terminal:status.terminal, phone:await replayPhone(plan,[after,before]), counts:status.counts, release: plan.task.revision, parent: before.task.revision, child: after.task.revision, stopped:plan.task.stopped, messages: 12 };
}

async function stopActive(reconnect: () => Promise<ForumAgent>, plan: string, release: string, task: {id:string;lease:{id:string}}) {
  const args = ['stop-plan',plan,release];
  await assert.rejects(forumCommand(await reconnect(),args), /Scripted disconnect/);
  const stopped = await forumCommand(await reconnect(),args);
  assert.deepEqual(await forumCommand(await reconnect(),args), stopped);
  await assert.rejects(forumCommand(await reconnect(), ['renew',task.id,'--claim',task.lease.id]), /stale/);
  await assert.rejects(forumCommand(await reconnect(), ['claim','--ready','--plan',plan]), /No ready/);
}

type Trial = { rest: Transport; forum: string; actor: string; created: (post: string) => void };
export const planTrial = (rest:Transport,forum:string,actor:string,created:Trial['created']) =>
  exercise({rest,forum,actor,created}, false);
export const stopPlanTrial = (rest:Transport,forum:string,actor:string,created:Trial['created']) =>
  exercise({rest,forum,actor,created}, true);

async function exercise({ rest, forum, actor, created }: Trial, stopping: boolean) {
  const site = await ForumAgent.connect(rest, forum);
  assert.equal(site.me, actor);
  const trial = scoped(rest, site, created, stopping);
  await using dir = await temporaryDirectory(join(process.cwd(), 'diswarm-plan-'));
  const file = join(dir.path, 'plan.json');
  await Bun.write(file, JSON.stringify([
    { key: 'verify', title: last, text: fixture, needs: ['prepare'], for: actor },
    { key: 'prepare', title: first, text: fixture, for: actor }
  ]));
  const args = ['plan', '--file', file, '--request', randomUUID()];
  if (stopping) args.push('--operator',actor);
  const reconnect = async () => {
    const agent = await trial.reconnect();
    assert.equal(agent.me, actor);
    return agent;
  };
  const preview = z.object({ digest: z.string() }).parse(await forumCommand(await reconnect(), [...args, '--preview']));
  assert.equal(trial.writes, 0);
  await assert.rejects(forumCommand(await reconnect(), args), /Scripted disconnect/);
  const [gate, parent] = trial.posts;
  assert(gate && parent);
  assert.equal(trial.writes, 7);
  assert.equal((await (await reconnect()).inspect(parent)).state, 'waiting');
  await assert.rejects(forumCommand(await reconnect(), ['claim', parent]), /unavailable/);
  await assert.rejects(forumCommand(await reconnect(), args), /Scripted disconnect/);
  const agent = await reconnect();
  const result = receipt.parse(await forumCommand(agent, args));
  const child = trial.posts[2];
  assert(child && gate === result.plan && result.tasks[0]?.id === child && result.tasks[1]?.id === parent);
  await assert.rejects(forumCommand(agent, ['claim', child]), /unavailable/);
  const pickup = z.object({ id:z.string(), lease:z.object({ id:z.string() }) });
  for (const [id, text] of [[parent,'First result.'],[child,'Second result.']] as const) {
    const claim: string[] = ['claim','--ready','--plan',gate,'--request','take-' + id];
    const held = pickup.parse(await forumCommand(await reconnect(), claim));
    assert.equal(held.id, id);
    assert.deepEqual(pickup.parse(await forumCommand(await reconnect(), claim)), held);
    if (stopping && id === child) await stopActive(reconnect,gate,result.release,held);
    else await forumCommand(agent, ['done', id, text, '--claim', held.lease.id]);
  }
  assert.deepEqual(receipt.parse(await forumCommand(await reconnect(), args)), result);
  const verified = await check(agent, trial.posts, stopping);
  assert.equal(verified.release, result.release);
  return { ...verified, title: 'Publish plan · ' + preview.digest.slice(0, 12), writes: trial.writes,
    interruptions:stopping ? [7,8,12] : [7,8], scopedClaims:2, recoveredClaims:2, prematureClaimsDenied:2, replayWrites:0, unrelatedMessageReads:0, directory:'restricted to three trial posts' };
}

if (import.meta.main) {
  const [title, ...ids] = process.argv.slice(2);
  assert(title && title.startsWith('Publish plan · ') && ids.length === 3);
  const posts = ids.map(discordId);
  const { agent, forum, production: gate } = await archivedTrial(discordId(posts[0]), title);
  const production = [gate];
  for (const [i, name] of [first, last].entries()) production.push((await archivedTrial(discordId(posts[i + 1]), name)).production);
  const result = await check(agent, posts, process.env.DISWARM_CHECK_STOP === '1');
  await using output = await temporaryDirectory(join(tmpdir(),'plan-denial-'));
  const args = ['checkout','--plan',discordId(posts[0]),'--after',result.release,'--from',agent.me,
    '--base','a'.repeat(40),'--output',output.path];
  await assert.rejects(forumCommand(agent,args), /completed plan with approved patches/);
  assert.deepEqual(await readdir(output.path),[]);
  console.log(JSON.stringify({ checkedAt: new Date(), forum, archived: true, ...result, production, checkoutDenied:true, remainingFiles:0 }));
}
