import {expect,setSystemTime,test} from 'bun:test';
import {forumCommand} from '../src/forum-cli.js';
import {postedAt} from '../src/forum-deadline.js';
import {alice,bob,discord,inboxBot,owner,publisher} from './fixtures/forum.js';
import {reply} from './fixtures/forum-discussion.js';
import {phone} from './fixtures/forum-phone.js';
import {reviewFixture} from './fixtures/forum-review.js';

const direct = ['--direct','--from',owner,'--once','--limit','2'];
const assigned = '!task <@'+alice+'>';
const writer = ['serve','work','codex',...direct,'--text','--after',owner];
const empty = {events:[],unavailable:[],suspended:[]};
const settings = {bot:inboxBot,allowAnswers:true,forumQuestionOwners:{[publisher]:owner}};

test('invalid times, surplus options and limits on governed tasks cannot activate work',async()=>{
  const d = discord();
  const plan = d.create('Earlier','!task');
  for (const value of ['0','4','-5','05','5.0','241','15m','']) {
    const post = d.create('Test',assigned+' for '+value+'m with usage\nWork');
    expect((await d.run(alice,'show',post)).state).toBe('discussion');
    const size = d.posts.size;
    await expect(d.run(publisher,'create','Title','Brief','--minutes='+value,'--request','same')).rejects.toThrow();
    expect(d.posts.size).toBe(size);
  }
  for (const args of ['for 30m for 60m','with usage with usage','with usage for 5m','for 30m under <#'+plan+'>','with usage under <#'+plan+'>']) {
    const post = d.create('Bot',assigned+' '+args,publisher);
    expect((await d.run(alice,'show',post)).state).toBe('discussion');
  }
  await expect(d.run(publisher,'create','Title','Brief','--minutes','5','--minutes','6')).rejects.toThrow('only once');
  await expect(d.run(alice,'claim',plan,'--usage')).rejects.toThrow();
  expect(await forumCommand(await d.open(alice),writer,async()=>{throw new Error('Unexpected');})).toEqual(empty);
});

test('only the original activation starts the clock, including adopted chats and keyed retries',async()=>{
  const d = discord();
  const post = d.create('Chat','Old brief',publisher);
  const version = (await d.run(publisher,'show',post)).starterVersion!;
  const adopt = ['--version',version,'--minutes','240','--usage'];
  d.advance(999999);
  const opened = await d.run(publisher,'adopt',post,...adopt);
  expect(opened).toMatchObject({deadline:d.now()+240*60000,usage:true});
  d.advance(1000);
  expect((await d.run(publisher,'adopt',post,...adopt)).deadline).toBe(opened.deadline);
  const request = ['Title','Brief','--request','first','--needs',post,'--operator',owner,'--inbox',owner,'--via',inboxBot];
  const create = (...flags:string[])=>d.run(publisher,'create',...request,...flags);
  const flags = ['--minutes','5','--usage'];
  const task = await create(...flags);
  expect(task.deadline).toBe(postedAt(task.adoption!.message)+300000);
  expect(task.state).toBe('waiting');
  d.advance(300000);
  await expect(create('--minutes','6','--usage')).rejects.toThrow('Conflicting');
  await expect(create('--minutes','5')).rejects.toThrow('Conflicting');
  expect(await create(...flags)).toMatchObject({id:task.id,state:'cancelled',timedOut:true,deadline:task.deadline});
  expect(d.posts.get(task.id)!.messages).toHaveLength(2);
});

test('the phone closes a held task exactly at the deadline and refuses a pending confirmation',async()=>{
  const d = discord();
  const post = d.create('Adopt','Pick a color');
  d.advance(500000);
  d.send(post,owner,assigned+' via <@'+inboxBot+'> for 5m with usage',reply(post));
  d.send(post,owner,'!hold via <@'+inboxBot+'>\nAwaiting feedback');
  d.advance(299999);
  await using ui = phone(d,settings);
  setSystemTime(new Date(d.now()));
  try {
    const active = await ui.interact('tasks');
    expect(active.content).toContain('Deadline <t:');
    expect(active.content).toContain('No measurements');
    const preview = await ui.interact(active.press('Resume 1'));
    d.advance(1);
    setSystemTime(new Date(d.now()));
    expect((await ui.interact(preview.press('Confirm resume'))).content).toContain('unavailable');
    const latest = await ui.interact('tasks');
    expect(latest.content).not.toContain('Adopt');
    expect((await ui.interact(latest.press('History'))).content).toContain('Timed out');
    expect(d.posts.get(post)!.messages).toHaveLength(3);
  } finally {setSystemTime();}
});

