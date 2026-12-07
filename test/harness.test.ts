import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { Bridge } from '../src/bridge.js';
import { Store } from '../src/store.js';
import { claudeHarness } from '../src/harness.js';
import { harnessTool } from '../src/harness-tools.js';
import { listenConfiguredHarnesses, listenHarness, harnessSocketPath } from '../src/harness-socket.js';
import { SessionHarnesses, type SessionHarness } from '../src/session-harness.js';
import { configuredHarnesses, readHarnessConfig } from '../src/harness-config.js';
import type { Config } from '../src/config.js';
import type { CodexPort, ChatPort, Delivery } from '../src/types.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const id = '1d439724-174d-4b00-b748-3989d363c747';
test('an operator can enable an external adapter without Codex and reserve each socket for one named provider', () => {
  const owner = '100000000000000001';
  const ext = { id: 'local', name: 'Local session', ownerUserId: owner, images: false, permissions: true };
  const config = { codex: { enabled: false }, extensions: [ext] };
  expect(configuredHarnesses(readHarnessConfig(config, [owner], false))).toEqual([ext]);
  for (const id of ['codex', 'claude', '../escape']) {
    expect(() => readHarnessConfig({ ...config, extensions: [{ ...ext, id }] }, [owner], false)).toThrow();
  }
  expect(() => readHarnessConfig({ ...config, extensions: [ext, ext] }, [owner], false)).toThrow();
  expect(() => readHarnessConfig(config, [], false)).toThrow('owner');
  expect(() => readHarnessConfig(config, [owner], true)).toThrow('swarm');
});
const neverCodex = () => { throw Error('An extension session reached the Codex transport.'); };
async function host(autoDiscover = true, stateDir?: string, daemon?: CodexPort) {
  const dir = stateDir ?? await mkdtemp(join(tmpdir(), 'diswarm-harness #'));
  if (!stateDir) cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const config: Config = { stateDir: dir, guildId:'guild', channelId:'parent', projectRoots: [dir], allowedUserIds:['owner','other'],
    approverUserIds:['owner','other'], autoDiscover, socketPath:'/unused', harnesses:{ codex:{ enabled:!!daemon }, claude:{ownerUserId:'owner'} } };
  const deliveries: Delivery[] = [];
  const created: string[] = [];
  const chat: ChatPort = { createThread: async t => { created.push(t.id); return 'discord/' + t.id; }, checkThread: async () => {},
    send: async (_c,d) => { deliveries.push(d); return { id: String(deliveries.length), approvalReview:d.approvalReview }; },
    edit: async (_c,_id,d) => { deliveries.push(d); return { approvalReview:d.approvalReview }; } };
  const codex = daemon ?? Object.assign(new EventEmitter(), { epoch:'codex', connected:false, request:async()=>neverCodex(), respond:async()=>neverCodex() }) as CodexPort;
  const store = new Store(join(dir,'state.sqlite'));
  const bridge = new Bridge(config, codex, store, chat, () => {});
  bridge.start();
  let closing: Promise<void> | undefined;
  const stop = () => closing ??= bridge.stop().finally(() => store.close());
  cleanup.push(stop);
  return { dir, config, bridge, store, stop, deliveries, codex, created };
}
const messageNotification = z.object({ method: z.literal('notifications/claude/channel'), params: z.object({content:z.string(),meta:z.record(z.string(),z.string())}) });
const verdictNotification = z.object({ method:z.literal('notifications/claude/channel/permission'), params:z.object({request_id:z.string(),behavior:z.string()}) });

