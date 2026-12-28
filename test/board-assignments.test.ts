import { boardCommands, credentialCommands } from '../scripts/board-cli-fixture.js';
import { expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { BoardService } from '../src/board-service.js';
import type { Interaction } from 'discord.js';
import { DiscordAdapter } from '../src/discord.js';
import type { Config } from '../src/config.js';
import type { DecisionAccess } from '../src/board-decisions.js';
import { runBoardWorker } from '../src/board-worker.js';

const alice = '111111111111111111'; const bob = '222222222222222222';
const configFields: Partial<Config> = {guildId:'guild',boardForumId:'forum',allowedUserIds:[alice,bob]};
const config = configFields as Config;
type Option = { value: string };
type Control = { label?: string; custom_id: string; options?: Option[] };
type Row = { toJSON(): { components: Control[] } };
type Reply = { content?: string; custom_id?: string; components: Row[] };
type Form = { content?: string; custom_id: string; components: Array<{ components: Array<{ required?: boolean }> }> };
const firstControl = (reply: Reply) => reply.components[0]!.toJSON().components[0]!;
const buttonId = (message: Reply, name: string) => message.components[0]!.toJSON().components.find((x) => x.label === name)!.custom_id;
const allowAll: DecisionAccess = async () => true;
function fixture() {
  const dir = mkdtempSync(join(tmpdir(),'board-assign-')); const db = join(dir,'board.sqlite');
  let store = new Store(db); let access: DecisionAccess = allowAll;
  const start = () => {
    const board = new BoardService({ store,forum: 'forum',flush: ()=>{},config: {projectRoots:[dir]},discordAccess: (...args)=>access(...args) });
    board.listen(dir); return board;
  };
  let board = start();
  const run = boardCommands(dir);
  let seq = 100;
  const mobile = async (kind:'open'|'pick'|'page', post:string, opt:{ user?:string; control?:string; choice?:string; request?:string }={}) => {
    let reply: Reply | undefined;
    const member = opt.user ?? alice;
    const interaction = {deferred: undefined as boolean | undefined, commandName:'diswarm',guildId:'guild',channelId:post,channel:{id:post,parentId:'forum',guildId:'guild',isThread:()=>true},
      id:opt.request??String(++seq),user:{id:member},isChatInputCommand:()=>kind==='open',isButton:()=>kind==='page',isStringSelectMenu:()=>kind==='pick',isModalSubmit:()=>false,
      customId:opt.control,values:[opt.choice],options:{getSubcommandGroup:()=>'task',getSubcommand:()=>'assign'},
      deferUpdate:async()=>{interaction.deferred=true;},deferReply:async()=>{interaction.deferred=true;},
      followUp:async(v:Reply)=>{reply=v;},editReply:async(v:Reply)=>{reply=v;},reply:async(v:Reply)=>{reply=v;}};
    const adapter = new DiscordAdapter(config,store,board);
    await adapter['interact'](interaction as unknown as Interaction);
    return reply!;
  };
  return {dir,run,mobile,get board(){return board;},get store(){return store;},
    access(fn: DecisionAccess) {access=fn;},
    adopt(post:string) {return board.act('discord:'+alice,String(++seq),{action:'create',text:'Review '+post,needs:[],channel:post,recordAfter:String(seq)});},
    async enroll(name:string,owner=alice) {
      const path=join(dir,String(++seq)+'.key');
      const {agent} = await run('pair',owner,name,'--credential-file',path);
      return {agent,path,actor:'agent:'+agent,run:(...args:string[])=>run(...args,'--credential-file',path)};
    },
    async restart() { await board.close(); store.close(); store=new Store(db); store.db.query('DELETE FROM board_tasks').run(); board=start(); },
    async close() { await board.close(); store.close(); rmSync(dir,{recursive:true,force:true}); }
  };
}
const control = (reply: Reply) => firstControl(reply).custom_id;
test('assigned profiles take priority over older trusted work, reassignment preserves a lease and wakes the next eligible worker',async()=>{
  const f=fixture(); const run=(profile:string,...args:string[])=>f.run(...args,'--profile',profile);
  try {
    const pool=await run('lead','create','Older shared work');
    const pending=await run('lead','create','Reserved','--for','reviewer');
    await expect(run('lead','claim',pending.id)).rejects.toThrow('assigned');
    await expect(run('stranger','claim','--ready','--from',pool.owner)).resolves.toMatchObject({id:pool.id});
    const mine=await run('reviewer','create','My older preference');
    const later=await run('lead','create','Newer reserved','--for','reviewer');
    const held=await run('reviewer','claim','--ready','--request-id','first');
    expect(held.id).toBe(pending.id);
    const actor=held.assignee;
    expect(held.holder).toBe(actor);
    await expect(run('reviewer','assign',held.id,'other')).rejects.toThrow('creator');
    const next=await run('lead','assign',held.id,'replacement','--version',String(held.assignmentRevision));
    expect(next).toMatchObject({holder:actor,epoch:held.epoch,state:'claimed',until:held.until});
    await expect(run('lead','assign',held.id,'--pool','--version',String(held.assignmentRevision))).rejects.toThrow('changed');
    await f.restart();
    expect(await run('reviewer','claim','--ready','--request-id','first')).toEqual(held);
    expect((await run('reviewer','claim','--ready')).id).toBe(later.id);
    expect((await run('reviewer','claim','--ready')).id).toBe(mine.id);
    const waiting=run('replacement','claim','--ready','--wait');
    await run('reviewer','release',held.id,String(held.epoch));
    const newLease=await waiting;
    expect(newLease).toMatchObject({id:held.id,epoch:held.epoch+1,holder:next.assignee});
    await expect(run('reviewer','complete',held.id,String(held.epoch))).rejects.toThrow('no longer yours');
    await run('lead','assign',held.id,'--pool');
    await run('replacement','release',held.id,String(newLease.epoch));
    expect((await run('lead','claim','--ready')).id).toBe(held.id);
    await expect(run('lead','assign',held.id,'local:123456+foreign')).rejects.toThrow('belonging');
  } finally { await f.close(); }
});
test('a Discord assignment is independent of an Inbox grant, binds the exact owner and agent, and survives restart and credential rotation',async()=>{
  const f=fixture();
  try {
    const a=await f.enroll('reviewer'); const sibling=await f.enroll('reviewer'); const foreign=await f.enroll('reviewer',bob);
    const task=f.adopt('1010'); const hidden=f.adopt('1011');
    await f.board.decisions.link(alice,a.agent,'1010','link');
    await expect(a.run('show',task.id)).rejects.toThrow('unavailable');
    const menu=await f.mobile('open','1010');
    const opts=firstControl(menu).options!;
    expect(opts.map((o)=>o.value)).toEqual(['pool','discord:'+alice,a.actor,sibling.actor]);
    expect((await f.mobile('pick','1010',{control:control(menu),choice:foreign.actor})).content).toContain('belonging');
    expect((await f.mobile('pick','1010',{control:control(menu),choice:a.actor,user:bob})).content).toContain('creator');
    expect((await f.mobile('pick','1010',{control:control(menu),choice:a.actor})).content).toContain(a.actor);
    expect((await f.mobile('pick','1010',{control:control(menu),choice:'pool'})).content).toContain('changed');
    await expect(sibling.run('claim',task.id)).rejects.toThrow('unavailable');
    await expect(a.run('history',hidden.id)).rejects.toThrow('unavailable');
    await expect(f.run('claim',task.id,'--profile',a.agent)).rejects.toThrow('assigned');
    await expect(a.run('claim','--ready','--from',task.owner)).rejects.toThrow('own assignments');
    const leases=await Promise.all([a.run('claim','--ready','--request-id','receipt'),a.run('claim','--ready','--request-id','receipt')]);
    expect(leases[0]).toEqual(leases[1]);
    const {epoch}=leases[0];
    await f.restart();
    expect(await a.run('claim','--ready','--request-id','receipt')).toEqual(leases[0]);
    const replacement=join(f.dir,'new.key'); const rotation=await f.run('prepare-rotation',a.agent,'--credential-file',replacement);
    const agent = credentialCommands(f.run, replacement);
    const after=f.board.tasks.lastSequence();
    const listening=a.run('wait',String(after),task.id).then(()=>false,e=>String(e).includes('unavailable'));
    await Bun.sleep(20);
    f.board.decisions.rotation(alice,rotation.request,true);
    expect(await listening).toBe(true);
    await expect(a.run('renew',task.id,String(epoch))).rejects.toThrow('unavailable');
    const current=await agent('renew',task.id,String(epoch));
    expect(current.holder).toBe(a.actor);
    const file=join(f.dir,'evidence.txt');
    writeFileSync(file,'Attached by the assigned worker.');
    const entry=await agent('post',task.id,'Ready for handoff','--file',file);
    const [evidence]=await agent('history',task.id,String(entry.seq-1));
    expect(evidence.actor).toBe(a.actor);
    const copy=join(f.dir,'verified.txt');
    await agent('file',task.id,String(entry.seq),evidence.files[0].hash,'--output',copy);
    expect(readFileSync(copy,'utf8')).toBe(readFileSync(file,'utf8'));
    const picker=await f.mobile('open','1010');
    await f.mobile('pick','1010',{control:control(picker),choice:sibling.actor});
    expect((await agent('release',task.id,String(epoch))).state).toBe('ready');
    await expect(agent('show',task.id)).rejects.toThrow('unavailable');
    expect((await sibling.run('claim','--ready')).id).toBe(task.id);
    for(const table of ['inputs','approvals','bindings']) expect(f.store.db.query('SELECT COUNT(*) AS n FROM '+table).get()).toEqual({n:0});
  } finally {await f.close();}
});
test('assigned workers recheck the original post and queued operations when membership, binding or the key changes',async()=>{
  const f=fixture();
  try {
    const a=await f.enroll('reader'); const first=f.adopt('2000'); const second=f.adopt('2001');
    for(const t of [first,second]) f.board.act(t.owner,'assign-'+t.id,{action:'assign',id:t.id,assignee:a.actor});
    f.access(async(_owner,post)=>post==='2001');
    const picked=await a.run('claim','--ready');
    expect(picked.id).toBe(second.id);
    f.access(async()=>false);
    await expect(a.run('complete',second.id,String(picked.epoch))).rejects.toThrow('unavailable');
    const checking=Promise.withResolvers<void>(); const resume=Promise.withResolvers<void>();
    f.access(async()=>{checking.resolve();await resume.promise;return true;});
    const old=a.run('renew',second.id,String(picked.epoch)).then(()=>false,e=>String(e).includes('unavailable'));
    await checking.promise;
    f.board.unlink('2001');
    f.board.act(second.owner,'re-adopt',{action:'link',id:second.id,channel:'2001',recordAfter:'400'});
    resume.resolve();
    expect(await old).toBe(true);
    await expect(a.run('show',second.id)).rejects.toThrow('unavailable');
    expect(f.board.tasks.get(second.id).state).toBe('claimed');
    await expect(a.run('show',first.id)).resolves.toMatchObject({id:first.id});
  } finally {await f.close();}
});
test('a reply tip loaded during reassignment stays private', async () => {
  const f = fixture(); const loaded = Promise.withResolvers<void>(); const resume = Promise.withResolvers<void>();
  try {
    const worker = await f.enroll('reviewer'); const task = f.adopt('2050');
    f.board.act(task.owner, 'assign-worker', { action: 'assign', id: task.id, assignee: worker.actor });
    const read = f.board.readReplyTip.bind(f.board);
    spyOn(f.board, 'readReplyTip').mockImplementation(async id => {
      const tip = await read(id);
      loaded.resolve();
      await resume.promise;
      return tip;
    });
    const pending = worker.run('reply-tip', task.id);
    await loaded.promise;
    f.board.act(task.owner, 'return-to-pool', { action: 'assign', id: task.id, assignee: null });
    resume.resolve();
    await expect(pending).rejects.toThrow('unavailable');
  } finally { resume.resolve(); await f.close(); }
});

test('the Board socket validates option types and command scope before a mutation', async () => {
  const f = fixture();
  const call = (args: string[], options: Record<string, unknown>) => fetch('http://localhost/board', {
    unix: join(f.dir, 'board', 'agents.sock'), method: 'POST',
    body: JSON.stringify({ args, profile: 'operator', request: 'stable', ...options })
  });
  try {
    for (const [args, options, message] of [
      [['create', 'sample'], { createClaim: false }, 'Use --claim with create'],
      [['create', 'sample'], { pool: true }, 'Use --pool with assign'],
      [['post', 'task', 'body'], { after: '1' }, 'Use a positive --after entry with board post.'],
      [['claim-ready'], { waitSeconds: 2147484 }, 'Use a positive --wait-seconds'],
      [['dm', 'list'], { waitSeconds: 1 }, 'Use a positive --wait-seconds']
    ] satisfies Array<[string[], Record<string, unknown>, string]>) {
      const response = await call(args, options);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain(message);
    }
    expect(await f.run('list')).toEqual([]);
    const created = await call(['create', 'sample'], { createClaim: true, futureOption: 'ignored' });
    expect(created.status).toBe(200);
    expect(await created.json()).toMatchObject({ state: 'claimed', epoch: 1 });
  } finally { await f.close(); }
});

test('a malformed worker credential cannot claim work from the local profile', async () => {
  const f = fixture();
  try {
    const task = await f.run('create', 'Local task');
    const response = await fetch('http://localhost/board', {
      unix: join(f.dir, 'board', 'agents.sock'), method: 'POST', headers: { authorization: 'Bearer invalid' },
      body: JSON.stringify({ args: ['claim-ready'], profile: 'operator', request: 'claim-once' })
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('Invalid agent credential');
    expect(f.board.tasks.get(task.id).state).toBe('ready');
    const claim = () => f.run('claim', '--ready', '--request-id', 'claim-once');
    const lease = await claim();
    expect(lease).toMatchObject({ id: task.id, holder: task.owner, epoch: 1 });
    expect(await claim()).toEqual(lease);
  } finally { await f.close(); }
});

test('local and assigned commands reject trailing arguments before writing discussion entries', async () => {
  const f = fixture();
  try {
    const worker = await f.enroll('writer'); const task = f.adopt('2051');
    f.board.act(task.owner, 'assign-worker', { action: 'assign', id: task.id, assignee: worker.actor });
    const initial = await f.run('history', task.id);
    for (const args of [['post', task.id, 'body', 'extra'], ['react', task.id, '👍', 'extra']]) {
      await expect(f.run(...args)).rejects.toThrow('diswarm board');
      await expect(worker.run(...args)).rejects.toThrow('Unknown assigned worker command');
    }
    expect(await f.run('history', task.id)).toEqual(initial);
    await f.run('post', task.id, 'from host');
    await worker.run('post', task.id, 'from worker');
    expect(await f.run('history', task.id)).toHaveLength(initial.length + 2);
  } finally { await f.close(); }
});

test('workers create and claim atomically, import assigned plans and stop bounded waits without taking later work',async()=>{
  const f=fixture();
  try {
    const base=await f.run('create','Base','--claim','--request-id','create-and-hold');
    expect(base).toMatchObject({state:'claimed',epoch:1,holder:base.owner});
    expect(await f.run('create','Base','--claim','--request-id','create-and-hold')).toEqual(base);
    const head=f.board.tasks.lastSequence();
    await expect(f.run('create','Cannot start',base.id,'--claim')).rejects.toThrow('waiting');
    await expect(f.run('create','Cannot reserve another actor','--for','other','--claim')).rejects.toThrow('assigned');
    expect(f.board.tasks.lastSequence()).toBe(head);
    const file=join(f.dir,'tasks.json');
    writeFileSync(file,JSON.stringify([{key:'verify',text:'Verify result',for:'reviewer',needs:[{id:base.id}]}]));
    const plan=await f.run('plan','release','--file',file);
    const id=plan.tasks[0].id;
    await expect(f.run('claim','--ready','--wait-seconds','1','--profile','reviewer')).rejects.toThrow(/timeout|timed out/i);
    await f.run('complete',base.id,'1');
    expect((await f.run('show',id)).state).toBe('ready');
    expect(await runBoardWorker(f.dir,['--ready','--profile','reviewer','--wait-seconds','1','--result','Build verified','--',process.execPath,'-e','process.exit(0)'])).toBe(0);
    expect(await f.run('show',id)).toMatchObject({state:'completed',result:'Build verified'});
  } finally {await f.close();}
});
test('two phones cannot lift each other’s holds with stale controls and completion records the claimant’s result',async()=>{
  const f=fixture(); const adapter=new DiscordAdapter(config,f.store,f.board);
  let seq=200;
  const thread={id:'1000',parentId:'forum',guildId:'guild',isThread:()=>true};
  const task=f.adopt(thread.id);
  const click=async (customId:string,user=alice,fields?:Record<string,string>)=>{
    let response: Form | undefined;
    await adapter['interact']({id:String(++seq),customId,guildId:'guild',channelId:thread.id,channel:thread,user:{id:user},
      isChatInputCommand:()=>false,isButton:()=>fields===undefined,isModalSubmit:()=>fields!==undefined,isFromMessage:()=>true,
      deferUpdate:async()=>{},showModal:async(v:{toJSON():Form})=>{response=v.toJSON();},reply:async(v:Form)=>{response=v;},followUp:async(v:Form)=>{response=v;},
      fields:{getTextInputValue:(id:string)=>fields![id]??''}} as unknown as Interaction);
    return response!;
  };
  const button=(label:string)=>{
    const card=JSON.parse(f.store.outgoing().find(row=>JSON.parse(row.payload).boardTask?.id===task.id)!.payload);
    return card.buttons.find((b:{label:string;id:string})=>b.label===label).id;
  };
  try {
    const gate=await f.run('create','Dependency');
    f.board.act(task.owner,'needs',{action:'needs',id:task.id,needs:[gate.id]});
    const form=await click(button('Hold'));
    expect((await click(form.custom_id,bob,{reason:'not mine'})).content).toContain('creator');
    await click(form.custom_id,alice,{reason:'Review the acceptance image',kind:'awaiting_design'});
    expect(f.board.tasks.get(task.id)).toMatchObject({state:'blocked',question:'Review the acceptance image',holdKind:'awaiting_design'});
    const old=button('Unblock');
    await click(old);
    expect(f.board.tasks.get(task.id).state).toBe('waiting');
    expect((await click(form.custom_id,alice,{reason:'stale'})).content).toContain('out of date');
    await click((await click(button('Hold'))).custom_id,alice,{reason:'Review the sky color'});
    expect((await click(old)).content).toContain('no longer active');
    await f.run('claim',gate.id); await f.run('complete',gate.id,'1');
    expect(f.board.tasks.get(task.id).state).toBe('blocked');
    await click(button('Unblock'));
    expect(f.board.tasks.get(task.id).state).toBe('ready');
    await click(button('Claim'),bob);
    const result=await click(button('Complete'),bob);
    expect(result.components[0]!.components[0]!.required).toBe(false);
    expect((await click(result.custom_id,alice,{reason:'unverified'})).content).toContain('no longer yours');
    await click(result.custom_id,bob,{reason:'Accepted the turquoise version'});
    expect(f.board.tasks.get(task.id)).toMatchObject({state:'completed',result:'Accepted the turquoise version',holder:'discord:'+bob});
    const unheld=await f.run('create','Local task');
    expect(await f.run('hold',unheld.id,'Needs context','--kind','needs_input')).toMatchObject({state:'blocked',epoch:0});
    expect((await f.run('unblock',unheld.id,'0')).state).toBe('ready');
  } finally {await f.close();}
});
test('waiting credentialed agents wake on assignment, and queued posts retain their author and original audience',async()=>{
  const f=fixture();
  try {
    const worker=await f.enroll('review'); const task=f.adopt('811');
    const waiting=worker.run('claim','--ready','--wait-seconds','3');
    await Bun.sleep(25);
    const picker=await f.mobile('open','811');
    const choice={control:control(picker),choice:worker.actor,request:'repeat-this-pick'};
    const [first,second]=await Promise.all([f.mobile('pick','811',choice),f.mobile('pick','811',choice)]);
    expect(first.content).toEqual(second.content);
    const lease=await waiting;
    expect(lease.id).toBe(task.id);
    const {seq}=await worker.run('post',task.id,'This still needs a second look.');
    const delivery=JSON.parse(f.store.outgoing().find(row=>JSON.parse(row.payload).boardTask?.entry===seq)!.payload);
    const {actor,scope,recordAfter,marker}=delivery.boardTask.assigned;
    expect(actor).toBe(worker.actor); expect(marker).toBeTruthy();
    const allowed=()=>f.board.assigned.canDeliver(actor,task.id,scope,recordAfter);
    expect(await allowed()).toBe(true);
    f.access(async()=>false);
    expect(await allowed()).toBe(false);
    f.access(async()=>true);
    await f.mobile('pick','811',{control:control(await f.mobile('open','811')),choice:'pool'});
    expect(await allowed()).toBe(true);
    await worker.run('release',task.id,String(lease.epoch));
    expect(await allowed()).toBe(false);
    await f.restart();
    expect(await allowed()).toBe(false);
  } finally {await f.close();}
});
test('lease expiry returns a reserved task only to the current assignee',async()=>{
  const {TaskBoard}=await import('../src/board.js');
  const store=new Store(':memory:');
  let now=100;
  const board=new TaskBoard(store, 'forum', ()=>{}, { now: ()=>now });
  const owner='local:42+owner'; const first='local:42+one'; const next='local:42+two';
  const key='a'.repeat(43);
  try {
    const created=board.execute(owner,'create',{action:'create',text:'Assigned work',needs:[],assignee:'one'});
    const old=board.execute(first,'claim',{action:'claim',id:created.id,token:key});
    board.execute(owner,'change',{action:'assign',id:created.id,assignee:'two'});
    now=old.until!;
    expect(()=>board.execute(first,'late',{action:'complete',id:created.id,epoch:old.epoch,token:key})).toThrow('no longer yours');
    expect(board.get(created.id)).toMatchObject({state:'ready',assignee:next});
    expect(board.claimReady({ actor: first, request: 'late-next' }, { owners: [owner], credential: ()=>key })).toBeUndefined();
    expect(board.claimReady({ actor: next, request: 'new' }, { owners: [], credential: ()=>key })).toMatchObject({id:created.id,epoch:2,holder:next});
  } finally {store.close();}
});

test('socket label edits, plan filters and ready claims survive replay and a rebuilt projection',async()=>{
  const f=fixture();
  const run=(profile:string,...args:string[])=>f.run(...args,'--profile',profile);
  try {
    const ready=await run('lead','create','Check image','--label','role=review','--label','lane=media');
    const skip=await run('lead','create','Compile binary','--label','lane=build');
    const file=join(f.dir,'labels-plan.json');
    writeFileSync(file,JSON.stringify([{text:'Review release',for:'worker',labels:{role:'review',lane:'ship'}}]));
    const plan=await run('lead','plan','release','--file',file);
    expect((await run('lead','show',plan.tasks[0].id)).labels).toEqual({role:'review',lane:'ship'});
    const opts=['--label','role=review','--label','lane=media','--label','lane=ship','--label','board.task=ready'];
    expect((await run('lead','list',...opts,'--by',ready.owner,'--state','ready')).map((t:{id:string})=>t.id)).toEqual([ready.id,plan.tasks[0].id]);
    expect((await run('lead','list','--for','pool','--label','lane=media')).map((t:{id:string})=>t.id)).toEqual([ready.id]);
    const held=await run('worker','claim','--ready','--from',ready.owner,...opts,'--request-id','next');
    expect(held.id).toBe(plan.tasks[0].id);
    const reply=await run('worker','post',ready.id,'Evidence attached');
    await run('worker','label',ready.id,'result=pass','--entry',String(reply.seq),'--if-unset','result');
    await expect(run('worker','label',ready.id,'lane=private')).rejects.toThrow('creator');
    expect(await run('worker','labels',ready.id,'--entry',String(reply.seq))).toEqual({result:'pass'});
    expect(await run('lead','list','--label','result=pass')).toEqual([]);
    const observed=f.board.tasks.lastSequence();
    await run('lead','label',ready.id,'role=review','--if','board.task=ready');
    expect(f.board.tasks.lastSequence()).toBe(observed);
    await expect(run('lead','label',ready.id,'lane=other','role=changed','--if-unset','lane')).rejects.toThrow('changed');
    for (const invalid of ['board.task=completed','constructor=x','forged=a\nb'])
      {await expect(run('lead','label',ready.id,invalid)).rejects.toThrow();}
    await f.restart();
    expect(await run('lead','labels',ready.id)).toEqual({role:'review',lane:'media','board.task':'ready'});
    expect(await run('worker','labels',ready.id,'--entry',String(reply.seq))).toEqual({result:'pass'});
    const equivalent=['--label','board.task=ready','--label','lane=ship','--label','lane=media','--label','role=review'];
    expect(await run('worker','claim','--ready',...equivalent,'--from',ready.owner,'--request-id','next')).toEqual(held);
    await expect(run('worker','claim','--ready','--label','role=review','--from',ready.owner,'--request-id','next')).rejects.toThrow('another action');
    const waiting=run('other','claim','--ready','--from',ready.owner,'--label','stage=final','--wait-seconds','4');
    await run('lead','label',skip.id,'stage=final','--unset','lane','--if','lane=build');
    expect((await waiting).id).toBe(skip.id);
    expect(await run('lead','labels',skip.id)).toEqual({stage:'final','board.task':'claimed'});
  } finally {await f.close();}
});

test('private Discord queue binds the candidate, owner and origin across restart, simultaneous clicks and revocation',async()=>{
  const f=fixture(); const actor='discord:'+alice;
  const open=(member=alice)=>f.board.browser.page(member,'1110',{ready:true,owners:[actor],filter:{labels:{lane:['qa']}},after:0,rank:0});
  const make=(post:string)=>f.board.act(actor,post,{action:'create',text:'Check '+post,needs:[],channel:post,recordAfter:post,labels:{lane:'qa'}});
  try {
    const hidden=make('1109'); const task=make('1110'); const later=make('1111');
    f.access(async(_user,post)=>post!==hidden.channel);
    const first=await open(); const rival=await open(bob);
    expect(first.tasks.map(t=>t.id)).toEqual([task.id,later.id]);
    await f.restart();
    await expect(f.board.browser.take(bob,'1110',first.token)).rejects.toThrow('unavailable');
    await expect(f.board.browser.take(alice,'1111',first.token)).rejects.toThrow('unavailable');
    const [one,two]=await Promise.all([f.board.browser.take(alice,'1110',first.token),f.board.browser.take(alice,'1110',first.token)]);
    expect(one).toEqual(two);
    expect(one.id).toBe(task.id);
    await expect(f.board.browser.take(bob,'1110',rival.token)).rejects.toThrow('no longer');
    expect(f.board.tasks.get(later.id).state).toBe('ready');
    const page=await open();
    f.access(async(_user,post)=>post==='1110');
    await expect(f.board.browser.take(alice,'1110',page.token)).rejects.toThrow('no longer');
    f.access(async()=>true);
    f.board.unlink(later.channel!);
    expect((await open()).tasks.map(t=>t.id)).toEqual([hidden.id]);
    await expect(f.board.browser.take(alice,'1110',page.token)).rejects.toThrow('no longer');
    expect(f.store.db.query('SELECT COUNT(*) AS n FROM inputs').get()).toEqual({n:0});
  } finally {await f.close();}
});

test('message labels follow source edits and refuse deleted messages, stale forms and detached plan origins',async()=>{
  const f=fixture(); const actor='discord:'+alice;
  try {
    const task=f.adopt('1200'); const channel=task.channel!;
    const input={channel,message:'5000'};
    const reply=f.board.post({ actor: 'discord:'+bob,request: 'one',input,id: task.id,entry: {text:'choose one',source:input} });
    const edited=f.board.post({ actor: 'discord:'+bob,request: 'two',input: {...input,editedAt:1},id: task.id,entry: {text:'choose two',source:{...input,editedAt:1}} });
    const edit1=await f.board.browser.editor(bob,channel,edited.seq); const edit2=await f.board.browser.editor(bob,channel,reply.seq);
    await f.board.browser.edit(bob,channel,edit1.token,{request:'set',key:'item',value:'one'});
    await expect(f.board.browser.edit(bob,channel,edit2.token,{request:'stale',key:'item',value:'two'})).rejects.toThrow('changed');
    await f.board.browser.edit(bob,channel,edit2.token,{request:'different',key:'format',value:'image'});
    await expect(f.board.browser.edit(bob,channel,edit2.token,{request:'reserved',key:'board.task',value:'completed'})).rejects.toThrow('reserved');
    const origin={task:task.id,channel,recordAfter:task.recordAfter!};
    const doc=[{text:'Private plan child',labels:{role:'review'}}];
    const preview=f.board.plans.preview(actor,'plan',origin,doc);
    const plan=await f.board.plans.applyDraft(actor,'plan',channel,preview.version);
    const child=plan.tasks[0]!.id;
    f.board.act(actor,'child-post',{action:'link',id:child,channel:'1201',recordAfter:'8000'});
    const query={ready:true,filter:{labels:{role:['review']}},owners:[actor],rank:0,after:0};
    const visible=await f.board.browser.page(alice,'1201',query);
    expect(visible.tasks.map(t=>t.id)).toEqual([child]);
    await f.restart();
    expect(await f.run('labels',task.id,'--entry',String(edited.seq))).toEqual({format:'image',item:'one'});
    f.board.tasks.removeMessage(channel,input.message);
    await expect(f.board.browser.edit(bob,channel,edit1.token,{request:'later',key:'item',value:'reopen'})).rejects.toThrow('removed');
    f.access(async(_member,post)=>post!==channel);
    await expect(f.board.browser.take(alice,'1201',visible.token)).rejects.toThrow('no longer');
    expect((await f.board.browser.page(alice,'1201',query)).tasks).toEqual([]);
    f.access(async()=>true);
    f.board.unlink(channel); f.adopt(channel);
    expect((await f.board.browser.page(alice,'1201',query)).tasks).toEqual([]);
    await expect(f.board.browser.take(alice,'1201',visible.token)).rejects.toThrow('no longer');
  } finally {await f.close();}
});

test('filtered ready pages keep assigned priority and FIFO across private posts and both cursor ranks',async()=>{
  const f=fixture(); const actor='discord:'+alice;
  try {
    f.access(async(_user,channel)=>channel!=='hidden');
    const make=(text:string,assignee?:string,channel?:string)=>f.board.act(actor,text,{action:'create',text,needs:[],channel,recordAfter:channel ? '100' : undefined,assignee,labels:{role:'review'}});
    const pool=Array.from({length:13},(_,i)=>make('shared '+i));
    const hidden=make('only visible to others',undefined,'hidden');
    const mine=Array.from({length:101},(_,i)=>make('assigned '+i,'me'));
    const scan = f.board.tasks.scan({}, 0, { actor, owners: [actor], rank: 0 });
    expect(Array.from(scan, task => task.id)).toEqual([...mine, ...pool, hidden].map(task => task.id));
    const first=await f.board.browser.page(alice,'forum',{ready:true,filter:{labels:{role:['review']}},owners:[actor],rank:0,after:0});
    const tasks=[...first.tasks]; let token=first.token;
    for (;;) {
      const view=f.board.browser.load(alice,'forum',token);
      if (view.kind!=='page' || !view.next) break;
      const page=await f.board.browser.page(alice,'forum',{...view.query,...view.next});
      tasks.push(...page.tasks); token=page.token;
    }
    expect(tasks.map(t=>t.id)).toEqual([...mine,...pool].map(t=>t.id));
    expect(f.board.tasks.list(0,100,{post:'hidden'}).map(t=>t.text)).toEqual(['only visible to others']);
    const [pending]=first.tasks;
    f.board.transaction(()=>f.board.tasks.label({ actor, request: 'relabel' }, pending!.id, { changes: {role:'other'}, expected: {} }));
    await expect(f.board.browser.take(alice,'forum',first.token)).rejects.toThrow('no longer');
    expect(f.board.tasks.get(mine[1]!.id).state).toBe('ready');
  } finally {await f.close();}
});

test('authenticated worker requests cannot use local-only plan operations',async()=>{
  const f=fixture();
  try {
    const agent=await f.enroll('worker');
    const credential=readFileSync(agent.path,'utf8').trim();
    for (const args of [['plan','smoke'],['plan-status','smoke'],['needs','smoke']]) {
      const response=await fetch('http://localhost/board',{unix:join(f.dir,'board','agents.sock'),method:'POST',
        headers:{authorization:'Bearer '+credential},body:JSON.stringify({args,profile:'operator',request:'check',plan:[{text:'unexpected'}]})});
      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain('unavailable to an assigned agent');
    }
    expect(await f.run('list')).toEqual([]);
  } finally {await f.close();}
});

test('the mobile claim receipt renews, releases and finishes unlinked tasks using exactly the displayed lease',async()=>{
  const f=fixture();
  const checks:string[]=[];
  const owner='local:'+process.getuid!()+'+operator';
  const interact=async(command:string,customId?:string,modal=false)=>{
    let response: Reply | undefined;
    const input={deferred: undefined as boolean | undefined, guildId:'guild',channelId:'forum',channel:{id:'forum',isThread:()=>false},commandName:'diswarm',
      user:{id:alice},id:crypto.randomUUID(),isChatInputCommand:()=>!customId,isButton:()=>!!customId&&!modal,
      isModalSubmit:()=>modal,isFromMessage:()=>modal,customId,options:{getSubcommandGroup:()=>'task',getSubcommand:()=>command,
        getInteger:()=>null,getBoolean:()=>true,getString:(key:string)=>key==='from'?owner:null},
      fields:{getTextInputValue:()=> 'Checked the final image'},
      showModal:async(v:{toJSON():Reply})=>{response=v.toJSON();},deferUpdate:async()=>{input.deferred=true;},
      deferReply:async(v:{flags?:number})=>{checks.push(String(v.flags));input.deferred=true;},
      editReply:async(v:Reply)=>{response=v;},reply:async(v:Reply)=>{response=v;},followUp:async(v:Reply)=>{response=v;}};
    await new DiscordAdapter(config,f.store,f.board)['interact'](input as unknown as Interaction);
    return response!;
  };
  try {
    const pending=await f.run('create','Examine media','--profile','operator');
    const open=await interact('list');
    const first=await interact('list',buttonId(open,'Take next'));
    const oldComplete=await interact('list',buttonId(first,'Complete'));
    await f.restart();
    const renewed=await interact('list',buttonId(first,'Renew'));
    expect(renewed.content).toContain('epoch 1');
    const released=await interact('list',buttonId(first,'Release'));
    expect(released.content).toContain('ready');
    const again=await interact('list',buttonId(released,'Open ready queue'));
    const second=await interact('list',buttonId(again,'Take next'));
    expect(second.content).toContain('epoch 2');
    expect((await interact('list',oldComplete.custom_id,true)).content).toContain('no longer');
    const final=await interact('list',buttonId(second,'Complete'));
    expect((await interact('list',final.custom_id,true)).content).toContain('completed');
    expect(f.board.tasks.get(pending.id)).toMatchObject({state:'completed',epoch:2,result:'Checked the final image'});
    expect(checks).toEqual(['64']);
    expect(f.store.db.query('SELECT COUNT(*) AS n FROM approvals').get()).toEqual({n:0});
  } finally {await f.close();}
});
