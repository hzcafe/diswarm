import { expect, test } from 'bun:test';
import { MessageFlags } from 'discord.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';
import { alice, bob, discord, forum, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';

const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };
const route = ['--from',owner,'--via',inboxBot];
const goal = 'Which GIF frame should we use? Write an explanation and apply the choice.';
const example = [
  { key:'apply',title:'Update',text:'Apply the frame decision in preview.ts and check the image.',kind:'code',needs:['pick'] },
  { key:'pick',title:'Choose',text:'Ask for the frame and report the answer.',kind:'text' }
];
const answer = JSON.stringify(example);
const unexpected = async () => { throw new Error('Unexpected inference'); };

function setup(scope = ' in sample', body = goal) {
  const d = discord();
  const source = d.create('Plan a preview','!plan <@' + publisher + '>' + scope + '\n' + body);
  const options = { ...settings, channelId:source };
  const ui = phone(d,options);
  const messages = d.posts.get(source)!.messages;
  const args = ['publish','--post',source,...route,'--planner','codex'];
  const call = async (respond: Respond = unexpected, signal?:AbortSignal) => forumCommand(await d.open(publisher),args,respond,signal);
  const request = async () => ui.interact((await ui.interact('plan')).press('Request draft'));
  const confirm = async () => (await ui.interact('plan')).press('Confirm publication');
  const stop = (by = owner) => d.send(source,by,'!stop',{ message_reference:{ message_id:messages[1]!.id } });
  return { ...d, source, ui, options, messages, args, call, request, confirm, stop, [Symbol.asyncDispose]:() => ui[Symbol.asyncDispose]() };
}

test('requesting a draft and confirming its full ordered briefs take separate private actions and public receipts',async () => {
  await using t = setup();
  const { ui, messages, source } = t;
  const hidden = t.create('Plan other','!plan <@' + publisher + '>\nPrivate',other);
  const preview = await ui.interact('plan');
  expect(preview.deferred).toBe(MessageFlags.Ephemeral);
  expect(preview.content).toContain(goal.slice(0,8));
  expect(preview.content).toContain('tokens');
  expect(preview.allowedMentions).toEqual({parse:[]});
  const ask = preview.press('Request draft');
  expect(ask.length).toBeLessThanOrEqual(100);
  expect(await t.call()).toEqual({published:false});
  const [waiting,duplicate] = await Promise.all([ui.interact(ask),ui.interact(ask)]);
  expect(waiting.content).toContain('!stop');
  expect(duplicate.content).toEqual(waiting.content);
  expect(messages).toHaveLength(2);
  expect(messages[1]?.message_reference?.message_id).toBe(source);
  expect(messages[1]?.content).toContain(owner);
  expect(await forumCommand(await t.open(publisher),['publish','--ready',...route],unexpected)).toEqual({published:false});
  expect(await forumCommand(await t.open(bob),['publish','--ready',...route,'--planner','codex'],unexpected)).toEqual({published:false});
  expect(await forumCommand(await t.open(publisher),['publish','--ready','--from',owner,'--via',bob,'--planner','codex'],unexpected)).toEqual({published:false});
  t.send(source,other,'Unrelated follow-up');
  let calls = 0;
  const result = await forumCommand(await t.open(publisher),['publish','--ready',...route,'--planner','claude'],async (h,prompt,signal) => {
    calls++;
    expect(h).toBe('claude');
    expect(signal?.aborted).toBeFalse();
    expect(prompt).not.toContain('Unrelated follow-up');
    expect(JSON.parse(prompt.split('\n').at(-1)!)).toEqual({goal,project:'sample'});
    return '```json\n' + answer + '\n```';
  });
  expect(result).toEqual({ published:false, drafted:true, source, tasks:2, reply:messages[3]?.id, request:messages[1]?.id });
  expect(calls).toBe(1);
  expect(messages[3]?.message_reference?.message_id).toBe(messages[1]?.id);
  expect(messages[3]?.author.id).toBe(publisher);
  expect(await t.call()).toEqual({published:false});
  await ui.interact(ask);
  expect(messages).toHaveLength(4);
  expect(t.posts.size).toBe(2);
  await using fresh = phone(t,t.options);
  const page = await fresh.interact(waiting.press('Refresh'));
  expect(page.content).toContain(example[0]!.text);
  expect(page.content).toContain(example[1]!.text);
  expect(page.content.indexOf('Choose')).toBeLessThan(page.content.indexOf('Update'));
  expect(page.content).toContain('Code · after `pick`');
  const button = page.press('Confirm publication');
  expect(button).not.toBe(ask);
  await fresh.interact(button);
  await fresh.interact(button);
  expect(messages).toHaveLength(5);
  expect(messages[4]?.message_reference?.message_id).toBe(messages[3]?.id);
  t.stop();
  const published = await t.call() as {plan:string;release:string};
  expect(messages[6]?.message_reference?.message_id).toBe(messages[4]?.id);
  expect(await t.call()).toEqual(published);
  expect(t.posts.size).toBe(5);
  const pick = [...t.posts.values()].find(p => p.thread.name === 'Choose')!.thread.id;
  const apply = [...t.posts.values()].find(p => p.thread.name === 'Update')!.thread.id;
  expect((await t.run(alice,'show',pick)).project).toBeUndefined();
  expect(await t.run(alice,'show',apply)).toMatchObject({ project:'sample', needs:[published.plan,pick], state:'waiting' });
  const stop = await fresh.interact((await fresh.interact('plan')).press('Stop plan'));
  expect((await fresh.interact(stop.press('Confirm stop'))).content).toContain('2 cancelled');
  const status = await t.run(publisher,'report','--post',source,...route);
  expect(status).toMatchObject({ phase:'stopped',cancelled:2 });
  expect(await t.run(publisher,'report','--post',source,...route)).toEqual(status);
  expect(messages.at(-1)?.message_reference?.message_id).toBe(source);
  expect(t.reads.has(hidden)).toBeFalse();
});