test('Claude stdio MCP, Unix socket, Discord inbox, scoped tools, and one-time permission verdicts', async () => {
  const h = await host();
  const stopSocket = await listenConfiguredHarnesses(h.bridge); cleanup.push(stopSocket);
  const path = harnessSocketPath(h.dir,'claude');
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  await expect(listenHarness(h.bridge, claudeHarness, 'owner')).rejects.toThrow('unique');
  const transport = new StdioClientTransport({ command:process.execPath,
    args:[join(import.meta.dir,'../src/cli.ts'),'harness','claude-channel',path], cwd:h.dir, env:{CLAUDE_CODE_SESSION_ID:id}, stderr:'inherit' });
  const client = new Client({name:'channel-fixture',version:'1'});
  cleanup.push(() => client.close());
  const registered = Promise.withResolvers<void>();
  const input = Promise.withResolvers<z.infer<typeof messageNotification>['params']>();
  const verdict = Promise.withResolvers<z.infer<typeof verdictNotification>['params']>();
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => registered.resolve());
  client.setNotificationHandler(messageNotification, msg => input.resolve(msg.params));
  client.setNotificationHandler(verdictNotification, msg => verdict.resolve(msg.params));
  await client.connect(transport); await registered.promise;
  expect(client.getServerCapabilities()?.experimental).toMatchObject({ 'claude/channel':{}, 'claude/channel/permission':{} });
  expect((await client.listTools()).tools.map(t=>t.name)).toEqual(['reply','read_image']);
  const binding = h.store.binding('claude/'+id)!;
  expect(binding.harness?.owner).toBe('owner');
  const send = (actor:string) => h.bridge.serial(()=>h.bridge.submit(binding.channelId,'101',actor,'Alice','Check the image', [{type:'image',url:'data:image/png;base64,YQ=='}]));
  await expect(send('other')).rejects.toThrow('owner');
  expect(await send('owner')).toBe('queued');
  expect(await send('owner')).toBe('duplicate');
  expect(await input.promise).toMatchObject({meta:{message_id:'101',image_count:'1'}});
  expect((await client.callTool({name:'read_image',arguments:{message_id:'101',index:0}})).content).toEqual([{type:'image',data:'YQ==',mimeType:'image/png'}]);
  expect((await client.callTool({name:'reply',arguments:{message_id:'wrong',text:'test'}})).isError).toBe(true);
  const respond = (text: string, phase?: 'progress' | 'final') =>
    client.callTool({ name: 'reply', arguments: { message_id: '101', text, phase } });
  const progress = () => respond('Checking the image.', 'progress');
  expect((await progress()).isError).toBeFalsy();
  await h.bridge.flush();
  const row = () => h.store.db.query<{message:string;revision:number},[]>(`SELECT message,revision FROM outbox WHERE key='harness-reply:101'`).get()!;
  const initial = row();
  expect(h.deliveries.at(-1)?.card?.footer).toBe('Claude Code · Working');
  expect((await client.callTool({name:'read_image',arguments:{message_id:'101',index:0}})).isError).toBeFalsy();
  const answer = () => respond('Confirmed.', 'final');
  expect((await answer()).isError).toBeFalsy();
  h.store.db.query("UPDATE outbox SET nextAttempt=0 WHERE key='harness-reply:101'").run();
  await h.bridge.flush();
  expect(row()).toEqual({ message: initial.message, revision: initial.revision + 1 });
  expect(h.deliveries.at(-1)?.card?.footer).toBe('Claude Code · Complete');
  expect((await client.callTool({name:'read_image',arguments:{message_id:'101',index:0}})).isError).toBe(true);
  expect((await answer()).isError).toBeFalsy();
  expect((await progress()).isError).toBeFalsy();
  expect((await respond('Late progress.', 'progress')).isError).toBeFalsy();
  await h.bridge.flush();
  expect(row().revision).toBe(initial.revision + 1);
  expect(h.deliveries.filter(d=>d.content==='Confirmed.')).toHaveLength(1);
  expect(h.store.input('101')!.state).toBe('delivered');
  await client.notification({method:'notifications/claude/channel/permission_request',params:{request_id:'abcde',tool_name:'Write',description:'Write the report',input_preview:'{"file_path":"report.md","content":"⋯ 4689 code points elided ⋯"}'}});
  // A subsequent tool request on this ordered transport is a barrier for the permission notification.
  await answer(); await h.bridge.flush();
  const approval = h.store.pendingApprovals()[0]!;
  expect(approval.reviewDelivery).toBe('ready');
  expect(h.deliveries.find(d=>d.approvalReview)?.content).toContain('report.md');
  expect(h.deliveries.find(d=>d.approvalReview)?.buttons?.map(b=>b.label)).toEqual(['Approve once','Decline']);
  const decide = (actor:string) => h.bridge.serial(()=>h.bridge.decide(approval.token,'accept',binding.channelId,actor,undefined,'click'));
  await expect(decide('other')).rejects.toThrow();
  await decide('owner'); expect(await verdict.promise).toEqual({request_id:'abcde',behavior:'allow'});
  await expect(decide('owner')).rejects.toThrow();
  await expect(h.bridge.showGoal(binding.channelId,'owner',{id:'42',edit:async()=>''})).rejects.toThrow('unavailable');
  expect((await h.bridge.usage(binding.channelId,'owner')).content).toContain('No usage reported yet');
},15000);

