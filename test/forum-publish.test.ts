import { expect, test } from 'bun:test';
import { MessageFlags, Routes } from 'discord.js';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readConfig } from '../src/config.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { temporaryDirectory } from '../src/temporary-directory.js';
import { alice, bob, discord, forum, guild, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';

const opts = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };
const args = ['--from',owner,'--via',inboxBot];
const heading = '!plan <@' + publisher + '> in example\n';
const steps = [{ text:'Verify',for:bob,needs:['draw'] },{ text:'Draw',key:'draw',for:alice }];
const body = heading + '```json\n' + JSON.stringify(steps) + '\n```';
const publish = 'Confirm publication';

function setup() {
  const d = discord();
  const source = d.create('Plan artwork',body);
  const messages = d.posts.get(source)!.messages;
  const options = { ...opts, channelId:source };
  const ui = phone(d, options);
  const open = async () => (await ui.interact('plan')).press(publish);
  const ready = async () => forumCommand(await d.open(publisher),['publish','--ready', ...args]);
  const scoped = async () => forumCommand(await d.open(publisher),['publish','--post', source, ...args]);
  return { d, source, ui, options, messages, open, ready, scoped, [Symbol.asyncDispose]:() => ui[Symbol.asyncDispose]() };
}

test('a private preview leads to one attributed request, one publication and the existing progress and question controls',async () => {
  await using f = setup();
  const { ui, d, messages, source } = f;
  const neighbor = d.create('Secret','private conversation',other);
  const preview = await ui.interact('plan');
  expect(preview.deferred).toBe(MessageFlags.Ephemeral);
  expect(preview.content).toContain('example');
  expect(preview.content.indexOf('Draw')).toBeLessThan(preview.content.indexOf('Verify'));
  expect(preview.content).toContain('3 forum posts');
  expect(preview.content).toContain('<@' + bob + '>');
  expect(preview.allowedMentions).toEqual({ parse:[] });
  const token = preview.press(publish);
  expect(token.length).toBeLessThanOrEqual(100);
  expect(await f.ready()).toEqual({ published:false });
  expect(messages).toHaveLength(1);
  const [a,b] = await Promise.all([ui.interact(token),ui.interact(token)]);
  expect(a.content).toContain('Waiting');
  expect(a.content).toBe(b.content);
  expect(messages).toHaveLength(2);
  expect(messages[1]?.message_reference?.message_id).toBe(source);
  expect(messages[1]?.content).toContain('<@' + owner + '>');
  expect(messages[1]?.author.id).toBe(inboxBot);
  const result = await f.ready() as { plan:string; release:string; receipt:string };
  expect(await f.ready()).toEqual({ published:false });
  expect(await f.scoped()).toEqual(result);
  expect(d.posts.size).toBe(5);
  expect(messages).toHaveLength(3);
  expect(messages[2]?.id).toBe(result.receipt);
  expect(messages[2]?.message_reference?.message_id).toBe(messages[1]?.id);
  expect(messages[2]?.content).toEndWith('/' + result.plan + '/' + result.release);
  await using fresh = phone(d,f.options);
  const settled = await fresh.interact(a.press('Refresh'));
  expect(settled.buttons.find(c => c.label === 'Open plan')?.url).toEndWith('/' + result.release);
  expect((await fresh.interact(token)).content).toEqual(settled.content);
  const card = await fresh.interact('plan',owner,true,{channelId:result.plan});
  expect(card.content).toContain('0/2 done');
  expect(card.content).toContain('!stop-plan');
  expect(d.reads.has(neighbor)).toBeFalse();
  const first = [...d.posts.values()].find(p => p.thread.name === 'Draw')!.thread.id;
  const task = await d.run(alice,'show',first);
  expect(task.inboxFor).toBe(owner);
  expect(task.inboxBot).toBe(inboxBot);
  expect(task.project).toBe('example');
  const claim = await (await d.open(alice)).change(first, '!claim 30 in example at ' + 'a'.repeat(40) + ' ' + 'b'.repeat(64));
  await d.run(alice,'block',first,'Which color?','--claim',claim.lease!.id,'--option','Teal','--option','Blue');
  expect((await fresh.interact()).content).toContain('Which color?');
});

test('the member can recover a lost bridge response after restarting without creating two requests',async () => {
  await using f = setup();
  const token = await f.open();
  const post = f.ui.rest.post;
  f.ui.rest.post = async (...input) => {
    await post(...input);
    throw new Error('Lost response');
  };
  expect((await f.ui.interact(token)).content).toContain('Waiting');
  await using fresh = phone(f.d,f.options);
  expect((await fresh.interact(token)).content).toContain('Waiting');
  expect(f.messages).toHaveLength(2);
});

