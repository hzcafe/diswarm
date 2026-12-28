import { boardCommands } from '../scripts/board-cli-fixture.js';
import { expect, test, spyOn } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ChannelType, type Interaction } from 'discord.js';
import { Store } from '../src/store.js';
import { BoardService } from '../src/board-service.js';
import { DiscordAdapter } from '../src/discord.js';
import type { Config } from '../src/config.js';

type PlanReply = {
  content: string;
  custom_id: string;
  files: Array<{ attachment: { toString(): string } }>;
  components: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }>;
};
const button = (r: PlanReply): string => r.components[0]!.toJSON().components[0]!.custom_id;

function fixture() {
  let writable = true;
  const access = async (_owner:string,_channel:string,mode:'read'|'write') => mode === 'read' || writable;
  const dir = mkdtempSync(join(tmpdir(),'board-plan-'));
  const db = join(dir,'db.sqlite');
  const file = join(dir,'plan.json');
  let store = new Store(db);
  let service = new BoardService({ store,forum: 'forum',flush: () => {},config: undefined,discordAccess: access });
  service.listen(dir);
  const run = boardCommands(dir);
  return { get store() { return store; }, get service() { return service; }, run, setWritable(value:boolean) { writable = value; },
    save(value: unknown) { writeFileSync(file,JSON.stringify(value)); },
    apply: (key: string, ...args: string[]) => run('plan',key,'--file',file,...args),
    async restart(rebuild = false) {
      await service.close();
      if (rebuild) { store.db.query('DELETE FROM board_tasks').run(); store.db.query('DELETE FROM board_needs').run(); }
      store.close(); store = new Store(db); service = new BoardService({ store,forum: 'forum',flush: () => {},config: undefined,discordAccess: access }); service.listen(dir);
    },
    async close() { await service.close(); store.close(); rmSync(dir,{recursive:true,force:true}); }
  };
}
test('forward references and existing prerequisites import atomically and a lost response is recoverable, scoped by actor', async () => {
  const f = fixture();
  try {
    const existing = await f.run('create','Existing checkpoint');
    f.save([{ key:'verify',text:'Verify',needs:['implement',{id:existing.id}] },{ key:'implement',text:'Implement' }]);
    const [first, second] = await Promise.all([f.apply('release'),f.apply('release')]);
    expect(second).toEqual(first);
    expect(first.tasks.map((t: { key: string }) => t.key)).toEqual(['verify','implement']);
    const [verify,implement] = first.tasks;
    expect(await f.run('show',verify.id)).toMatchObject({ state:'waiting',needs:[implement.id,existing.id] });
    const sequence = f.service.tasks.lastSequence();
    await f.restart(true);
    expect(await f.run('plan-status','release')).toEqual(first);
    expect(await f.apply('release')).toEqual(first);
    expect(f.service.tasks.lastSequence()).toBe(sequence);
    await expect(f.run('plan-status','release','--profile','other')).rejects.toThrow('No plan receipt');
    f.save([{text:'one'},{text:'wrong prerequisite',needs:[{id:'missing'}]}]);
    await expect(f.apply('bad')).rejects.toThrow('Unknown board task');
    await expect(f.run('plan-status','bad')).rejects.toThrow('No plan receipt');
    f.save([{key:'a',text:'A',needs:['b']},{key:'b',text:'B',needs:['a']}]);
    await expect(f.apply('cycle')).rejects.toThrow('cycle');
    f.save([{text:'A',need:['B']}]);
    await expect(f.apply('typo')).rejects.toThrow('unsupported fields');
    expect(f.service.tasks.lastSequence()).toBe(sequence);
    f.save([{text:'replacement'}]);
    await expect(f.apply('release')).rejects.toThrow('completed plan');
    expect((await f.apply('release','--profile','other')).tasks).toHaveLength(1);
    expect(f.store.outgoing()).toHaveLength(0);
  } finally { await f.close(); }
});
test('plan receipts keep declared positions and distinguish a local key from an existing task with the same ID', async () => {
  const f = fixture();
  try {
    const existing = f.service.act('local:1+owner', 'seed', { action: 'create', text: 'Existing', needs: [] });
    const actor = 'local:1+owner'; const name = 'ties';
    const receipt = await f.service.plans.apply(actor, name, [
      { text: ' Both ', needs: [existing.id, { key: existing.id }, { id: existing.id }] },
      { text: 'Sibling', needs: [existing.id] }, { key: existing.id, text: 'First ready' }, { text: 'Second ready' }
    ]);
    const saved = f.store.db.query<{ position: number; spec: string }, string[]>(
      'SELECT position,spec FROM board_plan_items WHERE actor=? AND name=? ORDER BY rowid'
    ).all(actor, name);
    expect(saved.map(row => row.position)).toEqual([2, 3, 0, 1]);
    expect(receipt.tasks.map(task => task.position)).toEqual([1, 2, 3, 4]);
    expect(saved[2]!.spec).toBe(JSON.stringify({ text: 'Both', needs: [{ key: existing.id }, { key: existing.id }, { id: existing.id }] }));
    expect(f.service.tasks.get(receipt.tasks[0]!.id).needs).toEqual([receipt.tasks[2]!.id, existing.id]);
  } finally { await f.close(); }
});
test('resuming a failed second batch preserves claimed work and rejects changes to committed tasks or a finished plan', async () => {
  const f = fixture();
  try {
    const plan = Array.from({length:100},(_,i) => ({key:'step-'+i,text:'Work '+i+' '+'.'.repeat(400),needs:[] as string[]}));
    plan.push({key:'last',text:'Last step',needs:['step-99','missing']});
    f.save(plan);
    await expect(f.apply('large')).rejects.toThrow('100 tasks already committed');
    const before = await f.run('plan-status','large');
    expect(before.complete).toBe(false);
    expect(before.tasks).toHaveLength(100);
    const active = await f.run('claim',before.tasks[0].id,'--profile','other');
    await f.restart();
    f.save(plan.map((step,i) => i === 3 ? {...step,text:'changed after the claim'} : step));
    await expect(f.apply('large')).rejects.toThrow('Previously committed');
    plan[100]!.needs = ['step-99'];
    f.save(plan);
    const final = await f.apply('large');
    expect(final.tasks.slice(0,100)).toEqual(before.tasks);
    expect(final.tasks).toHaveLength(101);
    expect(await f.run('show',final.tasks[100].id)).toMatchObject({state:'waiting',needs:[final.tasks[99].id]});
    expect(await f.run('show',before.tasks[0].id)).toEqual(active);
    f.save([...plan,{text:'new step'}]);
    await expect(f.apply('large')).rejects.toThrow('completed plan');
    expect((await f.run('plan-status','large')).tasks).toHaveLength(101);
  } finally { await f.close(); }
});
test('changing prerequisites validates owner, revision, graph and lease, preserves holds and wakes eligible workers', async () => {
  const f = fixture();
  try {
    const create = (title: string,...needs: string[]) => f.run('create',title,...needs);
    const a = await create('A'); const b = await create('B',a.id); const c = await create('C',b.id);
    const sequence = f.service.tasks.lastSequence();
    await expect(f.run('needs',a.id,c.id)).rejects.toThrow('cycle');
    await expect(f.run('needs',b.id,b.id)).rejects.toThrow('cycle');
    await expect(f.run('needs',b.id,'--profile','other')).rejects.toThrow('creator');
    expect(f.service.tasks.lastSequence()).toBe(sequence);
    await f.run('claim',a.id);
    await expect(f.run('needs',a.id,b.id)).rejects.toThrow('claimed');
    const held = await f.run('ask',a.id,'1','Does anyone own this?');
    const d = await create('D');
    const change = await f.run('needs',a.id,d.id,'--version','0');
    expect(change).toMatchObject({state:'blocked',question:held.question,needs:[d.id]});
    expect(change.needsRevision).toBeGreaterThan(0);
    expect(await f.run('needs',a.id,d.id)).toEqual(change);
    await expect(f.run('needs',a.id,'--version','0')).rejects.toThrow('Prerequisites changed');
    await f.restart(true);
    expect((await f.run('unblock',a.id,'1')).state).toBe('waiting');
    await f.run('claim',d.id);
    const wait = f.run('claim','--ready','--wait','--profile','waiter','--from',a.owner);
    const ready = await f.run('needs',b.id);
    expect(ready.state).toBe('ready');
    const claimed = await wait;
    expect(claimed.id).toBe(b.id);
    await f.run('complete',d.id,'1');
    expect((await f.run('show',a.id)).state).toBe('ready');
    expect((await f.run('show',c.id)).state).toBe('waiting');
    await f.run('complete',b.id,String(claimed.epoch),'accepted','--profile','waiter');
    expect((await f.run('show',c.id)).state).toBe('ready');
    await expect(f.run('needs',b.id)).rejects.toThrow('completed');
  } finally { await f.close(); }
});
test('two Discord devices preview, correct, apply and inspect a plan through the task command with one shared receipt', async () => {
  const f = fixture();
  const partialConfig: Partial<Config> = {guildId:'guild',boardForumId:'forum',allowedUserIds:['alice','bob']};
  const config = partialConfig as Config;
  const url = 'https://cdn.discordapp.com/attachments/12/34/plan.json';
  let discord = new DiscordAdapter(config,f.store,f.service);
  const channel = {id:'89',guildId:'guild',isThread:() => true,parentId:'forum',parent:{type:ChannelType.GuildForum,guildId:'guild'}};
  let next = 100;
  const act = async (cmd: string, opt: { user?:string; custom?:string; fields?:string; key?:string; position?:number; channel?:typeof channel } = {}) => {
    const current = opt.channel ?? channel;
    let response: PlanReply | undefined;
    const data = {deferred:false,commandName:'diswarm',channelId:current.id,channel:current,guildId:'guild',id:String(++next),user:{id:opt.user ?? 'alice'},
      isChatInputCommand:()=>!opt.custom,isButton:()=>Boolean(opt.custom && opt.fields === undefined),isModalSubmit:()=>opt.fields !== undefined,
      customId:opt.custom,options:{getSubcommandGroup:()=>'task',getSubcommand:()=>cmd,getString:()=>opt.key??null,getInteger:()=>opt.position??null,
        getAttachment:()=>({name:'plan.json',size:100,url,contentType:'application/json'})},fields:{getTextInputValue:()=>opt.fields},
      deferReply:async()=>{data.deferred=true;},deferUpdate:async()=>{data.deferred=true;},
      editReply:async(v:PlanReply)=>{response=v;},reply:async(v:PlanReply)=>{response=v;},followUp:async(v:PlanReply)=>{response=v;},showModal:async(v:{toJSON():PlanReply})=>{response=v.toJSON();}};
    await discord['interact'](data as unknown as Interaction);
    return response!;
  };
  const document = [{key:'review',text:'First preview',needs:['build']},{key:'build',text:'Build',needs:[]}];
  const realFetch = globalThis.fetch;
  const fetcher = spyOn(globalThis,'fetch').mockImplementation(((input:string|URL|Request,init?:RequestInit) => input === url ?
    Promise.resolve(new Response(JSON.stringify(document))) : realFetch(input,init)) as typeof fetch);
  try {
    const origin = f.service.act('discord:alice','open',{action:'create',text:'Planning',needs:[],recordAfter:'90',channel:channel.id});
    const first = await act('plan');
    expect(first.content).toContain('2 tasks owned by discord:alice');
    expect(first.content).toContain('needs build');
    const key = button(first).split(':')[3]!;
    expect((await f.run('list')).length).toBe(1);
    expect((await act('',{custom:button(first),user:'bob'})).content).toContain('unavailable');
    document[0]!.text = 'Revised preview';
    const second = await act('plan',{key});
    expect((await act('',{custom:button(first)})).content).toContain('out of date');
    await f.restart(); discord = new DiscordAdapter(config,f.store,f.service);
    f.setWritable(false);
    expect((await act('',{custom:button(second)})).content).toContain('permission');
    expect((await f.run('list')).length).toBe(1);
    f.setWritable(true);
    const replies = await Promise.all([act('',{custom:button(second)}),act('',{custom:button(second)})]);
    expect(replies[0].content).toBe(replies[1].content);
    const history = await f.run('history',origin.id);
    const summary = history.filter((e:{type:string})=>e.type==='message.replied');
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({actor:'discord:alice'});
    expect(f.store.outgoing().filter(m=>JSON.parse(m.payload).boardTask?.entry===summary[0].seq)).toHaveLength(1);
    const out = JSON.parse(f.store.outgoing().find(m=>JSON.parse(m.payload).boardTask?.entry===summary[0].seq)!.payload);
    expect(out.boardTask.plan).toMatchObject({owner:'alice',recordAfter:'90'});
    expect(out.boardTask.plan.marker).toBeTruthy();
    const receipt = await act('plan-status',{key,user:'bob'});
    const manifest = JSON.parse(receipt.files[0]!.attachment.toString());
    expect(manifest[0]).toMatchObject({key:'review',state:'waiting',needs:[manifest[1].id]});
    const task = f.service.act('discord:alice','link',{action:'link',id:manifest[0].id,channel:'98',recordAfter:'300'});
    expect((await act('plan-status',{key,position:1,user:'bob'})).content).toContain('/guild/98');
    const field = await act('needs');
    expect((await act('',{custom:field.custom_id,fields:task.id})).content).toContain('1 prerequisites');
    expect((await act('',{custom:field.custom_id,fields:''})).content).toContain('Prerequisites changed');
    expect((await act('needs',{user:'bob'})).content).toContain('creator');
    f.service.unlink(channel.id);
    f.service.act('discord:alice','re-adopt',{action:'link',id:origin.id,channel:channel.id,recordAfter:'999'});
    expect((await act('plan-status',{key})).content).toContain('no longer recording');
    expect((await act('',{custom:button(second)})).content).toContain('no longer recording');
    for (const table of ['inputs','bindings','approvals'])
      {expect(f.store.db.query('SELECT COUNT(*) AS n FROM '+table).get()).toEqual({n:0});}
  } finally { fetcher.mockRestore(); await f.close(); }
});
test('two importing clients converge across a forward reference spanning several transactions', async () => {
  const f = fixture();
  try {
    const steps = Array.from({length:301},(_,i) => ({key:'s'+i,text:'Step '+i,needs:i<300?['s'+(i+1)]:[]}));
    f.save(steps);
    const [one,two] = await Promise.all([f.apply('chain'),f.apply('chain')]);
    expect(one).toEqual(two);
    expect(new Set(one.tasks.map((t:{id:string})=>t.id)).size).toBe(301);
    for (const i of [0,99,100,199,200,299]) {
      expect(await f.run('show',one.tasks[i].id)).toMatchObject({state:'waiting',needs:[one.tasks[i+1].id]});
    }
    const tail = await f.run('claim','--ready');
    expect(tail.id).toBe(one.tasks[300].id);
    await f.run('complete',tail.id,String(tail.epoch));
    expect((await f.run('claim','--ready')).id).toBe(one.tasks[299].id);
    const sequence = f.service.tasks.lastSequence();
    steps[300]!.needs=['s0'];
    f.save(steps);
    await expect(f.apply('bad-chain')).rejects.toThrow('cycle');
    expect(f.service.tasks.lastSequence()).toBe(sequence);
  } finally { await f.close(); }
});