test('a pre-upgrade acknowledgment can be edited by an unphased client and replayed safely across restarts', async () => {
  const before = await host();
  const provider = { id: 'external', name: 'External', permissions: false, images: false };
  const peer = { send: async () => {} };
  before.bridge.harnesses.register(provider, 'owner');
  const original = await before.bridge.harnesses.connect(provider.id, id, before.dir, peer);
  const binding = before.store.binding(original.key)!;
  const key = 'harness-reply:123';
  const ack = 'Give me a bit.';
  await before.bridge.submit(binding.channelId, '123', 'owner', 'Alice', 'Please review');
  before.store.enqueue(key, binding.channelId, { content: ack });
  before.store.setMeta(key, new Bun.CryptoHasher('sha256').update(ack).digest('hex'));
  before.store.inputState('123', 'delivered');
  await before.bridge.flush();
  const read = (store: Store) => store.db.query<{ message:string; revision:number; payload:string },[string]>(
    'SELECT message,revision,payload FROM outbox WHERE key=?').get(key)!;
  const first = read(before.store);
  before.bridge.harnesses.reply(original, '123', ack);
  expect(read(before.store)).toEqual(first);
  before.bridge.harnesses.reply(original, '123', 'Checking one more thing.');
  await before.bridge.flush();
  await before.stop();

  const after = await host(true, before.dir);
  after.bridge.harnesses.register(provider, 'owner');
  const resumed = await after.bridge.harnesses.connect(provider.id, id, before.dir, peer);
  after.bridge.harnesses.reply(resumed, '123', 'The full review.');
  await after.bridge.flush();
  for (const retry of [ack, 'Checking one more thing.', 'The full review.']) after.bridge.harnesses.reply(resumed, '123', retry);
  await after.bridge.flush();
  const final = read(after.store);
  expect(final.message).toBe(first.message);
  expect(final.revision).toBe(first.revision + 2);
  expect(JSON.parse(final.payload)).toMatchObject({ content:'The full review.', card:{footer:'External · Reply'} });
});

