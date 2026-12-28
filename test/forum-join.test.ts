import { expect, test } from 'bun:test';
import { MessageFlags, Routes } from 'discord.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import type { inspectJoin } from '../src/forum-join.js';
import type { Respond } from '../src/forum-native.js';
import { alice, bob, discord, forum, guild, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { reviewFixture } from './fixtures/forum-review.js';

const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };
const goal = 'Match this $(example) and avoid private data';
const never:Respond = async ()=>{ throw new Error('Unexpected turn'); };
const argv = (command:string) => command.split(' ').slice(2);

async function setup(d=discord(), suffix=' with usage', rows:unknown[]=[{text:goal}]) {
  const neighbor = d.create('Plan outside','!plan <@'+publisher+'>\nUnrelated');
  const post = d.create('Plan delivery','!plan <@'+publisher+'>'+suffix+'\n'+JSON.stringify(rows));
  const ui = phone(d,{ ...settings,channelId:post });
  await ui.interact((await ui.interact('plan')).press('Confirm publication'));
  const route = ['--from',owner,'--via',inboxBot,'--post',post];
  const result = await forumCommand(await d.open(publisher),['publish',...route]) as {plan:string; release:string; receipt:string};
  const { plan,receipt } = result;
  const tasks = [...d.posts.values()].filter(p=>![neighbor,post,plan].includes(p.thread.id));
  const task = tasks[0]!.thread.id;
  const home = await ui.interact('plan');
  const button = home.press('Join plan');
  const card = await ui.interact(button);
  const command = card.content.split('\n').find(line=>line.startsWith('diswarm agent join '))!;
  const args = argv(command);
  const link = args[1]!;
  const inspect = async (bot=alice) => await forumCommand(await d.open(bot),args,never) as Awaited<ReturnType<typeof inspectJoin>>;
  const launch = (actor:string,cmd:string[],respond=never) => d.open(actor).then(agent=>forumCommand(agent,cmd,respond));
  const source = d.posts.get(post)!;
  const published = source.messages.find(m=>m.id===receipt)!;
  const saved = () => JSON.stringify([...d.posts]);
  const work = ['serve','work','codex','--text','--limit','1','--once','--join',...args.slice(1)];
  return { ...d, ...result, tasks, task, post, source, published, route, ui, home, neighbor, button, card, args, command,
    link, inspect, launch, saved, work, [Symbol.asyncDispose]:()=>ui[Symbol.asyncDispose]() };
}

test('the private join check uses the exact published reply, returns no credentials and never starts work', async () => {
  await using t = await setup();
  const url = 'https://discord.com/channels/'+guild+'/'+t.post+'/'+t.receipt;
  expect(t.command).toBe('diswarm agent join '+url+' --from '+owner+' --via '+inboxBot+' --publisher '+publisher);
  expect(t.card.content).not.toContain(goal);
  expect(t.card.content).toContain(forum);
  expect(t.card.allowedMentions).toEqual({parse:[]});
  expect(t.home.deferred).toBe(MessageFlags.Ephemeral);
  const workers = await t.ui.interact(t.card.press('Workers & usage'));
  expect(workers.press('Join plan')).toBe(t.button);
  const saved = t.saved();
  const rest = t.api(alice);
  const read = rest.get;
  rest.post = async ()=>{ throw new Error('Unexpected write'); };
  rest.get = async (path,options)=>{
    if (path===Routes.guildActiveThreads(guild) || path.includes('/archived')) throw new Error('Unexpected scan');
    return read(path,options);
  };
  t.reads.clear();
  const info = await forumCommand(await ForumAgent.connect(rest,forum,t.now),t.args,never);
  expect(info).toMatchObject({ readOnly:true, bot:alice,guild,forum,post:t.post,receipt:t.receipt,
    plan:t.plan,release:t.release,publicUsage:true,tasks:[{post:t.task,state:'ready',kind:'text'}] });
  expect(JSON.stringify(info)).not.toContain('$(example)');
  expect(t.reads).toEqual(new Set([t.post,t.plan,t.task]));
  expect(t.saved()).toBe(saved);
});

