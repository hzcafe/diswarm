import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { exerciseWriting } from '../scripts/live/forum-text.js';
import { temporaryDirectory } from '../src/temporary-directory.js';
import { git, reviewFixture } from './fixtures/forum-review.js';
import { alice, bob, discord, forum, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';

const forbidden: Respond = async () => { throw new Error('Unexpected inference'); };
const scope = ['--text','--from',owner];
const ready = [...scope,'--ready','--request','text'];
const limited = [...ready,'--limit','1'];
const pin = 'a'.repeat(40);
const spent = { reason:'limit', used:1, receipts:[] };
const options = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };

function fixture() {
  const d = reviewFixture();
  return { ...d,[Symbol.dispose]:d.cleanup };
}

async function write(d:ReturnType<typeof discord>, respond:Respond, args = ready, actor = alice) {
  return forumCommand(await d.open(actor),['work','codex',...args],respond);
}

test('text pickup favors assignments and skips code, unnamed senders, chat, archived work and other bots',async () => {
  const d = discord();
  const own = d.create('Mine','!task',alice);
  const chat = d.create('Chat','hi');
  const pinned = d.create('Pinned','!task <@'+alice+'> at '+pin);
  const project = d.create('Project','!task <@'+alice+'> in sample');
  const untrusted = d.create('Other','!task <@'+alice+'>',other);
  const theirs = d.create('Theirs','!task <@'+bob+'>');
  const archived = d.create('Closed','!task',owner,{ archived:true });
  const open = d.create('Open','!task\nSecond.');
  const assigned = d.create('Selected','!task <@'+alice+'>\nFirst.');
  d.send(assigned,other,'Hidden');
  const titles: string[] = [];
  const args = [...ready,'--limit','2'];
  const result = await write(d,async (h,prompt) => {
    expect(h).toBe('codex');
    expect(prompt).not.toContain('Hidden');
    const input = JSON.parse(prompt.split('\n').at(-1)!);
    expect(input.files).toBeUndefined();
    expect(input.reviewer).toBeUndefined();
    titles.push(input.title);
    return 'Answer '+titles.length;
  },args);
  expect(result).toMatchObject({ used:2, reason:'limit', receipts:[{ post:assigned,state:'done' },{ post:open,state:'done' }] });
  expect(titles).toEqual(['Selected','Open']);
  expect(await write(d,forbidden,args)).toEqual({ used:2, reason:'limit', receipts:[] });
  expect(await write(d,forbidden,['--text','--from',owner,'--ready','--request','other','--limit','1'])).toEqual({ used:0, reason:'idle', receipts:[] });
  for (const id of [own,chat,pinned,project,untrusted,theirs,archived]) expect(d.posts.get(id)!.messages).toHaveLength(1);
  expect(d.reads.has(untrusted)).toBeFalse();
  expect(d.reads.has(own)).toBeFalse();
});