test('duplicate native IDs are isolated by provider, including image reads, approvals and reconnect epochs', async () => {
  const h = await host();
  const reg = h.bridge.harnesses;
  reg.register(claudeHarness, 'owner');
  reg.register({ id:'text', name:'Text', images:false, permissions:false }, 'other');
  const inputs: Array<{ id:string; images:number; content:string }> = [];
  const decisions: string[] = [];
  const peer = { send: async (input:typeof inputs[number]) => { inputs.push(input); },
    decide: async (id:string) => { decisions.push(id); } };
  const a = await reg.connect('claude', id, h.dir, peer);
  const b = await reg.connect('text', id, h.dir, peer);
  const submit = (channel:string, message:string, user:string) => h.bridge.submit(channel, message, user, 'guest', 'look', [{type:'image',url:'data:image/png;base64,YQ=='}]);
  await submit(h.store.binding(a.key)!.channelId, 'first', 'owner');
  await submit(h.store.binding(b.key)!.channelId, 'second', 'other');
  expect(inputs.map(i => i.images)).toEqual([1, 0]);
  expect(() => reg.image(a, 'second', 0)).toThrow('not offered');
  expect(() => reg.reply(b, 'first', 'wrong project')).toThrow('not offered');
  const request = { requestId:'r1', tool:'Read', description:'Read', preview:'[REDACTED]' };
  reg.permission(a, request); reg.permission(a, request);
  expect(() => reg.permission(a, {...request, preview:'other'})).toThrow('reused');
  await h.bridge.flush();
  const approval = h.store.pendingApprovals()[0]!;
  const click = (token:string, action:string) => h.bridge.decide(token, action, h.store.binding(a.key)!.channelId, 'owner');
  reg.disconnect(a);
  const resumed = await reg.connect('claude', id, h.dir, peer);
  reg.permission(resumed, {...request, preview:''}); await h.bridge.flush();
  await expect(click(approval.token, 'accept')).rejects.toThrow();
  await expect(click(approval.token, 'decline')).rejects.toThrow();
  const blank = h.store.pendingApprovals()[0]!;
  expect(blank.reviewDelivery).toBe('unavailable');
  expect(h.deliveries.find(d=>d.approvalReview?.token===blank.token)?.buttons?.map(b=>b.label)).toEqual(['Approve once','Decline']);
  await click(blank.token, 'accept');
  expect(decisions).toEqual(['r1']);
});

test('another harness registers an extension, reconnects the existing binding and only drains unsent work', async () => {
  const h = await host(false);
  const tools = [harnessTool('echo', 'Echo a supplied label.', z.strictObject({label:z.string()}), (_ctx,{label})=>[{type:'text',text:label}])];
  const provider = { id:'example', name:'Example', permissions:false,images:false,tools };
  h.bridge.harnesses.register(provider,'owner');
  const offers:string[] = [];
  const peer = {send:async (i:{id:string})=>{offers.push(i.id);}, decide:async()=>neverCodex()};
  const connect = (b:Bridge, cwd=h.dir) => b.serial(()=>b.harnesses.connect('example',id,cwd,peer));
  const first = await connect(h.bridge);
  expect(h.store.bindings()).toBeEmpty();
  expect(await h.bridge.availableSessions('other')).toBeEmpty();
  const [thread] = await h.bridge.availableSessions('owner');
  await expect(h.bridge.linkSession(thread!.id,'other')).rejects.toThrow();
  const b = await h.bridge.linkSession(thread!.id,'owner');
  expect(h.bridge.harnesses.catalog(first).map(t=>t.name)).toEqual(['reply','echo']);
  expect(await h.bridge.harnesses.invoke(first,'echo',{label:'ok'})).toEqual([{type:'text',text:'ok'}]);
  await expect(h.bridge.harnesses.invoke(first,'echo',{label:3})).rejects.toThrow();
  await expect(connect(h.bridge)).rejects.toThrow('already');
  await expect(connect(h.bridge,'/tmp')).rejects.toThrow('projectRoots');
  await h.bridge.submit(b.channelId,'1','owner','one','do work');
  h.bridge.harnesses.disconnect(first);
  expect(h.store.input('1')!.state).toBe('unknown');
  await h.bridge.submit(b.channelId,'2','owner','one','next');
  expect(() => h.bridge.harnesses.reply(first,'1','stale')).toThrow();
  await h.stop();
  const after = await host(false,h.dir);
  after.bridge.harnesses.register(provider,'owner');
  const resumed = await connect(after.bridge);
  await after.bridge.harnesses.drain(after.store.binding(b.threadId)!);
  expect(offers).toEqual(['1','2']);
  expect(after.store.bindings()).toHaveLength(1);
  expect(() => after.bridge.harnesses.permission(resumed,{requestId:'123',description:'test',tool:'Read',preview:'{}'})).toThrow();
  after.bridge.harnesses.reply(resumed,'1','recovered');
  expect(after.store.input('1')!.state).toBe('delivered');
  await after.bridge.sync();
  expect(after.store.goalCard(b.threadId)).toBeNull();
});

