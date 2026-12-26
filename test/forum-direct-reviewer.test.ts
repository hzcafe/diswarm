import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { forumCommand } from '../src/forum-cli.js';
import { managementReceipt } from '../src/forum-management.js';
import { alice, bob, carol, discord, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { reviewFixture } from './fixtures/forum-review.js';

const grant = ' via <@'+inboxBot+'> with review changes';
const assigned = '!task <@'+alice+'>';
const settings = {bot:inboxBot,allowAnswers:true};
const change = 'Change reviewer 1';

function fixture(suffix=grant) {
  const d = reviewFixture();
  const post = d.create('Receipt',assigned+' at '+d.base+suffix+'\nSet receipt color.');
  const show = ()=>d.run(carol,'show',post);
  const submit = async ()=>{
    await d.run(alice,'claim',post);
    const {cwd} = await d.checkout(alice,post);
    const sent = await d.submit(post,d.patch(cwd,'receipt.txt','aqua\n'));
    if (!sent.review) throw new Error();
    return sent.review;
  };
  return {...d,post,submitPatch:submit,show,messages:d.posts.get(post)!.messages,[Symbol.dispose]:d.cleanup};
}

async function dialog(ui:ReturnType<typeof phone>) {
  const menu = await ui.interact('tasks');
  const screen = await ui.interact(menu.press(change));
  if (!screen.modal) throw new Error('Missing modal');
  return (id=carol)=>ui.interact(screen.modal,owner,true,id);
}

test('only a human opening a code task can delegate a reviewer change to a separate bridge',async()=>{
  const d = discord();
  const start = assigned+' in sample';
  const agent = await d.open(bob);
  const read = agent.snapshot();
  const parent = d.create('Before','!task');
  const post = d.create('Opt in',start+grant+' after <#'+parent+'>');
  expect((await read(post)).task).toMatchObject({reviewChanges:true,needs:[parent],inboxBot});
  for (const text of [assigned+grant,start+' with review changes',start+grant+' extra',
    start+grant.replace(inboxBot,owner),start+grant.replace(inboxBot,alice)]) {
    expect((await read(d.create('Invalid',text))).task.state).toBe('discussion');
  }
  expect((await read(d.create('Bot',start+grant,publisher))).task.state).toBe('discussion');
  const plain = d.create('Plain','Discuss');
  d.send(plain,owner,start+grant);
  expect((await read(plain)).task.state).toBe('discussion');
});

test('older Inbox grants give no reviewer authority even to the designated bridge',async()=>{
  using t = fixture(' via <@'+inboxBot+'>');
  const patch = await t.submitPatch();
  await using ui = phone(t,settings);
  expect((await ui.interact('tasks')).buttons.map(b=>b.label)).not.toContain(change);
  const {task,thread} = await (await t.open(inboxBot)).snapshot()(t.post);
  const receipt = managementReceipt({...task,reviewChanges:true},thread,'!reviewer <@'+carol+'>');
  if (!receipt) throw new Error();
  t.send(t.post,inboxBot,receipt,{message_reference:{message_id:patch.message}});
  expect((await t.show()).revision).toBe(patch.message);
});

test('a replacement picks up the same bytes after lost confirmation, restart and a late verdict',async()=>{
  using t = fixture();
  const patch = await t.submitPatch();
  const options = {...settings,path:join(t.dir,'phone.db')};
  let confirm:string;
  {
    await using ui = phone(t,options);
    const preview = await (await dialog(ui))();
    for (const text of [bob,carol,patch.hash,'/'+t.post+'/'+patch.message]) expect(preview.content).toContain(text);
    confirm = preview.press('Confirm change');
    const post = ui.rest.post;
    ui.rest.post = async (...args)=>{await post(...args);throw new Error('Lost response');};
    const late = forumCommand(await t.open(bob),['review','codex',t.post,patch.message,...t.repo],async()=>{
      expect((await ui.interact(confirm)).content).toContain('Reviewer changed');
      return 'APPROVE\nLooks good.';
    });
    await expect(late).rejects.toThrow('stale');
  }
  const before = JSON.stringify(t.messages);
  await using ui = phone(t,options);
  expect((await ui.interact(confirm)).content).toContain('Reviewer changed');
  expect(JSON.stringify(t.messages)).toEqual(before);
  const current = await t.show();
  expect(current.review).toEqual({...patch,reviewer:carol,originalReviewer:bob});
  const message_reference = {message_id:current.revision};
  const accept = '!accept '+current.revision+' '+patch.hash;
  t.send(t.post,bob,accept,{message_reference});
  t.send(t.post,carol,accept,{message_reference,author:{id:carol,bot:false}});
  expect((await t.show()).revision).toBe(current.revision);
  const args = ['serve','review','claude','--direct','--from',owner,'--post',t.post,'--repo',t.second,'--base',t.base,'--by',alice,'--limit','2','--once'];
  const result = await forumCommand(await t.open(carol),args,async (_,prompt)=>{
    expect(prompt).toContain(patch.hash);
    return 'APPROVE\nVerified.';
  });
  expect(result).toMatchObject({events:[{post:t.post,action:'review'}]});
  expect((await t.show()).approved).toEqual({...patch,reviewer:carol});
  const child = await t.code(t.post);
  const output = await t.checkout(alice,child);
  expect(await Bun.file(join(output.cwd,'receipt.txt')).text()).toBe('aqua\n');
  expect(t.messages.filter(m=>m.attachments.length)).toHaveLength(1);
});

test('the question survives, the old answer preview expires and the original member can still clarify',async()=>{
  using t = fixture();
  const patch = await t.submitPatch();
  const asked = await t.run(bob,'ask',t.post,patch.message,'Which color?','--source',patch.message,'--option','Aqua','--option','Pink');
  await using ui = phone(t,settings);
  const details = await ui.interact((await ui.interact()).press('Answer 1'));
  const stale = (await ui.interact(...details.select('Aqua'))).press('Post answer');
  const preview = await (await dialog(ui))();
  expect(preview.content).toContain('question stays open');
  await ui.interact(preview.press('Confirm change'));
  expect(await t.show()).toMatchObject({state:'blocked',questionId:asked.revision,review:{reviewer:carol}});
  expect((await ui.interact(stale)).content).toContain('unavailable');
  expect((await ui.interact()).content).toContain('Review · <@'+bob+'>');
  t.send(t.post,owner,'!clarify Aqua',{message_reference:{message_id:asked.revision}});
  const fresh = await t.show();
  expect(fresh).toMatchObject({state:'review',review:{reviewer:carol}});
  const next = await t.run(carol,'ask',t.post,fresh.revision,'Proceed?','--option','Yes','--option','No');
  const card = await ui.interact((await ui.interact()).press('Answer 1'));
  const confirm = (await ui.interact(...card.select('Yes'))).press('Post answer');
  expect((await ui.interact(confirm)).content).toContain('Answer posted');
  expect(t.messages.at(-1)?.message_reference?.message_id).toBe(next.revision);
  expect((await t.show()).state).toBe('review');
  t.send(t.post,owner,'!release');
  expect((await t.show()).state).toBe('ready');
});

test('a change needs a distinct bot ID, current permissions and the approved preview bytes',async()=>{
  using t = fixture();
  await using ui = phone(t,settings);
  const patch = await t.submitPatch();
  const choose = await dialog(ui);
  for (const id of [alice,bob,owner,inboxBot,'invalid']) {
    const invalid = await choose(id);
    expect(invalid.content).toContain('different reviewer');
    expect((await ui.interact(invalid.press('Edit'))).modal).toBeDefined();
  }
  const confirm = (await choose()).press('Confirm change');
  await ui.interact(confirm,other);
  await ui.interact(confirm,owner,false);
  ui.access.locked=true;
  expect((await ui.interact(confirm)).content).toContain('unavailable');
  ui.access.locked=false;
  ui.access.member=false;
  expect((await ui.interact(confirm)).content).toContain('unavailable');
  ui.access.member=true;
  const file = t.messages.at(-1)!.attachments[0]!;
  t.files.set(file.id,Buffer.alloc(file.size));
  expect((await ui.interact(confirm)).content).toContain('unavailable');
  expect((await t.show()).revision).toBe(patch.message);
});

test('a second choice, edited receipt or forged reply cannot take over a review',async()=>{
  using t = fixture();
  const patch = await t.submitPatch();
  await using ui = phone(t,settings);
  const choose = await dialog(ui);
  const first = (await choose()).press('Confirm change');
  const second = (await choose(publisher)).press('Confirm change');
  const {thread,task} = await (await t.open(bob)).snapshot()(t.post);
  const content = managementReceipt(task,thread,'!reviewer <@'+carol+'>')!;
  const ref = {message_reference:{message_id:patch.message}};
  t.send(t.post,owner,content,ref);
  t.send(t.post,publisher,content,ref);
  t.send(t.post,inboxBot,content.replace(carol,publisher),ref);
  t.send(t.post,inboxBot,content,{...ref,webhook_id:bob});
  t.send(t.post,inboxBot,content,{...ref,edited_timestamp:new Date().toISOString()});
  t.send(t.post,inboxBot,content,{message_reference:{message_id:t.post}});
  t.send(t.post,inboxBot,content,{...ref,attachments:t.messages.find(m=>m.id===patch.message)!.attachments});
  expect((await t.show()).revision).toBe(patch.message);
  const [a,b] = await Promise.all([ui.interact(first),ui.interact(first)]);
  expect(a.content).toContain('Reviewer changed');
  expect(b.content).toBe(a.content);
  expect((await ui.interact(second)).content).toContain('unavailable');
  expect((await t.show()).review?.reviewer).toBe(carol);
});
