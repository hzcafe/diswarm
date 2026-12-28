import { expect, test } from 'bun:test';
import { withDeadline } from '../src/deadline.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';
import { serviceScan } from '../src/forum-service.js';
import { alice, bob, carol, discord, forum, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { reply } from './fixtures/forum-discussion.js';

const tag = '700000000000000001';
const worker = ['serve','work','codex','--text','--from',owner,'--once','--limit','2'];
const direct = [...worker,'--direct','--tag',tag];
const pool = [...direct,'--pool'];
const assigned = '!task <@'+alice+'>';
const empty = {events:[],unavailable:[],suspended:[]};
const answer = async ()=>'Finished.';
const unexpected = async ()=>{throw new Error('Unexpected model turn');};

function board() {
  const d = discord();
  d.tags.push({id:tag,name:'Work'});
  const after = d.create('Earlier','!task');
  const add = (title:string,body='!task',actor=owner)=>{
    const post = d.create(title,body,actor);
    d.posts.get(post)!.thread.applied_tags=[tag];
    return post;
  };
  const run = async (bot:string,respond:Respond=unexpected,args=pool)=>
    forumCommand(await d.open(bot),[...args,'--after',after],respond);
  return {...d,add,after,scan:run};
}

const worked = (post:string)=>({post,action:'work',used:1,count:1});

test('a trusted tag and explicit pool opt-in pick the oldest assignment before older open posts',async()=>{
  const d = board();
  const open = d.add('First');
  const adopted = d.add('Second','What color?');
  const foreign = d.add('Other','!task',other);
  const unmarked = d.create('Untagged','!task');
  const another = d.add('Theirs','!task <@'+bob+'>');
  const code = d.add('Different project','!task in sample');
  d.send(adopted,owner,'!task',reply(adopted));
  expect(await d.scan(alice,unexpected,direct)).toEqual(empty);
  const mine = d.add('Third',assigned);
  const routed = d.add('Fourth');
  d.send(routed,owner,'!assign <@'+alice+'>');
  const events = [mine,routed,open,adopted].map(worked);
  expect(await d.scan(alice,answer)).toEqual({...empty,events});
  expect(d.reads.has(foreign)).toBeFalse();
  expect(d.reads.has(unmarked)).toBeFalse();
  for (const id of [another,code,foreign,unmarked]) expect(d.posts.get(id)!.messages).toHaveLength(1);
  expect(await d.scan(alice)).toEqual(empty);
  expect(await d.scan(bob,answer)).toEqual({...empty,events:[worked(another)]});
});

test('pool is only a tagged direct work option and never sets a default for reviewers, listeners or plans',async()=>{
  const d = board();
  const post = d.add('Task');
  const scoped = ['--direct','--from',owner,'--pool','--tag',tag,'--post',post,'--once','--limit','1'];
  for (const args of [
    [...worker,'--pool','--direct','--post',post],
    [...worker,'--pool','--tag',tag,'--publisher',publisher,'--via',carol,'--post',post],
    ['serve','review','codex','--by',bob,'--base','1'.repeat(40),...scoped],
    ['serve','listen','claude',...scoped],
    [...pool,'--pool','--post',post],
    ['claim','--ready','--pool','--post',post]
  ]) await expect(forumCommand(await d.open(alice),args,unexpected)).rejects.toThrow();
  expect(d.reads.size).toBe(0);
});

test('recheck an open task after the assigned work, including the tag, assignment, adoption and holds',async()=>{
  const d = board();
  const different = d.add('Reassigned');
  const unmarked = d.add('Withdrawn');
  const adopted = d.add('Replaced','Discuss');
  const old = d.send(adopted,owner,'!task',reply(adopted));
  const hold = d.add('Paused');
  const mine = d.add('First',assigned);
  const respond = async ()=>{
    d.send(different,owner,'!assign <@'+bob+'>');
    d.reads.clear();
    d.posts.get(unmarked)!.thread.applied_tags=[];
    old.edited_timestamp = new Date().toISOString();
    d.send(adopted,owner,'!task\nNew brief',reply(adopted));
    d.send(hold,owner,'!hold Waiting.');
    return 'Done.';
  };
  expect(await d.scan(alice,respond)).toEqual({...empty,events:[worked(mine)]});
  expect(d.reads.has(unmarked)).toBeFalse();
  expect(await d.scan(alice,answer)).toEqual({...empty,events:[worked(adopted)]});
  expect(await d.scan(bob,answer)).toEqual({...empty,events:[worked(different)]});
  expect(d.posts.get(unmarked)!.messages).toHaveLength(1);
  expect((await d.run(alice,'show',hold)).state).toBe('blocked');
});

test('two simultaneous pool workers agree on one claim, one model turn and one delivered result',async()=>{
  const d = board();
  const post = d.add('Choose a color');
  const both = Promise.withResolvers<void>();
  let calls = 0;
  const turns:string[] = [];
  async function contend(actor:string) {
    const api = d.api(actor);
    const send = api.post;
    api.post = async (path,options)=>{
      if (++calls===2) both.resolve();
      await withDeadline(both.promise,3000,'Missing contender');
      return send(path,options);
    };
    const agent = await ForumAgent.connect(api,forum,d.now);
    return forumCommand(agent,[...pool,'--post',post],async ()=>{
      turns.push(actor);
      return 'Aqua.';
    });
  }
  const outputs = await Promise.all([alice,bob].map(contend));
  expect(outputs).toContainEqual(empty);
  expect(outputs).toContainEqual({...empty,events:[worked(post)]});
  expect(turns).toHaveLength(1);
  const view = await (await d.open(carol)).snapshot()(post);
  expect(view.task).toMatchObject({state:'done',holder:turns[0],result:'Aqua.'});
  const attempts = view.messages.filter(m=>m.content.startsWith('!claim '));
  expect(attempts).toHaveLength(2);
  expect(attempts.filter(m=>view.accepted.has(m.id))).toHaveLength(1);
  expect(view.messages.filter(m=>m.content.startsWith('!done '))).toHaveLength(1);
  for (const bot of [alice,bob]) expect(await d.scan(bot)).toEqual(empty);
});

test('a different pooled worker wakes on lease expiry and the old worker loses its result',async()=>{
  const d = board();
  const post = d.add('Work');
  const scan = serviceScan({agent:await d.open(bob),id:'work',arg:'codex',respond:answer,
    values:{pool:true,direct:true,text:true,limit:'2',from:[owner],tag:[tag],post}});
  const output = await d.scan(alice,async ()=>{
    expect(await scan()).toEqual(empty);
    d.advance(29_000);
    expect(await scan()).toEqual(empty);
    d.advance(1_001);
    expect(await scan()).toEqual({...empty,events:[worked(post)]});
    return 'Discard me.';
  },[...pool,'--lease-seconds','30']);
  expect(output).toEqual({...empty,unavailable:[post]});
  expect((await d.run(carol,'show',post))).toMatchObject({state:'done',holder:bob,result:'Finished.'});
  expect(d.posts.get(post)!.messages.some(m=>m.content.includes('Discard me.'))).toBeFalse();
});

test('repeated failures on the second read suspend only the affected task',async()=>{
  const d = board();
  const post = d.add('Unreadable');
  const scan = serviceScan({agent:await d.open(alice),id:'work',arg:'codex',respond:answer,
    values:{pool:true,direct:true,text:true,limit:'2',from:[owner],tag:[tag],after:d.after}});
  let reads = 0;
  d.beforeRead.set(post,()=>{if (++reads%2===0) throw new Error('Invalid task history');});
  const failed = {...empty,unavailable:[post]};
  expect(await scan()).toEqual(failed);
  expect(await scan()).toEqual(failed);
  expect(await scan()).toEqual({...failed,suspended:[post]});
  const next = d.add('Next');
  expect(await scan()).toEqual({...empty,events:[worked(next)],suspended:[post]});
  expect(reads).toBe(6);
});

test('another pool worker completes a blocked task with the member’s single attributed Inbox answer',async()=>{
  const d = board();
  const post = d.add('Preview','!task via <@'+inboxBot+'>\nWhich frame?');
  const question = {question:'Pick a preview',options:['First frame','Last frame']};
  expect(await d.scan(alice,async ()=>'!block '+JSON.stringify(question))).toEqual({...empty,events:[worked(post)]});
  expect(await d.scan(bob)).toEqual(empty);
  await using ui = phone(d,{bot:inboxBot,allowAnswers:true});
  const detail = await ui.interact((await ui.interact()).press('Answer 1'));
  const preview = await ui.interact(...detail.select('First frame'));
  const confirm = preview.press('Post answer');
  for (let i=0;i<2;i++) expect((await ui.interact(confirm)).content).toContain('Answer posted');
  const answers = d.posts.get(post)!.messages.filter(m=>m.content.startsWith('!clarify'));
  expect(answers).toHaveLength(1);
  expect(answers[0]?.author.id).toBe(inboxBot);
  expect(answers[0]?.content).toContain('<@'+owner+'> via Inbox');
  expect(await d.scan(bob,async (_,prompt)=>{
    expect(prompt).toContain('First frame');
    expect(prompt).toContain(owner);
    return 'First frame selected.';
  })).toEqual({...empty,events:[worked(post)]});
  expect((await d.run(carol,'show',post))).toMatchObject({state:'done',holder:bob,result:'First frame selected.'});
  expect(await d.scan(alice)).toEqual(empty);
});