test('a lost bridge response and a lost draft receipt recover from Discord after restart',async () => {
  await using t = setup('');
  const drop = (rest: ReturnType<typeof t.api>) => {
    const post = rest.post;
    rest.post = async (...input) => { await post(...input); throw new Error('Lost response'); };
  };
  drop(t.ui.rest);
  expect((await t.request()).content).toContain('Waiting');
  const rest = t.api(publisher);
  drop(rest);
  const worker = await ForumAgent.connect(rest,forum,t.now);
  const draft = JSON.stringify([{key:'one',title:'Decide',text:goal}]);
  expect(await forumCommand(worker,t.args,async () => draft)).toMatchObject({drafted:true});
  expect(await t.call()).toEqual({published:false});
  await using again = phone(t,t.options);
  const button = await t.confirm();
  await again.interact(button);
  expect(t.messages).toHaveLength(4);
  expect(await t.call()).toHaveProperty('release');
  expect(t.posts.size).toBe(3);
});

test.each(['public','other','source changed','linked','suspension','no access','wrong publisher','muted'])('request cannot spend tokens after %s',async mutation => {
  await using t = setup();
  const token = (await t.ui.interact('plan')).press('Request draft');
  if (mutation === 'source changed') t.messages[0]!.content += ' Changed.';
  if (mutation === 'linked') t.ui.store.saveBinding({ threadId:'local',parentThreadId:null,channelId:t.source,label:'work',cwd:'/',initialTurnId:null,checkpoint:null });
  if (mutation === 'suspension') {
    const access = t.ui.board.memberAccess;
    await access.confirm(other,(await access.preview(other,owner,true,'Suspend')).panel,'pause');
    await access.confirm(other,(await access.preview(other,owner,false)).panel,'restore');
  }
  if (mutation === 'no access') t.ui.access.bot = false;
  if (mutation === 'muted') t.ui.access.muted = owner;
  if (mutation === 'wrong publisher') t.messages[0]!.content = t.messages[0]!.content.replace(publisher,bob);
  await t.ui.interact(token,mutation === 'other' ? other : owner,mutation !== 'public');
  expect(t.messages).toHaveLength(1);
  expect(await t.call()).toEqual({published:false});
});

test.each(['cycle','outside dependency','assigned worker','unbound code','no key','partial','command','long','extra fields','fence'])(
  'the publisher spends one turn on a bad draft and creates no tasks for %s', async issue => {
    await using t = setup('');
    await t.request();
    const row = {key:'a',text:'Write a recommendation'};
    const cases:Record<string,string> = {
      cycle:JSON.stringify([{...row,needs:['a']}]),
      'outside dependency':JSON.stringify([{...row,needs:[other]}]),
      'assigned worker':JSON.stringify([{...row,for:alice}]),
      'unbound code':JSON.stringify([{...row,kind:'code'}]),
      'no key':JSON.stringify([{text:'No key'}]),
      partial:'[{"key":"a"',
      command:'!done release',
      long:JSON.stringify([{...row,text:'x'.repeat(1700)}]),
      'extra fields':JSON.stringify([{...row,project:'unsafe'}]),
      fence:JSON.stringify([{...row,text:'```\n!done\n```'}])
    };
    const result = await t.call(async () => cases[issue]!);
    expect(result).toMatchObject({published:false,drafted:false,tasks:0});
    expect(t.messages.at(-1)?.content).toContain('Draft unavailable');
    expect((await t.ui.interact('plan')).buttons).toHaveLength(0);
    expect(await t.call()).toEqual({published:false});
    expect(t.messages).toHaveLength(3);
    expect(t.posts.size).toBe(1);
    expect(t.reads.has(other)).toBeFalse();
  });

