import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { prepareDiscordPayload } from '../src/components.js';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';
import { serviceScan } from '../src/forum-service.js';
import { sessionCard } from '../src/render.js';
import { alice, bob, carol, discord, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { briefFixture } from './fixtures/forum-brief.js';
import { reply } from './fixtures/forum-discussion.js';
import { phone } from './fixtures/forum-phone.js';

const tag = '700000000000000001';
const chat = '700000000000000002';
const assigned = '!task <@'+alice+'>';
const scope = ['--direct','--from',owner,'--once','--limit','2'];
const tagScope = [...scope,'--tag',tag];
const writer = ['serve','work','codex','--text'];
const empty = {events:[],unavailable:[],suspended:[]};
const denied = async ()=>{throw new Error('Unexpected model turn');};
const change = JSON.stringify({files:[{path:'receipt.txt',text:'aqua\n'}]});
const approval = 'APPROVE\nMatches the requested color.';
type Board = ReturnType<typeof discord>;
async function run(d:Board, actor:string, args:string[], respond:Respond=denied) {
  return forumCommand(await d.open(actor),args,respond);
}

function tagged(d:Board, post:string, ...ids:string[]) {
  d.posts.get(post)!.thread.applied_tags = ids;
}

function adopted() {
  const d = briefFixture('sample');
  const {post,messages} = d;
  d.tags.push({id:tag,name:'Work'});
  tagged(d,post,tag);
  const root = messages[0]!;
  root.content = 'Use the attached color.';
  root.attachments = [d.attachment('brief.md',Buffer.from('Use aqua.'))];
  d.send(post,owner,'Ignore earlier chat',{attachments:[d.attachment('old.bin', Buffer.from('unrelated'))]});
  d.send(post,alice,'Discarded answer',reply(post));
  const task = d.send(post,owner,assigned+' in sample via <@'+inboxBot+'> with review changes\nOne line only.',reply(post));
  const route = [...tagScope,'--post',post,'--project','sample','--base',d.base];
  const work = ['serve','work','codex',...route,...d.repo,'--path','receipt.txt','--reviewer',bob];
  const review = ['serve','review','claude',...route,'--repo',d.second,'--by',alice];
  return {...d,task,workArgs:work,reviewArgs:review};
}

test('a tagged chat becomes a named job in place only after its owner replies to the starter',async()=>{
  const d = discord();
  d.tags.push({id:tag,name:'Queued'});
  const after = d.create('Cutoff',assigned);
  const post = d.create('Select','Which frame?');
  const ordinary = d.create('Normal',assigned);
  const neighbor = d.create('Other member',assigned,other);
  const plain = d.create('Tagged task',assigned+'\nColor?');
  for (const id of [post,neighbor,plain]) tagged(d,id,tag);
  const scan = serviceScan({agent:await d.open(alice),id:'work',arg:'codex',
    values:{direct:true,from:[owner],text:true,limit:'2',after,tag:[tag]},
    respond:async (_,prompt)=>prompt.includes('Which frame?') ? 'First frame.' : 'Aqua.'});
  expect(await scan()).toMatchObject({events:[{post:plain,action:'work'}]});
  expect(d.reads.has(ordinary)).toBeFalse();
  expect(d.reads.has(neighbor)).toBeFalse();
  expect(d.posts.get(post)?.messages).toHaveLength(1);
  d.send(post,owner,'A little more context.');
  expect(await scan()).toEqual(empty);
  d.reads.clear();
  expect(await scan()).toEqual(empty);
  expect(d.reads.size).toBe(0);
  d.send(post,owner,assigned,reply(post));
  expect(await run(d,alice,[...writer,...scope,'--post',post])).toEqual(empty);
  expect(await scan()).toMatchObject({events:[{post,action:'work',used:1}]});
  expect((await d.run(alice,'show',post)).result).toBe('First frame.');
  expect(await run(d,alice,[...writer,...tagScope,'--after',after])).toEqual(empty);
});

test('a trusted tag cannot turn a plan, linked session, edited post or fresh unanchored brief into an adopted task',async()=>{
  const d = discord();
  d.tags.push({id:tag,name:'Queue'},{id:chat,name:'Diswarm chat'});
  const after = d.create('Old','Older');
  const reserved = d.create('Personal','Session');
  tagged(d,reserved,tag);
  d.beforeRead.set(reserved,()=>{throw new Error('Read personal history');});
  const linked = d.create('Linked','Phone');
  const card = sessionCard({label:'Session',cwd:'/private',threadId:'t',channelId:linked,parentThreadId:null,initialTurnId:null,checkpoint:null});
  d.send(linked,publisher,'',{components:JSON.parse(JSON.stringify(prepareDiscordPayload(card).payload.components))});
  const plan = d.create('Plan','!plan <@'+publisher+'>');
  const edited = d.create('Changed','Initial');
  d.posts.get(edited)!.messages[0]!.edited_timestamp=new Date().toISOString();
  const forward = d.create('Forward','Initial');
  d.posts.get(forward)!.messages[0]!.message_reference={message_id:after,type:1};
  const plain = d.create('Fresh','Leave this out');
  const nested = d.create('Wrong parent','Original');
  const note = d.send(nested,owner,'Not the starter');
  const imposter = d.create('Other member','Unclaimed');
  for (const id of [linked,plan,edited,forward,plain,nested,imposter]) tagged(d,id,tag,chat);
  for (const id of [reserved,linked,plan,edited,forward]) d.send(id,owner,assigned,reply(id));
  d.send(plain,owner,assigned+'\nA fresh task');
  d.send(nested,owner,assigned,reply(note.id));
  d.send(imposter,other,assigned,reply(imposter));
  expect(await run(d,alice,[...writer,...tagScope,'--after',after])).toEqual(empty);
  for (const row of d.posts.values()) expect(row.messages.some(m=>m.author.id===alice)).toBeFalse();
});

function checkBrief(prompt:string) {
  expect(prompt).toContain('Use the attached color.');
  expect(prompt).toContain('One line only.');
  expect(prompt).not.toMatch(/old.bin|Ignore earlier chat|Discarded answer|fixture-secret/);
}

test('the adopted brief reaches the replacement reviewer, dependent checkout and replies without earlier chat',async()=>{
  using d = adopted();
  const {post,workArgs,reviewArgs,messages} = d;
  expect(await run(d,alice,workArgs,async (_,prompt)=>{
    checkBrief(prompt);
    expect(prompt).toContain('Use aqua.');
    return change;
  })).toMatchObject({events:[{post,action:'work',used:1}]});
  const patch = messages.at(-1)!;
  await using ui = phone(d,{bot:inboxBot,allowAnswers:true});
  const menu = await ui.interact('tasks');
  const dialog = await ui.interact(menu.press('Change reviewer 1'));
  const preview = await ui.interact(dialog.modal,owner,true,carol);
  expect((await ui.interact(preview.press('Confirm change'))).content).toContain('Reviewer changed');
  expect(await run(d,bob,reviewArgs)).toEqual(empty);
  expect(await run(d,carol,reviewArgs,async (_,prompt)=>{
    checkBrief(prompt);
    expect(prompt).toContain('Use aqua.');
    return approval;
  })).toMatchObject({events:[{post,action:'review',used:1}]});
  const verdict = messages.at(-1)!;
  const child = await d.checkout(alice,await d.code(post));
  expect(await Bun.file(join(child.cwd,'receipt.txt')).text()).toBe('aqua\n');
  for (const [actor,target] of [[alice,patch.id],[carol,verdict.id]] as const) {
    d.send(post,owner,'What changed?',reply(target));
    const listen = ['serve','listen','claude',...tagScope,'--post',post];
    expect(await run(d,actor,listen,async (_,prompt)=>{
      checkBrief(prompt);
      expect(prompt).toContain('+aqua');
      return 'The color.';
    })).toMatchObject({events:[{action:'listen',used:1}]});
    expect(await run(d,actor,listen)).toEqual(empty);
  }
});

test('a standalone result reply quotes the fresh opening without the discarded original chat',async()=>{
  const d = discord();
  const post = d.create('Fresh','Unrelated original');
  d.send(post,owner,'Earlier comment');
  d.send(post,owner,assigned+'\nUse a still frame.');
  await d.run(alice,'claim',post);
  const done = await d.run(alice,'done',post,'Still.');
  d.send(post,owner,'Why?',reply(done.revision));
  await run(d,alice,['listen','claude','--from',owner,'--result',post],async (_,prompt)=>{
    expect(prompt).toContain('Use a still frame.');
    expect(prompt).not.toMatch(/Unrelated original|Earlier comment/);
    return 'A still frame was requested.';
  });
  expect(d.posts.get(post)!.messages.at(-1)?.content).toBe('A still frame was requested.');
});

test('unknown, repeated and unscoped tag arguments cannot broaden pickup',async()=>{
  const d = discord();
  const post = d.create('Tagged',assigned);
  tagged(d,post,tag);
  const args = [...writer,...scope,'--post',post];
  expect(await run(d,alice,[...args,'--tag',chat])).toEqual(empty);
  for (const flags of [['--tag','bad'],['--tag',tag,'--tag',tag]]) await expect(run(d,alice,[...args,...flags])).rejects.toThrow();
  const plan = [...writer,'--from',owner,'--via',inboxBot,'--publisher',publisher,'--post',post,'--limit','1','--once'];
  await expect(run(d,alice,[...plan,'--tag',tag])).rejects.toThrow();
  expect(d.reads.size).toBe(0);
});

test('removing the tag discards late work, review and follow-up without duplicating the claim on restart',async()=>{
  using d = adopted();
  const {post,workArgs,reviewArgs,messages} = d;
  const withdraw = (answer:string)=>async ()=>{
    tagged(d,post);
    return answer;
  };
  expect(await run(d,alice,workArgs,withdraw(change))).toMatchObject({events:[],unavailable:[post]});
  const lease = messages.at(-1)!;
  expect(lease.content).toStartWith('!claim ');
  expect(await run(d,alice,workArgs)).toEqual(empty);
  tagged(d,post,tag);
  expect(await run(d,alice,workArgs,async()=>change)).toMatchObject({events:[{action:'work',used:1}]});
  expect(messages.filter(m=>m.content.startsWith('!claim '))).toHaveLength(1);
  const candidate = messages.at(-1)!;
  expect(candidate.message_reference?.message_id).toBe(lease.id);
  expect(await run(d,bob,reviewArgs,withdraw(approval))).toMatchObject({events:[],unavailable:[post]});
  expect(messages.at(-1)?.id).toBe(candidate.id);
  expect(await run(d,bob,reviewArgs)).toEqual(empty);
  tagged(d,post,tag);
  expect(await run(d,bob,reviewArgs,async()=>approval)).toMatchObject({events:[{action:'review',used:1}]});
  const verdict = messages.at(-1)!;
  const input = d.send(post,owner,'What did you review?',reply(verdict.id));
  const args = ['serve','listen','claude',...tagScope,'--post',post];
  await run(d,bob,args,withdraw('Do not publish.'));
  expect(messages.at(-1)?.id).toBe(input.id);
  tagged(d,post,tag);
  expect(await run(d,bob,args,async()=>'Aqua.')).toMatchObject({events:[{action:'listen',used:1}]});
  expect(messages.at(-1)?.message_reference?.message_id).toBe(input.id);
});

test('a tagged reviewer counts decisions from adoption and honors a previous question after a restart',async()=>{
  using d = adopted();
  const {post,workArgs,reviewArgs,messages} = d;
  await run(d,alice,workArgs,async()=>change);
  const limited = [...reviewArgs];
  limited[limited.indexOf('--limit')+1]='1';
  expect(await run(d,bob,limited,async()=>'QUESTION\nIs lowercase correct?')).toMatchObject({events:[{action:'limit',used:1}]});
  d.send(post,owner,'!clarify Yes, lowercase.',reply(messages.at(-1)!.id));
  expect(await run(d,bob,limited)).toMatchObject({events:[{action:'limit',count:0,used:1}]});
  expect(await run(d,bob,reviewArgs,async (_,prompt)=>{
    expect(prompt).toContain('Yes, lowercase.');
    return approval;
  })).toMatchObject({events:[{action:'limit',used:2,count:1}]});
  expect(messages.filter(m=>m.content.startsWith('!accept'))).toHaveLength(1);
});

test('a changed starter invalidates a tagged proposal and its existing review',async()=>{
  using d = adopted();
  await run(d,alice,d.workArgs,async()=>change);
  const count = d.messages.length;
  d.messages[0]!.edited_timestamp = new Date().toISOString();
  expect(await run(d,bob,d.reviewArgs)).toEqual(empty);
  expect(await run(d,alice,d.workArgs)).toEqual(empty);
  expect((await d.run(bob,'show',d.post)).state).toBe('discussion');
  expect(d.messages).toHaveLength(count);
});

test('a tag change alone wakes the worker and withdrawal between selection and claim prevents the write',async()=>{
  const d = discord();
  const post = d.create('Backlog','Pick a frame.');
  d.send(post,owner,assigned,reply(post));
  const scan = serviceScan({agent:await d.open(alice),id:'work',arg:'codex',respond:async ()=>'Still',
    values:{direct:true,text:true,limit:'2',from:[owner],post,tag:[tag]}});
  expect(await scan()).toEqual(empty);
  expect(d.reads.size).toBe(0);
  tagged(d,post,tag);
  d.beforeRead.set(post,()=>{
    d.beforeRead.delete(post);
    tagged(d,post);
  });
  expect(await scan()).toEqual(empty);
  expect(d.posts.get(post)?.messages).toHaveLength(2);
  tagged(d,post,tag);
  expect(await scan()).toMatchObject({events:[{action:'work',post}]});
});

test('removing the tag while the model is still running interrupts an adopted task',async()=>{
  const d = discord();
  const post = d.create('Mobile','Pick a frame.');
  d.send(post,owner,assigned,reply(post));
  tagged(d,post,tag);
  let interrupted = false;
  const output = await run(d,alice,[...writer,...tagScope,'--post',post],async (_,__,signal)=>{
    if (!signal) throw new Error('Missing signal');
    tagged(d,post);
    await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));
    interrupted = true;
    return 'Late';
  });
  expect(output).toEqual({...empty,unavailable:[post]});
  expect(interrupted).toBeTrue();
  expect(d.posts.get(post)!.messages.at(-1)?.content).toStartWith('!claim ');
},15000);
