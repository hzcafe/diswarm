import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { forumCommand } from '../src/forum-cli.js';
import { sha256Json } from '../src/digest.js';
import { guidanceBody } from '../src/forum-guidance.js';
import { alice, bob, discord, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { reviewFixture } from './fixtures/forum-review.js';

const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };
const rows = [{ text:'Decide', key:'one' },{ text:'Report', needs:['one'] }];
const instruction = 'Use the first frame';

async function setup(d = discord(), header = ' with guidance', body = JSON.stringify(rows)) {
  const post = d.create('Plan delivery','!plan <@'+publisher+'>'+header+'\n'+body);
  const ui = phone(d,{ ...settings, channelId:post });
  const preview = await ui.interact('plan');
  await ui.interact(preview.press('Confirm publication'));
  const route = ['--from',owner,'--via',inboxBot,'--post',post];
  const { plan,release } = await forumCommand(await d.open(publisher),['publish',...route]) as {plan:string;release:string};
  const id = (title:string) => [...d.posts.values()].find(p=>p.thread.name === title)!.thread.id;
  const source = (channelId=post) => ui.interact('plan',owner,true,{channelId});
  const snapshot = () => JSON.stringify([...d.posts]);
  return { ...d, post, ui, route, plan, release, preview, id, source, snapshot,
    [Symbol.asyncDispose]:() => ui[Symbol.asyncDispose]() };
}

async function previewNote(ui:ReturnType<typeof phone>, number=1, text=instruction) {
  const panel = await ui.interact('plan');
  const modal = await ui.interact(panel.press('Guide '+number));
  expect(modal.modal).toBeDefined();
  return ui.interact(modal.modal,owner,true,text);
}

async function note(ui:ReturnType<typeof phone>, number=1, text=instruction) {
  const preview = await previewNote(ui,number,text);
  const result = await ui.interact(preview.press('Post guidance'));
  expect(result.content).toContain('Guidance recorded');
  return result;
}

test('an opt-in operator previews and edits a public note. A lost response and a restarted phone recover one receipt',async () => {
  const d = reviewFixture();
  try {
    await using t = await setup(d);
    expect(t.preview.content).toContain('guidance');
    const id = t.id('Report');
    const before = t.snapshot();
    const options = { ...settings, path:join(d.dir,'phone.db'), channelId:t.post };
    let token:string;
    {
      await using ui = phone(d,options);
      const preview = await previewNote(ui,2,'Initial instructions');
      expect(preview.content).toContain('<#'+id+'>');
      expect(preview.content).toContain('<@'+owner+'>');
      expect(preview.content).toContain('Current work');
      const edit = await ui.interact(preview.press('Edit'));
      expect(edit.value).toBe('Initial instructions');
      const updated = await ui.interact(edit.modal,owner,true,instruction);
      token = updated.press('Post guidance');
      expect(t.snapshot()).toBe(before);
      const send = ui.rest.post;
      ui.rest.post = async (...args) => { await send(...args); throw new Error('Lost response'); };
      expect((await ui.interact(token)).content).toContain('Guidance recorded');
    }
    const saved = t.snapshot();
    await using again = phone(d,options);
    expect((await again.interact(token)).content).toContain('Guidance recorded');
    expect(t.snapshot()).toBe(saved);
    const notes = t.posts.get(id)!.messages.filter(m=>m.content.startsWith('!plan-guide'));
    expect(notes).toHaveLength(1);
    expect(notes[0]?.author.id).toBe(inboxBot);
    expect(notes[0]?.message_reference?.message_id).toBe(id);
    expect(notes[0]?.content).toContain(instruction);
    expect((await t.run(alice,'show',id)).operatorGuidance).toEqual([{ id:notes[0]!.id, member:owner,text:instruction }]);
    for (const origin of [t.plan,id,t.id('Decide')]) expect((await t.source(origin)).press('Guide 2')).toBeDefined();
  } finally { d.cleanup(); }
});