test('a late worker cannot renew, finish, reclaim or release dependent work after restart',async()=>{
  const d = discord();
  const post = d.create('Timed',assigned+' for 5m with usage\nDraft');
  const dependent = d.create('Waiting',assigned+' after <#'+post+'>\nFollow');
  const worker = await d.open(alice);
  let calls = 0;
  const first = await forumCommand(worker,writer,async (_,prompt,signal,options)=>{
    calls++;
    options?.observe?.(1200);
    d.advance(300000);
    return 'Late';
  });
  expect(first).toMatchObject({unavailable:[post]});
  expect(calls).toBe(1);
  const messages = d.posts.get(post)!.messages;
  expect(messages).toHaveLength(2);
  const claim = messages.at(-1)!.id;
  d.send(post,alice,'!done Late',{...reply(claim),embeds:[{description:'-# Codex · 1200 tokens · 1/1 turns measured'}]});
  const view = await d.run(bob,'show',post);
  expect(view).toMatchObject({state:'cancelled',result:'Task time limit reached.',timedOut:true,usageTotals:{replies:0}});
  expect(view.messages.at(-1)?.applied).toBeFalse();
  expect(view.lease).toBeUndefined();
  await expect(d.run(alice,'renew',post,'--claim',claim)).rejects.toThrow();
  await expect(d.run(alice,'claim',post)).rejects.toThrow();
  await expect(d.run(alice,'claim',dependent)).rejects.toThrow();
  expect((await d.run(bob,'show',dependent)).waitingFor).toEqual([post]);
  const saved = JSON.stringify([...d.posts]);
  expect(await forumCommand(await d.open(alice),writer,async()=>{calls++;return 'Late';})).toEqual(empty);
  expect(calls).toBe(1);
  expect(JSON.stringify([...d.posts])).toBe(saved);
});

test.each([true,false])('late review preserves only accepted usage and an on-time patch stays readable, late=%s',async late=>{
  const fixture = reviewFixture();
  using d = {...fixture,[Symbol.dispose]:fixture.cleanup};
  const post = d.create('Build',assigned+' in sample via <@'+inboxBot+'> with review changes for 5m with usage\nSet aqua.');
  const scope = [...direct,'--post',post,'--project','sample','--base',d.base];
  const author = ['serve','work','claude',...scope,...d.repo,'--path','receipt.txt','--reviewer',bob];
  const review = ['serve','review','codex',...scope,'--repo',d.second,'--by',alice];
  await forumCommand(await d.open(alice),author,async (_,prompt,signal,options)=>{
    options?.observe?.(1024);
    return JSON.stringify({files:[{path:'receipt.txt',text:'aqua\n'}]});
  });
  const submitted = await d.run(bob,'show',post);
  expect(submitted).toMatchObject({state:'review',reviewChanges:true,usageTotals:{replies:1,tokens:1024}});
  const messages = d.posts.get(post)!.messages;
  const hash = submitted.review!.hash;
  d.send(post,publisher,'!accept '+submitted.revision+' '+hash,{...reply(submitted.revision),embeds:[{description:'-# Codex · 9000 tokens · 1/1 turns measured'}]});
  let calls = 0;
  const verdict = await forumCommand(await d.open(bob),review,async (_,prompt,signal,options)=>{
    calls++;
    options?.observe?.(20);
    d.advance(late ? 300000 : 299999);
    return 'APPROVE\nCorrect color.';
  });
  expect(calls).toBe(1);
  d.advance(1);
  expect(await forumCommand(await d.open(bob),review,async()=>{calls++;return 'Late';})).toEqual(empty);
  expect(calls).toBe(1);
  const final = await d.run(alice,'show',post);
  if (late) {
    expect(verdict).toMatchObject({unavailable:[post]});
    expect(final).toMatchObject({state:'cancelled',timedOut:true,usageTotals:{replies:1,tokens:1024}});
    expect(final.approved).toBeUndefined();
    expect(messages.at(-1)!.author.id).toBe(publisher);
    return;
  }
  expect(final).toMatchObject({state:'done',approved:{hash},usageTotals:{replies:2,tokens:1044}});
  expect((await d.checkout(bob,await d.code(post))).prerequisites[0]?.message).toBe(submitted.revision);
  d.send(post,owner,'What did you check?',reply(final.revision));
  const after = async()=>{calls++;return 'Late';};
  expect(await forumCommand(await d.open(bob),['serve','listen','codex',...direct,'--post',post],after)).toEqual(empty);
  expect(await forumCommand(await d.open(bob),['listen','codex','--from',owner,'--result',post],after)).toMatchObject({receipts:[]});
  expect(calls).toBe(1);
});

test('usage is optional, independent of time, and a missing measurement is visible after restart',async()=>{
  const d = discord();
  const metered = d.create('Report',assigned+' with usage\nSummarize.');
  const ordinary = d.create('Private counts',assigned+' for 5m\nSummarize.');
  for (const post of [metered,ordinary]) {
    await forumCommand(await d.open(alice),[...writer.slice(0,-2),'--post',post],async (_,prompt,signal,options)=>{
      expect(!!options?.observe).toBe(post===metered);
      return 'Ready.';
    });
    expect(d.posts.get(post)!.messages.at(-1)?.embeds).toEqual([]);
  }
  const report = await d.run(bob,'show',metered);
  expect(report.usageTotals).toMatchObject({replies:1,missing:1});
  expect(report.usageTotals?.tokens).toBeUndefined();
  expect(report.deadline).toBeUndefined();
  expect((await d.run(bob,'show',ordinary)).usageTotals).toBeUndefined();
  await using ui = phone(d,settings);
  const history = await ui.interact((await ui.interact('tasks')).press('History'));
  expect(history.content).toContain('Incomplete usage');
  expect(history.content).not.toContain('0 tokens');
});