test.each(['other member','public','other source','suspended','muted','changed','edited','archived','locked','linked','managed','access lost','bot lost'])(
  'a private button cannot confirm after %s',async mutation => {
    await using f = setup();
    const token = await f.open();
    const { ui, source, messages, d } = f;
    if (mutation === 'changed') messages[0]!.content = body.replace('Draw','Rewrite');
    if (mutation === 'edited') messages[0]!.edited_timestamp = 'edited';
    if (mutation === 'locked') ui.access.locked = true;
    if (mutation === 'archived') d.posts.get(source)!.thread.thread_metadata.archived = true;
    if (mutation === 'muted') ui.access.muted = owner;
    if (mutation === 'suspended') {
      const access = ui.board.memberAccess;
      await access.confirm(other, (await access.preview(other,owner,true,'Suspend')).panel,'pause');
      await access.confirm(other, (await access.preview(other,owner,false)).panel,'restore');
    }
    if (mutation === 'linked') ui.store.saveBinding({ threadId:'session', parentThreadId:null, channelId:source, label:'local', cwd:'/', initialTurnId:null, checkpoint:null });
    if (mutation === 'managed') ui.board.act('discord:' + owner,'managed',{ action:'create',channel:source,recordAfter:source,text:'Private',needs:[] });
    if (mutation === 'access lost') ui.access.member = false;
    if (mutation === 'bot lost') ui.access.bot = false;
    const channelId = mutation === 'other source' ? d.create('Plan B',body) : source;
    await ui.interact(token,mutation === 'other member' ? other : owner,mutation !== 'public',{channelId});
    expect(messages).toHaveLength(1);
    expect(d.posts.get(channelId)?.messages).toHaveLength(1);
  });

test('publishing is independent of answering, opt-in on both ends and restricted to one author',async () => {
  await using f = setup();
  const token = await f.open();
  for (const option of [{ forumPlanPublishers:[] },{ forumQuestionOwners:{ [publisher]:other } },{ bot:bob }]) {
    await using ui = phone(f.d,{ ...f.options,...option });
    expect((await ui.interact(token)).buttons).toHaveLength(0);
  }
  expect(f.messages).toHaveLength(1);
  await f.ui.interact(token);
  for (const [bot, author, via] of [[bob,owner,inboxBot],[publisher,other,inboxBot],[publisher,owner,alice]] as const) {
    expect(await forumCommand(await f.d.open(bot),['publish','--ready','--from',author,'--via',via])).toEqual({ published:false });
  }
  for (const invalid of [args,['--ready'],['--ready',...args,'--post',f.source],['--ready',...args,'--from',other]]) {
    await expect(f.d.run(publisher,'publish',...invalid)).rejects.toThrow();
  }
  expect(f.d.posts.size).toBe(1);
});

test('bridge configuration requires explicit question routing before enabling publication',async () => {
  await using dir = await temporaryDirectory(join(tmpdir(),'publish-config-'));
  const path = join(dir.path,'config.json');
  const base = { guildId:guild, channelId:alice, sessionForumId:bob, boardForumId:forum, allowedUserIds:[owner], approverUserIds:[owner] };
  for (const setting of [undefined,{}, { [bob]:owner }]) {
    await Bun.write(path, JSON.stringify({ ...base, forumQuestionOwners:setting, forumPlanPublishers:[publisher] }));
    await expect(readConfig(path)).rejects.toThrow('forumPlanPublishers');
  }
  await Bun.write(path, JSON.stringify({ ...base, forumQuestionOwners:opts.forumQuestionOwners, forumPlanPublishers:[publisher] }));
  expect((await readConfig(path)).forumPlanPublishers).toEqual([publisher]);
});