test('the same phone proposal asks for a decision, resumes with attribution and carries the answer into a dependent',async () => {
  using d = fixture();
  const steps = [{text:'Choose',key:'a',for:alice},{text:'Use',needs:['a'],for:bob}];
  const proposal = d.create('Plan','!plan <@'+publisher+'>\n'+JSON.stringify(steps));
  const route = ['--post',proposal,'--from',owner,'--via',inboxBot];
  {
    await using ui = phone(d,{ ...options,channelId:proposal });
    await ui.interact((await ui.interact('plan')).press('Confirm publication'));
  }
  const { plan } = await forumCommand(await d.open(publisher),['publish',...route]) as { plan:string };
  const args = ['--text','--ready','--plan',plan,'--from',publisher,'--request','choose','--limit','1'];
  const first = [...d.posts.values()].find(p => p.thread.name === 'Choose')!.thread.id;
  const second = [...d.posts.values()].find(p => p.thread.name === 'Use')!.thread.id;
  const ask = '!block {"question":"Which preview?","options":["Still","GIF"]}';
  expect(await write(d,async () => ask,args)).toMatchObject({ receipts:[{ post:first,state:'blocked' }] });
  expect(await write(d,forbidden,args,bob)).toEqual({ reason:'idle', used:0, receipts:[] });
  await using dir = await temporaryDirectory(join(tmpdir(),'writing-'));
  const panel = { ...options,path:join(dir.path,'registry.db') };
  let button: string;
  {
    await using ui = phone(d,panel);
    const inbox = await ui.interact();
    expect(inbox.content).toContain('Which preview?');
    const choose = await ui.interact(inbox.press('Answer 1'));
    const card = await ui.interact(...choose.select('Still'));
    button = card.press('Post answer');
  }
  {
    await using ui = phone(d,panel);
    for(let i=0;i<2;i++) expect((await ui.interact(button)).content).toContain('Answer posted');
  }
  expect(d.posts.get(first)!.messages.filter(m => m.content.startsWith('!clarify'))).toHaveLength(1);
  expect(await write(d,forbidden,args)).toEqual(spent);
  const answer = long;
  const resume = [...args.slice(0,-1),'2'];
  expect(await write(d,async (_,prompt) => {
    const reply = JSON.parse(prompt.split('\n').at(-1)!).history.at(-1);
    expect(reply.memberClarification).toMatchObject({ member:owner, creator:publisher, authorizedInboxBot:inboxBot });
    expect(reply.text).toEndWith('Still');
    return answer;
  },resume)).toMatchObject({ used:2, receipts:[{ post:first,turn:2,state:'done' }] });
  expect(await write(d,async (_,prompt) => {
    const input = JSON.parse(prompt.split('\n').at(-1)!);
    expect(input.prerequisiteResults.at(-1)).toMatchObject({ task:first,result:answer,author:alice });
    return 'Confirmed.';
  },args,bob)).toMatchObject({ receipts:[{ post:second,state:'done' }] });
  const file = d.posts.get(first)!.messages.at(-1)!.attachments[0]!;
  d.files.set(file.id,Buffer.alloc(file.size));
  await expect(d.run(publisher,'report',...route)).rejects.toThrow('digest mismatch');
  expect(d.posts.get(proposal)!.messages).toHaveLength(3);
  d.files.set(file.id,Buffer.from(answer));
  expect(await d.run(publisher,'report',...route)).toMatchObject({ done:2,approved:0,phase:'completed' });
  expect(await write(d,forbidden,args,bob)).toEqual(spent);
  expect(d.posts.get(proposal)!.messages).toHaveLength(4);
});

test('text mode refuses code options, foreign and stale claims, and omitted scopes before inference',async () => {
  const d = discord();
  const post = d.create('Text','!task');
  for (const extra of [['--repo','.'],['--base',pin],['--project','app'],['--reviewer',bob],['--path','code'],['--retry-format']])
    {await expect(write(d,forbidden,[...ready,...extra])).rejects.toThrow('diswarm agent');}
  await expect(write(d,forbidden,['--text','--ready','--request','bad'])).rejects.toThrow('diswarm agent');
  expect(d.posts.get(post)!.messages).toHaveLength(1);
  const claim = (await d.run(alice,'claim',post,'--lease-seconds','30')).lease!.id;
  await expect(write(d,forbidden,[...scope,post,'--claim',claim],bob)).rejects.toThrow('stale');
  const pinned = d.create('Code','!task at '+pin);
  const wrong = (await d.run(alice,'claim',pinned,'--lease-seconds','30')).lease!.id;
  await expect(write(d,forbidden,[...scope,pinned,'--claim',wrong])).rejects.toThrow('scope');
  d.advance(31000);
  await expect(write(d,forbidden,[...scope,post,'--claim',claim])).rejects.toThrow('stale');
});

const long = 'Before\n' + '🌊'.repeat(1400) + '\nUse aqua from the last line.';

async function completed(d:ReturnType<typeof fixture>) {
  const post = d.create('Long','!task\nDescribe.');
  await write(d,async () => long);
  const message = d.posts.get(post)!.messages.at(-1)!;
  expect(message.content).toStartWith('!done Before');
  expect(message.content).not.toContain('Use aqua');
  expect(message.content.length).toBeLessThan(2000);
  expect(message.attachments).toHaveLength(1);
  const file = message.attachments[0]!;
  expect(file.filename).toBe('reply.md');
  expect(d.files.get(file.id)?.toString()).toBe(long);
  return { post,message,file };
}