test('Codex and Claude share the session commands, keep separate inboxes and survive independent disconnects', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'diswarm-dual-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const native = { id, cwd: dir, name:'Native', status:{type:'active'} };
  const queued: string[] = [];
  const daemon = Object.assign(new EventEmitter(), {
    connected: true, epoch: 'native-epoch',
    request: async (method: string, p: {threadId?: string; clientUserMessageId?: string}) => {
      if (p.threadId) expect(p.threadId).toBe(id);
      switch (method) {
        case 'thread/loaded/list': return {data:[id]};
        case 'thread/read': case 'thread/resume': return {thread:native};
        case 'thread/turns/list': case 'thread/queue/list': return {data:[]};
        case 'thread/queue/add': queued.push(p.clientUserMessageId!); return {queuedSubmission:{id:'inbox'}};
        default: throw Error('Unexpected native RPC ' + method);
      }
    },
    respond: async () => {},
  });
  const { bridge, store } = await host(false, dir, daemon as CodexPort);
  bridge.harnesses.register(claudeHarness, 'owner');
  const channelInputs: string[] = [];
  const session = await bridge.harnesses.connect('claude', id, dir, {
    send: async input => { channelInputs.push(input.id); }, decide: async () => {},
  });
  expect((await bridge.availableSessions('owner')).map(s => s.id)).toEqual([id, 'claude/' + id]);
  expect((await bridge.availableSessions('other')).map(s => s.id)).toEqual([id]);
  const codex = await bridge.linkSession('codex/' + id, 'other');
  expect((await bridge.linkSession(id, 'other')).channelId).toBe(codex.channelId);
  expect(codex.harness).toMatchObject({id:'codex', nativeId:id});
  const claude = await bridge.linkSession('claude/' + id, 'owner');
  await bridge.submit(claude.channelId, '1001', 'owner', 'Alice', 'channel input');
  await bridge.submit(codex.channelId, '1002', 'other', 'Bob', 'native input');
  expect(queued).toEqual(['1002']);
  expect(channelInputs).toEqual(['1001']);
  expect(bridge.runtimes.controls(codex, 'other')).toContain('/diswarm goal');
  expect(bridge.runtimes.controls(claude, 'owner')).not.toContain('/diswarm goal');
  bridge.harnesses.permission(session, {requestId:'r1', tool:'Read', description:'Review file', preview:'{}'});
  const approval = store.pendingApprovals()[0]!;
  daemon.connected = false;
  daemon.emit('disconnected');
  expect(bridge.approvalActive(claude, approval, 'owner')).toBe(true);
  expect(bridge.approvalActive(codex, approval, 'other')).toBe(false);
  expect((await bridge.availableSessions('owner')).map(s => s.id)).toEqual(['claude/' + id]);
  bridge.harnesses.disconnect(session);
  expect(bridge.approvalActive(claude, approval, 'owner')).toBe(false);
  expect(store.approval(approval.token)?.state).toBe('expired');
  expect(store.input('1002')?.state).toBe('queued');
  const legacy = {...codex};
  delete legacy.harness;
  store.saveBinding(legacy);
  expect(bridge.runtimes.require(legacy, 'other').id).toBe('codex');
});