test('existing plans keep stop and question delegation separate from guidance',async () => {
  await using t = await setup(discord(),'');
  const panel = await t.source();
  expect(panel.press('Stop plan')).toBeDefined();
  expect(panel.buttons.some(b=>b.label.startsWith('Guide '))).toBe(false);
  const id = t.id('Decide');
  const content = guidanceBody({ member:owner,bot:inboxBot,release:t.release },id,instruction);
  t.send(id,inboxBot,content,{ message_reference:{ message_id:id } });
  expect((await t.run(alice,'show',id)).operatorGuidance).toBeUndefined();
});

test.each(['public','member','channel','forged','skip preview','suspension','revoked','locked','archived','stopped','new claim','linked','access lost'])(
  'the private confirmation rejects %s before posting',async mutation => {
    await using t = await setup();
    const { ui,post,plan,release } = t;
    const task = t.id('Decide');
    let token = (await previewNote(ui)).press('Post guidance');
    if (mutation === 'forged') token = token.slice(0,-36)+'0'.repeat(36);
    if (mutation === 'skip preview') token = (await t.source()).press('Guide 1').replace(':write:',':send:');
    if (mutation === 'suspension') {
      const m = ui.board.memberAccess;
      await m.confirm(other,(await m.preview(other,owner,true,'Suspend')).panel,'suspend');
      await m.confirm(other,(await m.preview(other,owner,false)).panel,'restore');
    }
    if (mutation === 'revoked') t.posts.get(post)!.messages[1]!.edited_timestamp = new Date().toISOString();
    if (mutation === 'locked') ui.access.locked = true;
    if (mutation === 'archived') t.posts.get(task)!.thread.thread_metadata.archived=true;
    if (mutation === 'stopped') await t.run(publisher,'stop-plan',plan,release);
    if (mutation === 'new claim') await t.run(alice,'claim',task);
    if (mutation === 'linked') ui.store.saveBinding({ threadId:'private', parentThreadId:null, channelId:task, label:'local', cwd:'/', initialTurnId:null, checkpoint:null });
    if (mutation === 'access lost') t.beforeRead.set(task,()=>{ ui.access.member=false; });
    const before=t.snapshot();
    const result = await ui.interact(token,mutation==='member' ? other : owner,mutation!=='public',{ channelId:mutation==='channel' ? task : post });
    expect(result.content).not.toContain('Guidance recorded');
    expect(t.snapshot()).toBe(before);
  });

test('competing previews keep the first note and reject an old draft. Replays are safe after later notes',async () => {
  await using t = await setup();
  const first = (await previewNote(t.ui,1,'First')).press('Post guidance');
  const stale = (await previewNote(t.ui,1,'Different')).press('Post guidance');
  const responses = await Promise.all([first,stale,first].map(token => t.ui.interact(token)));
  expect(responses.filter(r=>r.content.includes('Guidance recorded'))).toHaveLength(2);
  await note(t.ui,1,'Second');
  await t.ui.interact(first);
  const shown = await t.run(alice,'show',t.id('Decide'));
  expect(shown.operatorGuidance?.map(g=>g.text)).toEqual(['First','Second']);
});