test('an archived long answer feeds the last line to a text worker, code author, reviewer and independent checkout',async () => {
  using d = fixture();
  const { post,file } = await completed(d);
  d.posts.get(post)!.thread.thread_metadata.archived = true;
  const follow = d.create('Next','!task after <#'+post+'>\nRead the last line.');
  const check = (prompt:string) => {
    const entry = JSON.parse(prompt.split('\n').at(-1)!).prerequisiteResults[0];
    expect(entry).toMatchObject({ task:post,author:alice,result:long });
    expect(prompt).not.toContain('cdn.discordapp.com');
  };
  expect(await write(d,async (_,prompt) => { check(prompt); return 'Aqua'; },[...ready,'--post',follow],bob))
    .toMatchObject({ state:'done',result:'Aqua' });
  const next = d.create('Code','!task at '+d.base+' after <#'+post+'>\nUse the color.');
  const work = ['work','claude','--ready','--request','patch','--post',next,'--from',owner,'--base',d.base,
    '--path','receipt.txt','--reviewer',bob,...d.repo];
  await forumCommand(await d.open(alice),work,async (_,prompt) => {
    check(prompt);
    return JSON.stringify({ files:[{ path:'receipt.txt',text:'aqua\n' }] });
  });
  const pending = await d.run(bob,'show',next);
  expect(pending.state).toBe('review');
  const review = ['review','codex',next,pending.revision,'--repo',d.second];
  await forumCommand(await d.open(bob),review,async (_,prompt) => { check(prompt); return 'APPROVE\nAqua verified.'; });
  const checkout = await d.checkout(bob,next);
  expect(checkout.prerequisiteResults?.[0]?.result).toBe(long);
  expect(git(checkout.cwd,'show',':receipt.txt').toString()).toBe('aqua\n');
  const dependent = await d.code(next);
  const original = d.posts.get(post)!.thread;
  original.name = 'A different task';
  expect(await d.run(alice,'show',next)).toMatchObject({state:'done',evidenceIssue:{scope:'dependency',reason:'inputs'}});
  await expect(d.checkout(bob,dependent)).rejects.toThrow('inputs to the written answer changed');
  original.name = 'Long';
  d.files.set(file.id,Buffer.alloc(file.size));
  await expect(d.checkout(bob,dependent)).rejects.toThrow('digest mismatch');
},20_000);

test.each(['missing','wrong','changed','during','revoked'])('attachment failure (%s) prevents partial results',async kind => {
  using d = fixture();
  const { post,message,file } = await completed(d);
  const child = d.create('Dependent','!task after <#'+post+'>');
  const corrupt = () => d.files.set(file.id,Buffer.alloc(file.size));
  if (kind === 'missing') message.attachments = [];
  if (kind === 'wrong') corrupt();
  if (kind === 'changed') message.content = message.content.replace('Before','After');
  let calls=0;
  await expect(write(d,async () => {
    calls++;
    if (kind === 'during') corrupt();
    if (kind === 'revoked') d.beforeRead.set(post,() => { throw Object.assign(new Error('Access denied'),{ status:403 }); });
    return 'Should never appear';
  },[...ready,'--post',child],bob)).rejects.toThrow();
  expect(calls).toBe(['during','revoked'].includes(kind) ? 1 : 0);
  expect(d.posts.get(child)!.messages.some(m => m.content.includes('Should never appear'))).toBeFalse();
});

test('a lost completion response recovers the original result and a restarted worker counts one claim',async () => {
  using d = fixture();
  const id = d.create('Reply','!task');
  const rest = d.api(alice);
  const send = rest.post;
  let writes = 0;
  rest.post = async (...args) => {
    const result = await send(...args);
    if (++writes === 2) throw new Error('Receipt lost');
    return result;
  };
  const agent = await ForumAgent.connect(rest,forum,d.now);
  const args = [...limited,'--post',id];
  const result = await forumCommand(agent,['work','codex',...args],async () => long);
  expect(result).toMatchObject({ receipts:[{ post:id,state:'done' }] });
  expect(await write(d,forbidden,args)).toEqual(spent);
  expect(d.posts.get(id)!.messages).toHaveLength(3);
  expect(d.files.size).toBe(1);
});