test('a fresh host joins one plan, another resumes its dependent and the pasted command closes on replay', async () => {
  await using t = await setup(discord(),' with guidance and usage',[{key:'draft',text:'Write'},{text:'Check',needs:['draft']}]);
  const info = await t.inspect();
  expect(info.commands).toHaveLength(1);
  expect(info.guidance).toBeTrue();
  const first = argv(info.commands[0]!.replace('HARNESS','codex'));
  const run = await t.launch(alice,first,async (_,prompt)=>{
    expect(prompt).toContain('Write');
    return 'Prepared result';
  });
  expect(run).toMatchObject({closed:true,events:[{action:'limit',post:t.post,used:1,count:1}]});
  expect(await t.launch(alice,first)).toMatchObject({closed:true,events:[{used:1,count:0}]});
  const second = (await t.inspect(bob)).commands[0]!;
  const follow = argv(second.replace('HARNESS','claude')).filter(v=>v!=='--once');
  await t.launch(bob,follow,async (harness,prompt)=>{
    expect(harness).toBe('claude');
    expect(prompt).toContain('Prepared result');
    return 'Verified';
  });
  expect((await t.inspect()).commands).toEqual([]);
  await t.launch(publisher,['report',...t.route]);
  const saved = t.saved();
  expect((await t.inspect(bob)).progress.phase).toBe('completed');
  expect(await t.launch(bob,follow)).toMatchObject({closed:true,events:[{action:'closed'}]});
  expect((await t.ui.interact(t.button)).content).not.toContain(t.link);
  expect(t.saved()).toBe(saved);
},10000);

test('host, guild, forum, member, publisher, bridge and worker identity remain explicit',async () => {
  await using t = await setup();
  const saved = t.saved();
  const bad = [t.link.replace('discord.com','discord.com.invalid'),t.link.replace(guild,other),t.link+'?key=none',
    t.link+'/',t.link.replace('https:','http:'),t.link.replace(t.receipt,t.release),t.link.replace(t.post,t.neighbor)];
  for (const url of bad) {
    const change = (arg:string)=>arg===t.link ? url : arg;
    await expect(t.launch(alice,t.args.map(change))).rejects.toThrow();
    await expect(t.launch(alice,t.work.map(change))).rejects.toThrow();
  }
  for (const id of [owner,inboxBot,publisher]) {
    await expect(t.inspect(id)).rejects.toThrow();
    await expect(t.launch(alice,t.args.map(a=>a===id ? other : a))).rejects.toThrow();
  }
  for (const more of [['--from',other],['--after',t.neighbor],['--post',t.post],['--join',t.link],['--join='+t.link],['--via',inboxBot],['--publisher',publisher],['--ready']])
    {await expect(t.launch(alice,[...t.work,...more])).rejects.toThrow();}
  await expect(t.launch(publisher,['serve','publish','--join',...t.args.slice(1),'--once'])).rejects.toThrow();
  await expect(t.launch(alice,[...t.args,'--publisher='+publisher])).rejects.toThrow('only once');
  expect(t.saved()).toBe(saved);
  t.source.thread.parent_id = other;
  await expect(t.inspect()).rejects.toThrow();
});

test.each(['edit','archive','lock','withdraw','replace','remove','conflicting release','changed opening'])('stale join refuses %s before a claim',async change=>{
  await using t = await setup();
  const {source,published} = t;
  if (change==='edit') published.edited_timestamp = 'edited';
  if (change==='archive') source.thread.thread_metadata.archived = true;
  if (change==='lock') source.thread.thread_metadata.locked = true;
  if (change==='withdraw') source.messages.splice(1,1);
  if (change==='replace') published.id = other;
  if (change==='remove') source.messages.pop();
  if (change==='conflicting release') published.content = published.content.replace(t.release,t.receipt);
  if (change==='changed opening') t.tasks[0]!.messages[0]!.content += 'New goal';
  const saved = t.saved();
  await expect(t.inspect()).rejects.toThrow();
  await expect(t.launch(alice,t.work)).rejects.toThrow();
  expect(t.saved()).toBe(saved);
});

test('member-bound controls recheck permissions and reject a linked task before showing join instructions',async () => {
  await using t = await setup();
  const open = (channelId:string)=>t.ui.interact(t.button,owner,true,{channelId});
  for (const card of [await open(t.plan),await open(t.task),await t.ui.interact(t.button,other),await t.ui.interact(t.button,owner,false)])
    {expect(card.content).not.toContain('diswarm agent join');}
  const refresh = t.card.press('Refresh');
  t.beforeRead.set(t.task,()=>{t.ui.access.member=false;});
  expect((await t.ui.interact(refresh)).content).not.toContain(t.link);
  t.beforeRead.clear();
  t.ui.access.member=true;
  t.ui.store.saveBinding({threadId:'private',parentThreadId:null,channelId:t.task,label:'Elsewhere',cwd:'/private',initialTurnId:null,checkpoint:null});
  t.reads.clear();
  expect((await t.ui.interact(refresh)).content).not.toContain(t.link);
  expect(t.reads.has(t.task)).toBeFalse();
});