test('only verified notes from before the claim reach a worker, with no effect on a sibling or current lease',async () => {
  await using t = await setup();
  const task = t.id('Decide'); const sibling = t.id('Report');
  const grant = { member:owner,bot:inboxBot,release:t.release };
  const body = guidanceBody(grant,task,'FORGED');
  const message_reference = { message_id:task };
  for (const by of [owner,alice,bob,other,publisher]) t.send(task,by,body,{ message_reference });
  t.send(task,inboxBot,body,{ message_reference, webhook_id:other });
  t.send(task,inboxBot,body,{ message_reference, edited_timestamp:new Date().toISOString() });
  t.send(task,inboxBot,body,{ message_reference:{ message_id:sibling } });
  t.send(task,inboxBot,body.replace(t.release,t.plan),{ message_reference });
  t.send(task,inboxBot,body.replace(owner,other),{ message_reference });
  t.send(task,inboxBot,body.replace(task,sibling),{ message_reference });
  t.send(task,other,'Ordinary chat');
  for (const i of [1,2,3,4,5,6]) await note(t.ui,1,'Instruction number '+i);
  expect((await t.source()).content).toContain('Guidance (6)');
  const seen:string[] = [];
  const args = ['work','codex','--text','--from',publisher,'--ready','--request','one','--plan',t.plan];
  const result = await forumCommand(await t.open(alice),args,async (_,prompt) => {
    seen.push(prompt);
    await note(t.ui,1,'Later instructions');
    return 'OK';
  });
  expect(result).toMatchObject({ state:'done' });
  const payload = JSON.parse(seen[0]!.split('\n').at(-1)!);
  const notes = payload.history.filter((m:{operatorGuidance?:unknown})=>m.operatorGuidance);
  expect(notes).toHaveLength(5);
  expect(notes[0]).toMatchObject({ text:'Instruction number 2', operatorGuidance:{ member:owner,via:inboxBot } });
  expect(notes[4].text).toBe('Instruction number 6');
  expect(seen[0]).not.toMatch(/FORGED|Ordinary chat|Later instructions|Instruction number 1/);
  expect((await t.source()).buttons.some(b=>b.label==='Guide 1')).toBe(false);
  await forumCommand(await t.open(bob),args,async (_,prompt) => {
    seen.push(prompt);
    return 'Done';
  });
  expect(seen[1]).not.toMatch(/operatorGuidance|Instruction number|Later instructions/);
});

function patch(color:string) {
  return JSON.stringify({ files:[{ path:'receipt.txt', text:color+'\n' }] });
}

async function code(d:ReturnType<typeof reviewFixture>) {
  const t = await setup(d,' at '+d.base+' with guidance','[{"text":"Set receipt color"}]');
  const task = t.id('Set receipt color');
  const common = ['--ready','--from',publisher,'--plan',t.plan,'--base',d.base];
  const author = ['work','codex',...common,...d.repo,'--reviewer',bob,'--path','receipt.txt'];
  const reviewer = ['review','claude',...common,'--by',alice,'--repo',d.second];
  return { ...t, task, author, reviewer };
}

test('the author and reviewer see the same instructions. A later note applies on the next claim after rejection',async () => {
  const d = reviewFixture();
  try {
    await using t = await code(d);
    await note(t.ui,1,'Use aqua');
    await forumCommand(await t.open(alice),[...t.author,'--request','one'],async (_,prompt) => {
      expect(prompt).toContain('Use aqua');
      await note(t.ui,1,'Change to teal');
      return patch('wrong');
    });
    const prior = t.posts.get(t.task)!.messages.at(-1)!;
    expect(prior.content).toContain('Guidance SHA-256');
    const changes = await forumCommand(await t.open(bob),t.reviewer,async (_,prompt) => {
      expect(prompt).toContain('Use aqua');
      expect(prompt).not.toContain('Change to teal');
      return 'CHANGES\nIncorrect color';
    });
    expect(changes).toMatchObject({ state:'ready' });
    await forumCommand(await t.open(alice),[...t.author,'--request','two'],async (_,prompt) => {
      expect(prompt).toContain('Change to teal');
      return patch('teal');
    });
    const accepted = await forumCommand(await t.open(bob),t.reviewer,async (_,prompt) => {
      expect(prompt).toContain('Change to teal');
      return 'APPROVE\nMatches current guidance.';
    });
    expect(accepted).toMatchObject({ state:'done' });
  } finally { d.cleanup(); }
});

test('a pre-upgrade submission keeps its original pickup note check',async()=>{
  const d=reviewFixture();
  try {
    await using t=await code(d);
    await note(t.ui,1,'Use aqua');
    await forumCommand(await t.open(alice),[...t.author,'--request','one'],async ()=>patch('aqua'));
    const log=t.posts.get(t.task)!.messages;
    const entry=log.find(m=>m.content.startsWith('!plan-guide'))!;
    const digest=sha256Json([{id:entry.id,member:owner,text:'Use aqua'}]);
    const sent=log.at(-1)!;
    sent.content=sent.content.split('\n-# Guidance SHA-256')[0]+'\n-# Guidance SHA-256 `'+digest+'`';
    const accept=()=>d.accept(t.task,sent.id);
    entry.edited_timestamp='changed';
    await expect(accept()).rejects.toThrow('guidance differs');
    delete entry.edited_timestamp;
    expect((await accept()).state).toBe('done');
  } finally { d.cleanup(); }
});