test('a native extension publishes turn responses and adds stop and account usage through the common session controls', async () => {
  const {bridge, dir, store, created, deliveries} = await host(false);
  const calls: string[] = [];
  const unregister = bridge.runtimes.register({
    id:'example', name:'Example', owner:'owner',
    status: () => 'connected', list: () => [{id:'one', cwd:dir, status:{type:'idle'}}],
    link: nativeId => bridge.bindSession('example', {id:nativeId, cwd:dir}),
    drain: async b => {
      for (const input of store.readyInputs(b.threadId)) store.inputState(input.id, 'delivered');
    },
    start() { calls.push('start'); }, stop() { calls.push('closed'); },
    async stopTurn(b, r) { calls.push(b.threadId, r.actor); return 'Accepted'; },
    async usage() { return {content:this.name + ' usage'}; },
  });
  const [b, again] = await Promise.all([bridge.linkSession('example/one', 'owner'), bridge.linkSession('example/one', 'owner')]);
  expect(again.channelId).toBe(b.channelId);
  expect(created).toEqual(['example/one']);
  await expect(bridge.linkSession('example/one', 'other')).rejects.toThrow('unavailable');
  await expect(bridge.control(b.channelId, 'steer', 'wrong control', 'owner', 'Alice', 'one')).rejects.toThrow('unavailable');
  await expect(bridge.control(b.channelId, 'stop', undefined, 'other', 'Bob', 'two')).rejects.toThrow('owner');
  expect(await bridge.control(b.channelId, 'stop', undefined, 'owner', 'Alice', 'three')).toBe('Accepted');
  expect((await bridge.usage(b.channelId, 'owner')).content).toBe('Example usage');
  expect((await bridge.usage('parent', 'owner')).content).toBe('Example usage');
  expect((await bridge.submit(b.channelId, '4', 'owner', 'Alice', 'hi'))).toBe('delivered');
  const turn = { turnId: 'native-turn' };
  store.publishResponse(b, turn, { status: 'working', text: 'Reviewing.' });
  await bridge.flush();
  expect(deliveries.at(-1)?.card?.footer).toBe('Example · Working');
  store.publishResponse(b, turn, { status: 'complete', text: 'Review complete.', model: { name: 'native-model' } });
  store.publishResponse(b, turn, { status: 'working', text: 'Late activity.' });
  store.db.query('UPDATE outbox SET nextAttempt=0 WHERE key=?').run(`turn:${b.threadId}:${turn.turnId}`);
  await bridge.flush();
  expect(deliveries.at(-1)).toMatchObject({ content: 'Review complete.', card: { footer: 'Example · native-model · Complete' } });
  store.addInput('waiting', b.threadId, 'third-party work already accepted');
  store.inputState('waiting', 'queued');
  bridge.harnesses.register(claudeHarness, 'owner');
  expect(store.input('waiting')?.state).toBe('queued');
  unregister(); unregister();
  expect(calls).toEqual(['start', 'example/one', 'owner', 'closed']);
  await expect(bridge.submit(b.channelId, '5', 'owner', 'Alice', 'offline')).rejects.toThrow('disabled');
  expect(store.input('5')).toBeUndefined();
});

test('an adapter failure is isolated during discovery and a failed startup releases only acquired resources', async () => {
  const warnings: string[] = [], lifecycle: string[] = [];
  const registry = new SessionHarnesses(['owner'], session => session.cwd === '/work', msg => warnings.push(msg));
  const adapter = (id:string): SessionHarness => ({
    id, name:id, list:() => [{id:'one', cwd:'/work', status:{type:'idle'}}, {id:'outside', cwd:'/private', status:{type:'idle'}}],
    status:() => 'ready', link:async () => { throw Error('unused'); }, drain:async () => {},
    start:() => { lifecycle.push('start ' + id); }, stop:() => { lifecycle.push('stop ' + id); },
  });
  registry.register(adapter('healthy'));
  const remove = registry.register({...adapter('broken'), list:() => { throw Error('disconnected'); }, status:() => { throw Error('offline'); },
    start:() => { lifecycle.push('start broken'); throw Error('setup failed'); }});
  registry.register(adapter('last'));
  expect((await registry.list('owner')).map(s => s.id)).toEqual(['healthy/one', 'last/one']);
  expect(warnings).toHaveLength(1);
  expect(registry.status('owner')).toEqual(['healthy: ready', 'broken: status unavailable', 'last: ready']);
  expect(() => registry.start()).toThrow('setup failed');
  expect(lifecycle).toEqual(['start healthy', 'start broken', 'stop broken', 'stop healthy']);
  remove();
  registry.start(); registry.stop(); registry.stop();
  expect(lifecycle.slice(4)).toEqual(['start healthy', 'start last', 'stop last', 'stop healthy']);
});