test.each(['forged','webhook','edited','missing','duplicate','forward','changed','locked','wrong post','task'])(
  'the publisher ignores a %s confirmation and continues to the next request',async kind => {
    await using f = setup();
    const { d, ui, source, messages } = f;
    const bad = d.create('Plan bad',heading + '[{"text":"a","needs":["missing"]}]');
    await ui.interact(await f.open());
    const confirmation = messages[1]!;
    if (kind === 'forged') confirmation.author.id = alice;
    if (kind === 'webhook') confirmation.webhook_id = alice;
    if (kind === 'edited') confirmation.edited_timestamp = 'changed';
    if (kind === 'missing') messages.pop();
    if (kind === 'duplicate') d.send(source,inboxBot,confirmation.content,{ message_reference:{ message_id:source } });
    if (kind === 'forward') confirmation.message_reference!.type = 1;
    if (kind === 'changed') messages[0]!.content = body.replace('Verify','Replace');
    if (kind === 'locked') d.posts.get(source)!.thread.thread_metadata.locked = true;
    if (kind === 'wrong post') confirmation.message_reference!.channel_id = bad;
    if (kind === 'task') d.send(source,owner,'!task');
    expect(await f.ready()).toEqual({ published:false });
    if (kind === 'task') expect((await d.run(alice,'show',source)).state).toBe('discussion');
    const next = d.create('Plan two',body);
    const show = (control:string) => ui.interact(control,owner,true,{channelId:next});
    await show((await show('plan')).press(publish));
    expect(await f.ready()).toMatchObject({ source:next });
    expect(d.posts.size).toBe(6);
  });

test('preview rejects malformed or external plans without reading through dependencies or triggering chat',async () => {
  const d = discord();
  const otherPost = d.create('Secret','private',other);
  await using ui = phone(d,opts);
  for (const bad of ['[', '[]', '[{"text":"Repeat","key":"a","needs":["a"]}]', JSON.stringify([{text:'Verify',needs:[otherPost]}])]) {
    const channelId = d.create('Draft',heading + bad);
    expect((await ui.interact('plan',owner,true,{channelId})).buttons).toHaveLength(0);
    const agent = await d.open(alice);
    const idle = await forumCommand(agent,['listen','codex','--post',channelId,'--from',owner], async () => { throw new Error('Unexpected chat'); });
    expect(idle).toMatchObject({ receipts:[] });
  }
  expect(d.reads.has(otherPost)).toBeFalse();
});

test.each([1,4,7,8,9])('a new publisher resumes after losing write %i without a second release', async stop => {
  await using f = setup();
  await f.ui.interact(await f.open());
  const { d, source } = f;
  const rest = d.api(publisher);
  const post = rest.post;
  let count = 0;
  rest.post = async (...input) => {
    if (count >= stop) throw new Error('disconnected');
    const receipt = await post(...input);
    if (++count === stop) throw new Error('lost');
    return receipt;
  };
  const cmd = ['publish','--post',source,...args];
  const first = await forumCommand(await ForumAgent.connect(rest,forum),cmd).catch(() => null);
  expect(count).toBe(stop);
  if (stop < 8) {
    expect(first).toBeNull();
    expect((await d.run(alice,'list')).items.filter(t => t.state === 'ready')).toEqual([]);
  }
  const result = await f.scoped();
  expect(result).toHaveProperty('release');
  if (first) expect(result).toEqual(first);
  expect(await f.scoped()).toEqual(result);
  expect(d.posts.size).toBe(4);
  expect([...d.posts.values()].flatMap(p => p.messages).filter(m => m.content.startsWith('!done '))).toHaveLength(1);
  expect(f.messages).toHaveLength(3);
});

test('deleting approval mid-publication prevents the release and leaves the children waiting', async () => {
  await using f = setup();
  await f.ui.interact(await f.open());
  const rest = f.d.api(publisher);
  const post = rest.post;
  let writes = 0;
  rest.post = async (path,options) => {
    const sent = await post(path,options);
    if (path !== Routes.threads(forum) && ++writes === 4) f.messages.pop();
    return sent;
  };
  await expect(forumCommand(await ForumAgent.connect(rest,forum),['publish','--ready',...args])).rejects.toThrow('confirmation');
  expect(await f.ready()).toEqual({ published:false });
  const list = await f.d.run(alice,'list');
  expect(list.items.filter(i => i.state === 'waiting')).toHaveLength(2);
  expect(list.items.filter(i => i.state === 'ready')).toHaveLength(0);
});

test('directory pickup skips ordinary posts by the same member before reading their starters', async () => {
  await using f = setup();
  const chat = f.d.create('Session','Private discussion',owner);
  f.d.send(chat,owner,'Private follow-up');
  const thread = f.d.posts.get(f.source)!.thread;
  thread.name = 'New feature';
  expect((await f.ui.interact('plan')).content).toContain('title');
  thread.name = 'Plan';
  await f.ui.interact(await f.open());
  f.d.reads.clear();
  expect(await f.ready()).toMatchObject({ source:f.source });
  expect(f.d.reads.has(chat)).toBeFalse();
});