test('loss of guidance after submission prevents a review under a different brief',async () => {
  const d = reviewFixture();
  try {
    await using t = await code(d);
    await note(t.ui,1,'Use aqua');
    await forumCommand(await t.open(alice),[...t.author,'--request','one'],async () => patch('aqua'));
    const messages = t.posts.get(t.task)!.messages;
    messages.splice(messages.findIndex(m=>m.content.startsWith('!plan-guide')),1);
    await expect(forumCommand(await t.open(bob),t.reviewer,async () => { throw new Error('Unexpected review'); }))
      .rejects.toThrow('guidance differs');
    expect((await t.run(bob,'show',t.task)).state).toBe('review');
  } finally { d.cleanup(); }
});

test('manual checkout pins guidance to the claim and rejects changed evidence even after approval',async () => {
  const d = reviewFixture();
  try {
    await using t = await code(d);
    const task = t.task;
    await note(t.ui,1,'Set the color to blue');
    await d.run(alice,'claim',task);
    await note(t.ui,1,'Use green next time');
    const checkout = await d.checkout(alice,task);
    expect(checkout.operatorGuidance?.map(n=>n.text)).toEqual(['Set the color to blue']);
    const candidate = await d.submit(task,d.patch(checkout.cwd,'receipt.txt','blue\n'));
    const review = await d.checkout(bob,task);
    expect(review.operatorGuidance).toEqual(checkout.operatorGuidance);
    await d.accept(task,candidate.revision);
    const messages = d.posts.get(task)!.messages;
    messages.find(m=>m.content.startsWith('!plan-guide'))!.edited_timestamp = new Date().toISOString();
    await expect(d.checkout(bob,task)).rejects.toThrow('guidance differs');
    await expect(forumCommand(await t.open(publisher),['report',...t.route,'--base',d.base,...d.repo])).rejects.toThrow('guidance differs');
  } finally { d.cleanup(); }
});

test('a plain-language plan carries the opt-in through drafting, confirmation and a fresh worker process',async () => {
  const d = discord();
  const post = d.create('Plan message','!plan <@'+publisher+'> with guidance\nWrite a short greeting.');
  await using ui = phone(d,{ ...settings, channelId:post });
  const common = ['--from',owner,'--via',inboxBot,'--post',post,'--once'];
  const args = ['serve','publish','--planner','codex',...common];
  const actor = await d.open(publisher);
  await ui.interact((await ui.interact('plan')).press('Request draft'));
  await forumCommand(actor,args,async () => '[{"key":"hello","text":"Write a greeting"}]');
  const preview = await ui.interact('plan');
  expect(preview.content).toContain('guidance');
  await ui.interact(preview.press('Confirm publication'));
  await forumCommand(actor,args,async () => { throw new Error('Unexpected draft'); });
  await note(ui,1,'Use the phrase Welcome back.');
  const answer = await forumCommand(await d.open(alice),['serve','work','claude',...common,
    '--publisher',publisher,'--text','--limit','1'],async (_,prompt) => {
    expect(prompt).toContain('Welcome back');
    return 'Welcome back.';
  });
  expect(answer).toMatchObject({ events:[{ action:'limit',used:1,count:1 }],unavailable:[] });
  expect(await forumCommand(actor,args)).toMatchObject({ events:[{ action:'reported' }] });
});

test('access revocation between preview and edit cannot disclose the saved text or publish it',async () => {
  await using t = await setup();
  const preview = await previewNote(t.ui);
  const before = t.snapshot();
  t.ui.access.member = false;
  const edit = await t.ui.interact(preview.press('Edit'));
  expect(edit.modal).toBeUndefined();
  expect(edit.value).toBeUndefined();
  const sent = await t.ui.interact(preview.press('Post guidance'));
  expect(sent.content).not.toContain('Guidance recorded');
  expect(t.snapshot()).toBe(before);
});