test('a rejected output can retry its original claim after a restart but cannot change task state',async () => {
  const d = discord();
  const id = d.create('Task','!task');
  for (const value of ['','!cancel','!assign <@'+bob+'>','!done wrong','!block','!block !cancel',
      '!block {"question":"one","options":["wrong"]}','a'.repeat(65537)]) {
    await expect(write(d,async () => value)).rejects.toThrow();
    expect(d.posts.get(id)!.messages).toHaveLength(2);
  }
  expect(await write(d,async () => 'Accepted')).toMatchObject({ state:'done',result:'Accepted' });
  expect(d.posts.get(id)!.messages).toHaveLength(3);
});

test.each(['release','cancel','archive','expiry','edit'])('%s during a text turn prevents a stale completion',async kind => {
  const d = discord();
  const post = d.create('Task','!task');
  const item = d.posts.get(post)!;
  await expect(write(d,async () => {
    if (kind === 'release' || kind === 'cancel') await d.run(owner,kind,post);
    if (kind === 'archive') item.thread.thread_metadata.archived = true;
    if (kind === 'expiry') d.advance(901000);
    if (kind === 'edit') d.send(post,owner,'Changed my mind');
    return 'Stale result';
  })).rejects.toThrow();
  expect(item.messages.some(m => m.content.includes('Stale result'))).toBeFalse();
});

test('losing visibility during confirmation leaves one accepted upload and no duplicate on recovery',async () => {
  using d = fixture();
  const id = d.create('Reply','!task');
  const fetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (url:Request | URL | string,init?:RequestInit) => {
    const result = await fetch(url,init);
    d.beforeRead.set(id,() => { throw Object.assign(new Error('Lost access'),{ status:403 }); });
    return result;
  },fetch);
  const args = [...limited,'--post',id];
  await expect(write(d,async () => long,args)).rejects.toThrow('Lost access');
  d.beforeRead.delete(id);
  expect(await write(d,forbidden,args)).toEqual(spent);
  expect(d.posts.get(id)!.messages).toHaveLength(3);
  expect(d.files.size).toBe(1);
});

test('the pilot can recover and deliver the last line without reading a neighboring task',async () => {
  using d = fixture();
  const neighbor = d.create('Neighbor','!task',other);
  const ids:string[] = [];
  const proof = await exerciseWriting(d.api(alice),{ forum,actor:alice,created:id => ids.push(id) },async (h,prompt) => {
    const value = JSON.parse(prompt.split('\n').at(-1)!).prerequisiteResults[0].result;
    return h === 'codex' ? value.split(' ').at(-1) : 'Confirmed ' + value;
  });
  expect(ids).toHaveLength(3);
  expect(proof).toMatchObject({ posts:ids,writes:12,replayWrites:0,lastLineMatched:true,lostReceipt:true });
  expect(d.reads.has(neighbor)).toBeFalse();
  expect(d.posts.get(neighbor)!.messages).toHaveLength(1);
});