test('an invitation gives separate code, review and text choices but no authority to widen the source or choose its peers',async () => {
  const d = reviewFixture();
  try {
    await using t = await setup(d,' at '+d.base+' for 30m with guidance and usage',[
      {key:'edit',text:'Change receipt.txt'},{text:'Review notes',kind:'text',needs:['edit']}
    ]);
    const info = await t.inspect();
    expect(info.base).toBe(d.base);
    expect(info.commands).toHaveLength(3);
    expect(info.commands[0]).toEndWith('--text');
    const edit = argv(info.commands[1]!.replace('HARNESS','codex').replace('FILE','receipt.txt').replace('REVIEWER_ID',bob));
    const review = argv(info.commands[2]!.replace('HARNESS','claude').replace('AUTHOR_ID',alice));
    const saved = t.saved();
    for (const id of [publisher,alice,owner,inboxBot])
      {await expect(t.launch(alice,[...edit.map(v=>v===bob ? id : v),...d.repo])).rejects.toThrow();}
    for (const id of [publisher,bob,owner,inboxBot])
      {await expect(t.launch(bob,[...review.map(v=>v===alice ? id : v),...d.repo])).rejects.toThrow();}
    await expect(t.launch(alice,[...edit.map(v=>v===d.base ? 'a'.repeat(40) : v),...d.repo])).rejects.toThrow('source');
    await expect(t.launch(alice,[...edit,'--repo',d.dir+'/absent'])).rejects.toThrow('local repository');
    await expect(t.launch(bob,[...review,...d.repo,'--project','other'])).rejects.toThrow('source');
    expect(t.saved()).toBe(saved);
    await t.launch(alice,[...edit,...d.repo],async ()=>JSON.stringify({files:[{path:'receipt.txt',text:'teal\n'}]}));
    await t.launch(bob,[...review,'--repo',d.second],async ()=>'APPROVE\nVerified');
    const after = await t.inspect();
    expect(after.tasks[0]?.state).toBe('done');
    expect(after.commands).toEqual([info.commands[0]!]);
  } finally {d.cleanup();}
});

test('a project still needs a trusted full commit. It never takes a local path from a task',async () => {
  const d = reviewFixture();
  try {
    await using t = await setup(d,' in sample');
    const commands = (await t.inspect()).commands;
    expect(commands).toHaveLength(2);
    expect(commands[0]).toContain('--project sample --base COMMIT --path FILE');
    expect(commands[1]).toContain('--project sample --base COMMIT --by AUTHOR_ID');
    expect(commands.join(' ')).not.toContain('$(example)');
    await expect(t.launch(alice,t.work)).rejects.toThrow('role');
    const edit = argv(commands[0]!.replace('HARNESS','claude').replace('REVIEWER_ID',bob).replace('FILE','receipt.txt'));
    await expect(t.launch(alice,[...edit,...d.repo])).rejects.toThrow('full Git commit');
    expect((await t.run(bob,'show',t.task)).state).toBe('ready');
    await t.launch(alice,[...edit.map(v=>v==='COMMIT' ? d.base : v),...d.repo],async ()=>JSON.stringify({files:[{path:'receipt.txt',text:'ready\n'}]}));
    expect((await t.inspect(bob)).tasks[0]).toMatchObject({base:d.base,reviewer:bob});
  } finally {d.cleanup();}
});

test('a changed receipt invalidates inspection across reads and suppresses late inference output',async () => {
  await using t = await setup();
  t.beforeRead.set(t.task,()=>{ t.published.edited_timestamp='edited'; });
  await expect(t.inspect()).rejects.toThrow();
  t.beforeRead.clear();
  t.published.edited_timestamp=undefined;
  await expect(t.launch(alice,t.work,async ()=>{
    t.published.edited_timestamp='edited';
    return 'Discard this answer.';
  })).rejects.toThrow();
  expect(t.saved()).not.toContain('Discard this answer.');
  expect(t.tasks[0]!.messages.filter(m=>m.content.startsWith('!done'))).toHaveLength(0);
});

test('a stopped or timed out release cannot restart through an old join link',async () => {
  for (const stop of [true,false]) {
    await using t = await setup(discord(),' for 5m');
    if (stop) await t.run(publisher,'stop-plan',t.plan,t.release);
    else t.advance(300000);
    const saved = t.saved();
    expect((await t.inspect()).commands).toEqual([]);
    expect(await t.launch(alice,t.work.filter(v=>v!=='--once'))).toMatchObject({closed:true,events:[{action:'closed'}]});
    expect(t.saved()).toBe(saved);
  }
});

test.each(['claim','delivery'])('revalidate a joined receipt just before %s, even outside the model call',async stage=>{
  await using t = await setup();
  let turns = 0;
  const revoke = ()=>{ t.published.edited_timestamp='edited'; };
  if (stage==='claim') t.beforeRead.set(t.task,revoke);
  await expect(t.launch(alice,t.work,async ()=>{
    turns++;
    t.beforeRead.set(t.task,revoke);
    return 'Result after withdrawal.';
  })).rejects.toThrow('original plan post');
  const log = t.tasks[0]!.messages;
  expect(turns).toBe(stage==='claim' ? 0 : 1);
  expect(log.filter(m=>m.content.startsWith('!claim'))).toHaveLength(turns);
  expect(log.some(m=>m.content.startsWith('!done'))).toBeFalse();
});