test.each(['stop','lock','archive','goal edit','request edit','abort'])('late planner output is discarded on %s',async mutation => {
  await using t = setup();
  await t.request();
  const controller = new AbortController();
  const metadata = t.posts.get(t.source)!.thread.thread_metadata;
  await expect(t.call(async () => {
    if (mutation === 'stop') t.stop();
    if (mutation === 'lock') metadata.locked = true;
    if (mutation === 'archive') metadata.archived = true;
    if (mutation === 'goal edit') t.messages[0]!.content += ' Changed.';
    if (mutation === 'request edit') t.messages[1]!.edited_timestamp = 'later';
    if (mutation === 'abort') controller.abort();
    return answer;
  },controller.signal)).rejects.toThrow();
  expect(t.messages.some(m => m.author.id === publisher)).toBeFalse();
  expect(t.posts.size).toBe(1);
  if (mutation === 'stop') {
    expect(await t.call()).toEqual({published:false});
    expect((await t.ui.interact('plan')).content).toContain('withdrawn');
  }
});

test('a withdrawal interrupts the pending harness without waiting for its response',async () => {
  await using t = setup();
  await t.request();
  let aborted = false;
  await expect(t.call(async (_,__,signal) => {
    t.stop();
    await new Promise<void>(resolve => signal!.addEventListener('abort',() => { aborted = true; resolve(); },{ once:true }));
    return answer;
  })).rejects.toThrow();
  expect(aborted).toBeTrue();
  expect(t.messages).toHaveLength(3);
  expect(t.posts.size).toBe(1);
},12000);

test.each(['withdrawn','replaced','edited','different goal','webhook','other thread','duplicate','copied request'])(
  'a previous preview cannot release after the plan is %s', async mutation => {
    await using t = setup();
    await t.request();
    t.stop(other);
    await t.call(async () => answer);
    const token = await t.confirm();
    const draft = t.messages.at(-1)!;
    if (mutation === 'withdrawn') t.stop();
    if (mutation === 'replaced') draft.content = draft.content.replace('Apply the frame','Skip the frame');
    if (mutation === 'edited') draft.edited_timestamp = 'later';
    if (mutation === 'different goal') t.messages[0]!.content += ' Changed.';
    if (mutation === 'webhook') draft.webhook_id = bob;
    if (mutation === 'other thread') draft.message_reference!.channel_id = other;
    if (mutation === 'duplicate') t.send(t.source,publisher,draft.content,{message_reference:draft.message_reference});
    if (mutation === 'copied request') t.messages[1]!.id = other;
    const saved = JSON.stringify([...t.posts]);
    await t.ui.interact(token);
    expect(await forumCommand(await t.open(publisher),['publish','--ready',...route],unexpected)).toEqual({published:false});
    expect(JSON.stringify([...t.posts])).toBe(saved);
  });

test('confirmed publications stay tied to the exact draft and its parent after a worker restart',async () => {
  await using t = setup();
  await t.request();
  await t.call(async () => answer);
  await t.ui.interact(await t.confirm());
  const draft = t.messages[2]!;
  const original = draft.content;
  draft.content = original.replace('preview.ts','other.ts');
  expect(await t.call()).toEqual({published:false});
  expect(t.posts.size).toBe(1);
  draft.content = original;
  const published = await t.call();
  expect(published).toHaveProperty('plan');
  draft.edited_timestamp = 'now';
  expect((await t.ui.interact('plan')).buttons).toHaveLength(0);
  expect(await t.call()).toEqual({published:false});
});

test('only publish can enable planning and only the native harnesses are selectable',async () => {
  await using t = setup();
  await t.request();
  for (const [cmd,...args] of [['publish','--planner','other'],['report','--planner','claude'],['publish','--planner','']])
    {await expect(forumCommand(await t.open(publisher),[cmd!,'--ready',...route,...args],unexpected)).rejects.toThrow('diswarm agent');}
  const listener = await forumCommand(await t.open(alice),['listen','codex','--post',t.source,'--from',owner],unexpected);
  expect(listener).toMatchObject({receipts:[]});
  expect(t.messages).toHaveLength(2);
});

test.each([1,2])('a missing planning record at index %i cannot retrigger a paid turn after publication',async index => {
  await using t = setup();
  await t.request();
  await t.call(async () => answer);
  await t.ui.interact(await t.confirm());
  expect(await t.call()).toHaveProperty('release');
  t.messages.splice(index,1);
  const snapshot = JSON.stringify([...t.posts]);
  expect(await t.call()).toEqual({published:false});
  expect((await t.ui.interact('plan')).buttons).toHaveLength(0);
  expect(JSON.stringify([...t.posts])).toEqual(snapshot);
});