test('a later computer holds a dependent when the instructions behind a written result change',async()=>{
  const d=discord();
  const post=d.create('Pick','!task\nChoose the release colour.');
  const note=d.send(post,owner,'Choose Aqua.');
  const child=d.create('Use','!task after <#'+post+'>\nUse the chosen colour.');
  const neighbor=d.create('Other','Private',other);
  await write(d,async()=>'Aqua',[...ready,'--post',post]);
  const pickup=[...limited,'--post',child];
  expect(await d.run(bob,'show',post)).toMatchObject({state:'done',result:'Aqua'});
  d.send(post,owner,'Thanks.');
  expect((await d.run(bob,'show',child)).state).toBe('ready');
  note.content='Choose Red.';
  const saved=JSON.stringify([...d.posts]);
  const calls:string[]=[];
  const worker=()=>write(d,async(_,prompt)=>{calls.push(prompt);return 'Applied';},pickup,bob);
  expect(await worker()).toMatchObject({reason:'idle',receipts:[],used:0});
  expect(calls).toHaveLength(0);
  expect(JSON.stringify([...d.posts])).toBe(saved);
  expect(await d.run(bob,'show',post)).toMatchObject({state:'done',result:'Aqua',evidenceIssue:{scope:'writing',reason:'inputs'}});
  expect(await d.run(bob,'show',child)).toMatchObject({state:'waiting',waitingFor:[post],evidenceIssue:{scope:'dependency',reason:'inputs'}});
  note.content='Choose Aqua.';
  expect(await worker()).toMatchObject({receipts:[{state:'done',post:child}]});
  expect(calls).toHaveLength(1);
  expect(JSON.parse(calls[0]!.split('\n').at(-1)!).prerequisiteResults[0].result).toBe('Aqua');
  expect(d.reads.has(neighbor)).toBeFalse();
});

test('a legacy result remains readable but a new answer detects a changed prerequisite across a text chain',async()=>{
  const d=discord();
  const parent=d.create('Legacy','!task');
  await d.run(alice,'claim',parent);
  await d.run(alice,'done',parent,'Aqua');
  const original=d.posts.get(parent)!.messages.at(-1)!;
  expect(original.content).toBe('!done Aqua');
  const task=d.create('Report','!task after <#'+parent+'>');
  const child=d.create('Ship','!task after <#'+task+'>');
  await write(d,async()=>'Chose Aqua',[...ready,'--post',task],bob);
  expect((await d.run(alice,'show',child)).state).toBe('ready');
  original.content='!done Gold';
  expect(await d.run(alice,'show',task)).toMatchObject({state:'done',result:'Chose Aqua',evidenceIssue:{scope:'writing',reason:'inputs'}});
  await expect(d.run(alice,'claim',child)).rejects.toThrow('inputs to the written answer changed');
  original.content='!done Aqua';
  expect((await d.run(alice,'show',child)).state).toBe('ready');
});

test('an edit during completion leaves a single stale receipt, including after the author restarts',async()=>{
  const d=discord();
  const post=d.create('Answer','!task');
  const note=d.send(post,owner,'Aqua');
  const api=d.api(alice); const deliver=api.post;
  api.post=async(...args)=>{
    const result=await deliver(...args);
    if(d.posts.get(post)!.messages.at(-1)?.content.startsWith('!done')){
      note.content='Gold';
      throw new Error('Lost response');
    }
    return result;
  };
  const worker=await ForumAgent.connect(api,forum,d.now);
  await expect(forumCommand(worker,['work','codex',...limited],async()=>'Aqua')).rejects.toThrow('inputs to the written answer changed');
  expect(await write(d,forbidden,limited)).toEqual(spent);
  expect(d.posts.get(post)!.messages.filter(m=>m.content.startsWith('!done'))).toHaveLength(1);
  expect((await d.run(bob,'show',post)).evidenceIssue?.scope).toBe('writing');
});

test('the receipt preserves a quoted footer and spills only the answer above the inline limit',async()=>{
  using d=fixture();
  const quoted='Aqua\n-# Inputs SHA-256 `'+'f'.repeat(64)+'`';
  const post=d.create('Quote','!task');
  await write(d,async()=>quoted,[...ready,'--post',post]);
  const result=await d.run(bob,'show',post);
  expect(result.result).toBe(quoted);
  expect(result.writtenInputs).not.toBe('f'.repeat(64));
  expect(result.evidenceIssue).toBeUndefined();
  const size=d.posts.get(post)!.messages.at(-1)!.content.length-quoted.length;
  const spill=d.create('Long','!task');
  const text='A'.repeat(2001-size);
  await write(d,async()=>text,[...ready,'--post',spill]);
  const saved=d.posts.get(spill)!.messages.at(-1)!;
  expect(saved.attachments).toHaveLength(1);
  expect(d.files.get(saved.attachments[0]!.id)?.toString()).toBe(text);
  expect(saved.content.length).toBeLessThanOrEqual(2000);
});
