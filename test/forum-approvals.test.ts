import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { MessageFlags } from 'discord.js';
import { Bridge } from '../src/bridge.js';
import { DiscordAdapter } from '../src/discord.js';
import { Store } from '../src/store.js';
import { storedApproval } from '../src/types.js';
import { turnDelivery } from '../src/render.js';
import type { Item, RequestId, RpcFailure, ServerRequest, Turn } from '../src/types.js';
import { forum, guild, owner, other as post } from './fixtures/forum.js';
import { buttonId, gateway, member, press } from './fixtures/forum-session.js';

const threadId = 'local'; const cwd = '/work';
const permissions = { network: { enabled: true } };

async function wait<T>(read: () => T | undefined) {
  const end = Date.now() + 2500;
  while (Date.now() < end) {
    const value = read();
    if (value) return value;
    await Bun.sleep(3);
  }
  throw new Error('Missing Discord or harness receipt');
}

async function session() {
  const store = new Store(':memory:');
  const config = { sessionForumId: forum, guildId: guild, channelId: 'parent', allowedUserIds: [owner, member],
    approverUserIds: [owner], stateDir: '/unused', projectRoots: [cwd], socketPath: '/unused', autoDiscover: false };
  const responses: Array<{ id: RequestId; result?: unknown; error?: RpcFailure }> = [];
  const codex = Object.assign(new EventEmitter(), {
    connected: false, epoch: 'one',
    async request(method: string): Promise<never> { throw new Error('Unexpected call ' + method); },
    async respond(id: RequestId, result: unknown, error?: RpcFailure) { responses.push({ id, result, error }); }
  });
  const adapter = new DiscordAdapter(config, store);
  const bridge = new Bridge({ config, codex, store, chat: adapter, log: () => {} });
  const chat = gateway(adapter);
  adapter.connect(bridge);
  bridge.start();
  codex.connected = true;
  await bridge.bindSession('codex', { id: threadId, cwd, name: 'Phone' });
  const click = (id: string, options?: Parameters<typeof press>[2]) => press(adapter, id, options);
  const ask = async (id: string, method: string, params: ServerRequest['params'], previous?: string) => {
    codex.emit('serverRequest', { id, method, params: { threadId, ...params } });
    return wait(() => {
      const prompt = store.pendingApprovals().find(a => storedApproval(a).id === id);
      if (!prompt || prompt.token === previous || prompt.reviewDelivery === 'pending') return undefined;
      const card = [...chat.cards].find(([, body]) => body.includes(prompt.token));
      return card ? { message: card[0], body: card[1], token: prompt.token } : undefined;
    });
  };
  return { store, codex, chat, bridge, click, ask, responses,
    async [Symbol.asyncDispose]() { await adapter.close(); await bridge.stop(); store.close(); } };
}

type Tap = ReturnType<typeof press>;
async function privateReply(tap: Tap) {
  const reply = await wait(() => tap.messages[0]);
  expect((reply.flags ?? 0) & MessageFlags.Ephemeral).toBe(MessageFlags.Ephemeral);
  return reply;
}

const cases = [
  { method: 'item/commandExecution/requestApproval', params: { command: 'pwd', cwd }, label: 'Approve once', expected: { decision: 'accept' } },
  { method: 'item/commandExecution/requestApproval', params: { kind: 'writeStdin', command: 'y\n' }, label: 'Send input once', expected: { decision: 'accept' } },
  { method: 'item/fileChange/requestApproval', params: { discordexDiff: 'fix.ts\n+return true;' }, label: 'Decline', expected: { decision: 'decline' } },
  { method: 'item/permissions/requestApproval', params: { permissions }, label: 'Allow for this turn', expected: { permissions, scope: 'turn' } },
  { method: 'execCommandApproval', params: { conversationId: threadId, command: ['pwd'] }, label: 'Approve once', private: true, expected: { decision: 'approved' } },
  { method: 'applyPatchApproval', params: { conversationId: threadId, fileChanges: { note: { add: 'A' } } }, label: 'Cancel turn', private: true, expected: { decision: 'abort' } },
  { method: 'mcpServer/elicitation/request', params: { mode: 'url', url: 'https://example.com/' }, label: 'Decline request', private: true,
    expected: { action: 'decline', content: null, _meta: null } }
];

for (const example of cases) {test('the forum handles ' + example.method + ' through ' + example.label, async () => {
  await using f = await session();
  const a = await f.ask('a', example.method, example.params);
  const buttons = example.private ? JSON.stringify((await privateReply(f.click(buttonId(a.body, 'Review privately')))).components) : a.body;
  const id = buttonId(buttons, example.label);
  const tap = f.click(id);
  await wait(() => f.responses[0]);
  expect(f.responses).toEqual([{ id: 'a', result: example.expected, error: undefined }]);
  expect(f.store.db.query('SELECT interaction,actor FROM discord_approval_decisions WHERE token=?').all(a.token))
    .toEqual([{ interaction: tap.id, actor: owner }]);
  await privateReply(f.click(id, { id: tap.id }));
  expect(f.responses).toHaveLength(1);
  expect(f.store.byChannel(post)?.threadId).toBe(threadId);
});}

test('two approver taps race, a replay cannot approve a second prompt, and a reconnect retires the old card', async () => {
  await using f = await session();
  const method = 'item/commandExecution/requestApproval'; const params = { command: 'pwd', cwd };
  const a = await f.ask('a', method, params);
  const first = f.click(buttonId(a.body, 'Decline'));
  const late = f.click(buttonId(a.body, 'Approve once'));
  expect(JSON.stringify(await privateReply(late))).toContain('no longer active');
  const b = await f.ask('b', method, params);
  const button = buttonId(b.body, 'Approve once');
  await privateReply(f.click(button, { id: first.id }));
  expect(f.store.approval(b.token)?.state).toBe('pending');
  f.codex.connected = false;
  f.codex.emit('disconnected');
  expect(f.store.approval(b.token)?.state).toBe('expired');
  f.codex.epoch = 'two';
  f.codex.connected = true;
  const fresh = await f.ask('b', method, params);
  expect(fresh.token).not.toBe(b.token);
  await privateReply(f.click(button));
  f.click(buttonId(fresh.body, 'Approve once'));
  await wait(() => f.responses[1]);
  expect(f.responses.map(m => m.result)).toEqual([{ decision: 'decline' }, { decision: 'accept' }]);
});

test('a private multi-page form stays with the approver through the last phone submission', async () => {
  await using f = await session();
  const questions = Array.from({ length: 6 }, (_, i) => ({ id: String(i), question: 'private-' + i, isSecret: true }));
  const a = await f.ask('form', 'item/tool/requestUserInput', { questions });
  expect(a.body).not.toContain('private-');
  const open = buttonId(a.body, 'Review privately');
  expect((await privateReply(f.click(open, { actor: member }))).content).toContain('approver');
  const review = await privateReply(f.click(open));
  const answer = buttonId(JSON.stringify(review.components), 'Answer privately');
  const opened = f.click(answer);
  const modal = await wait(() => opened.modal);
  const first = f.click(modal, { fields: ['A', 'B', 'C', 'D', 'E'] });
  const next = buttonId(JSON.stringify((await wait(() => first.messages[0])).components), 'Continue answering');
  const second = f.click(next);
  const last = await wait(() => second.modal);
  await privateReply(f.click(last, { fields: ['wrong'], channel: 'parent' }));
  expect(f.responses).toHaveLength(0);
  f.click(last, { fields: ['secret-value'] });
  await wait(() => f.responses[0]);
  expect(f.responses[0]?.result).toEqual({ answers: Object.fromEntries(['A','B','C','D','E','secret-value'].map((v,i) => [i, { answers: [v] }])) });
  await f.bridge.flush();
  expect([...f.chat.cards.values()].join()).not.toMatch(/private-|secret-value/);
});

test('a lost daemon acknowledgement leaves the shared status visible and the diagnostic private', async () => {
  await using f = await session();
  const issue = () => f.ask('same', 'item/commandExecution/requestApproval', { command: 'pwd', cwd });
  const a = await issue();
  const send = f.codex.respond.bind(f.codex);
  f.codex.respond = async () => { throw new Error('Transport detail for the approver'); };
  const attempt = f.click(buttonId(a.body, 'Approve once'));
  expect(JSON.stringify(await privateReply(attempt))).toContain('Transport detail for the approver');
  f.store.skipEditCooldowns();
  await f.bridge.flush();
  expect(f.chat.cards.get(a.message)).toContain('Response unconfirmed');
  expect(f.chat.cards.get(a.message)).not.toMatch(/Transport detail|custom_id/);
  f.codex.respond = send;
  const fresh = await issue();
  expect(fresh.message).toBe(a.message);
  await privateReply(f.click(buttonId(fresh.body, 'Approve once'), { id: attempt.id }));
  expect(f.responses).toHaveLength(0);
  f.click(buttonId(fresh.body, 'Decline'));
  expect((await wait(() => f.responses[0])).result).toEqual({ decision: 'decline' });
});

test('a new daemon request type can be rejected from the phone without an invented grant', async () => {
  await using f = await session();
  const a = await f.ask('new', 'future/requestApproval', { reason: 'Unrecognized operation' });
  expect(a.body).not.toContain('Approve once');
  const review = await privateReply(f.click(buttonId(a.body, 'Review privately')));
  const id = buttonId(JSON.stringify(review.components), 'Reject unsupported request');
  f.click(id, { privateSource: true });
  expect((await wait(() => f.responses[0])).error?.code).toBe(-32601);
  expect(f.responses[0]?.result).toBeUndefined();
});

test('a private provider form can be corrected after validation and submitted once from the forum', async () => {
  await using f = await session();
  const a = await f.ask('provider', 'mcpServer/elicitation/request', {
    serverName: 'fixture', mode: 'form', message: 'Choose a number', requestedSchema: {
      type: 'object', required: ['n'], properties: { n: { type: 'integer' } }, additionalProperties: false
    }
  });
  const review = await privateReply(f.click(buttonId(a.body, 'Review privately')));
  const form = buttonId(JSON.stringify(review.components), 'Fill in the form');
  const open = async () => { const tap = f.click(form, { privateSource: true }); return wait(() => tap.modal); };
  const invalid = f.click(await open(), { fields: ['{"n":"invalid"}'] });
  expect((await privateReply(invalid)).content).toContain('does not match');
  expect(f.responses).toHaveLength(0);
  const modal = await open();
  f.click(modal, { fields: ['{"n":7}'] });
  expect((await wait(() => f.responses[0])).result).toMatchObject({ action: 'accept', content: { n: 7 } });
  await privateReply(f.click(modal, { fields: ['{"n":8}'] }));
  expect(f.responses).toHaveLength(1);
});

const questionMethod = 'item/tool/requestUserInput';
const options = [{label:'First frame',description:'No motion'}, {label:'Full GIF'}];
const preview = {id:'preview',header:'Preview',question:'Which preview?',options};

test('the phone combines single choice, multiple choices and free text into one exact Codex answer', async()=>{
  await using f = await session();
  const questions = [preview, { ...preview, id:'alternates', multiSelect:true }, {id:'note',question:'Anything else?'}];
  const a = await f.ask('mixed',questionMethod,{questions});
  expect(a.body).not.toContain('undefined');
  const open = f.click(buttonId(a.body,'Choose'));
  const form = await wait(()=>open.form);
  expect(form.components).toMatchObject([
    { label:'Preview',description:'Which preview?',component:{custom_id:'0',min_values:1,max_values:1,
      options:[{value:'0',label:'First frame',description:'No motion'},{value:'1',label:'Full GIF'}]} },
    { component:{custom_id:'1',max_values:2} },
    { component:{custom_id:'2',required:true} }
  ]);
  const fields = [['0'],['1','0'],'Private note for the agent'];
  f.click(open.modal,{fields});
  expect((await wait(()=>f.responses[0])).result).toEqual({answers:{
    preview:{answers:['First frame']}, alternates:{answers:['Full GIF','First frame']}, note:{answers:[fields[2]]}
  }});
  await privateReply(f.click(open.modal,{fields}));
  expect(f.responses).toHaveLength(1);
  await f.bridge.flush();
  expect([...f.chat.cards.values()].join()).not.toContain('Private note');
});

test('a stale or forged menu cannot answer, and typing remains available', async()=>{
  await using f = await session();
  const a = await f.ask('change',questionMethod,{questions:[preview]});
  const choose = buttonId(a.body,'Choose');
  await privateReply(f.click(choose,{actor:member}));
  const open = f.click(choose);
  const modal = await wait(()=>open.modal || undefined);
  f.bridge.config.approverUserIds.push(member);
  await privateReply(f.click(modal,{actor:member,fields:[['0']]}));
  for (const invalid of [[],[''],['01'],['2'],['0','0'],['0','1']])
    {await privateReply(f.click(modal,{fields:[invalid]}));}
  await privateReply(f.click(modal+'x',{fields:[['0']]}));
  await privateReply(f.click(modal,{fields:[['0']],channel:'parent'}));
  expect(f.store.approval(a.token)?.state).toBe('pending');
  const b = await f.ask('change',questionMethod,{questions:[{...preview,options:options.toReversed()}]},a.token);
  expect(b.token).not.toBe(a.token);
  await privateReply(f.click(modal,{fields:[['0']]}));
  expect(f.responses).toHaveLength(0);
  const typed = f.click(buttonId(b.body,'Type answer'));
  await wait(()=>typed.modal || undefined);
  f.click(typed.modal,{fields:['Use a custom crop']});
  expect((await wait(()=>f.responses[0])).result).toEqual({answers:{preview:{answers:['Use a custom crop']}}});
});

test('secret, ambiguous and oversized choices do not expose a partial picker', async()=>{
  await using f = await session();
  const variants = [
    {...preview,isSecret:true},
    {...preview,options:[{label:'A'},{label:'A'}]},
    {...preview,options:[{label:'B'.repeat(101)}]},
    {...preview,options:Array.from({length:26},(_,i)=>({label:String(i)}))}
  ];
  for (const [id,q] of variants.entries()) {
    const a = await f.ask('fallback-'+id,questionMethod,{questions:[q]});
    expect(a.body).not.toContain('dx:choose:');
    await privateReply(f.click('dx:choose:'+a.token));
  }
  expect(f.responses).toHaveLength(0);
});

test('a 25-option menu keeps the original final label and blocks a copied form after a reconnect', async()=>{
  await using f = await session();
  const choices = Array.from({length:25},(_,i)=>({label:'⭐ '+i,description:i===24?'📎'.repeat(70):''}));
  const params = {questions:[{...preview,options:choices}]};
  const a = await f.ask('repeat',questionMethod,params);
  const open = f.click(buttonId(a.body,'Choose'));
  const modal = await wait(()=>open.modal || undefined);
  expect(JSON.stringify(open.form)).toContain('⭐ 24');
  f.codex.connected = false;
  f.codex.emit('disconnected');
  f.codex.epoch = 'two';
  f.codex.connected = true;
  const b = await f.ask('repeat',questionMethod,params,a.token);
  const fields = [['24']];
  await privateReply(f.click(modal,{fields}));
  expect(f.responses).toHaveLength(0);
  const next = f.click(buttonId(b.body,'Choose'));
  await wait(()=>next.modal || undefined);
  f.click(next.modal,{fields});
  expect((await wait(()=>f.responses[0])).result).toEqual({answers:{preview:{answers:['⭐ 24']}}});
});

test('a menu cannot submit a question whose required review file was not received', async()=>{
  await using f = await session();
  const a = await f.ask('attachment',questionMethod,{questions:[{...preview,question:'A'.repeat(4600)}]});
  expect(f.store.approval(a.token)?.reviewDelivery).toBe('unavailable');
  await privateReply(f.click('dx:choose:'+a.token));
  expect(f.store.approval(a.token)?.state).toBe('pending');
  expect(f.responses).toHaveLength(0);
});

const asyncItem = {
  id:'call', type:'agentMessage', phase:'final_answer', delivery:'async', text:'Preview?\n- Small\n- Large\nWhat else?',
  questions:[{title:'Preview?',options:['Small','Large']},{title:'What else?',options:null}]
};

async function questionSession() {
  const f = await session();
  const turn: Turn = {id:'q',status:'completed',itemsView:'full',items:[asyncItem]};
  const incoming = { latest:turn, pending:false, loseReceipt:false, cwd, source:'' };
  const sent: string[] = [];
  Object.assign(f.codex, {
    async request(method:string, params:{clientUserMessageId?:string}) {
      if (method === 'thread/turns/list') return {data:[incoming.latest]};
      if (method === 'thread/read') return {thread:{id:threadId,cwd:incoming.cwd,status:{type:'idle'},threadSource:incoming.source}};
      if (method === 'thread/queue/list') return {data:incoming.pending ? [{id:'queued',clientUserMessageId:sent[0]}] : []};
      if (method === 'thread/queue/add' && params.clientUserMessageId) {
        sent.push(params.clientUserMessageId);
        incoming.pending = true;
        if (incoming.loseReceipt) throw new Error('Lost queue receipt');
        return {queuedSubmission:{id:'queued'}};
      }
      if (method === 'thread/queue/start') return {turn:{id:'reply'}};
      throw new Error('Unexpected ' + method);
    }
  });
  f.codex.emit('notification',{method:'turn/completed',params:{threadId,turn}});
  await f.bridge.serial(async()=>{});
  await f.bridge.flush();
  const [message,body] = await wait(()=>f.chat.completed()[0]);
  const button = buttonId(body,'Reply to Codex');
  const open = async (actor = member) => {
    const tap = f.click(button,{message,actor});
    return wait(()=>tap.modal || undefined);
  };
  return {...f, open, message, button, sent, turn, incoming};
}

test('two members replying to an asynchronous question produce one attributed chat input and no approval',async()=>{
  await using f = await questionSession();
  const modal = await f.open(); const second = await f.open(owner);
  const {message} = f;
  const fields = [['1'],'Hide comments'];
  await privateReply(f.click(modal,{message,actor:owner,fields}));
  await privateReply(f.click(modal,{message,actor:member,fields:[['1'],'  ']}));
  await privateReply(f.click(modal,{message,actor:member,fields:[['0','1'],'Extra']}));
  expect(f.sent).toEqual([]);
  f.click(modal,{message,actor:member,fields});
  await privateReply(f.click(second,{message,actor:owner,fields}));
  await privateReply(f.click(modal,{message,actor:member,fields}));
  expect(f.sent).toEqual([message]);
  expect(f.store.input(message)).toMatchObject({state:'delivered',threadId,
    text:'[Discord: Tester; user ID: '+member+']\n1. Large\n2. Hide comments'});
  expect(f.responses).toHaveLength(0);
  expect(f.store.pendingApprovals()).toHaveLength(0);
  f.codex.emit('notification',{method:'turn/completed',params:{threadId,turn:f.turn}});
  await f.bridge.serial(async()=>{});
  f.store.skipEditCooldowns();
  await f.bridge.flush();
  expect(f.chat.cards.get(message)).not.toContain(f.button);
});

test('a Codex chat answer rechecks the post, session, project, worker, queue and latest turn after opening',async()=>{
  await using f = await questionSession();
  const modal = await f.open();
  const submission = {actor:member,message:f.message,fields:[['0'],'OK']};
  await privateReply(f.click(modal,{...submission,message:'other'}));
  await privateReply(f.click(modal,{...submission,channel:'parent'}));
  f.codex.connected = false;
  await privateReply(f.click(modal,submission));
  f.codex.connected = true;
  f.incoming.cwd = '/elsewhere';
  await privateReply(f.click(modal,submission));
  f.incoming.cwd = cwd;
  f.incoming.source = 'discordex-swarm/task';
  await privateReply(f.click(modal,submission));
  f.incoming.source = '';
  f.incoming.pending = true;
  await privateReply(f.click(modal,submission));
  f.incoming.pending = false;
  f.incoming.latest = {...f.turn,items:[{...asyncItem,questions:[{title:'Preview?',options:['Other']}] }]};
  await privateReply(f.click(modal,submission));
  f.incoming.latest = {...f.turn,id:'new'};
  await privateReply(f.click(modal,submission));
  expect(f.sent).toEqual([]);
  expect(f.store.inputs()).toHaveLength(0);
  f.codex.emit('notification',{method:'turn/started',params:{threadId,turn:{id:'new',status:'inProgress'}}});
  await f.bridge.serial(async()=>{});
  expect(f.store.turnState(threadId,'q')?.questionsClosed).toBe(true);
  await privateReply(f.click(f.button,{message:f.message}));
});

test('prose, moderated text, superseded questions and subagent output keep ordinary session cards',async()=>{
  await using f = await session();
  const binding = f.store.binding(threadId);
  if (!binding) throw new Error('Missing binding');
  const card = (items:Item[], parentThreadId:string|null=null) => turnDelivery({...binding,parentThreadId},
    {turn:{id:'t',status:'completed',items},completedItemIds:items.map(i=>i.id),lastItemId:null});
  const plain = {...asyncItem, id:'plain', delivery:null};
  for (const items of [[plain],[{...asyncItem,moderation:{moderated:true}}],[{...asyncItem,phase:'commentary'}],
    [{...asyncItem,questions:[{}]}],[{...asyncItem,questions:Array(6).fill(asyncItem.questions[0])}],[asyncItem,plain]]) {
    expect(card(items).buttons).toBeUndefined();
  }
  expect(card([asyncItem],'parent').buttons).toBeUndefined();
  expect(card([asyncItem]).buttons?.[0]?.label).toBe('Reply to Codex');
});

test('an asynchronous answer with a lost queue receipt recovers by source card after reconnect',async()=>{
  await using f = await questionSession();
  f.incoming.loseReceipt = true;
  const modal = await f.open();
  const submit = {message:f.message, actor:member, fields:[['0'],'Resume']};
  f.click(modal,submit);
  await wait(()=>f.store.input(f.message)?.state === 'unknown');
  f.codex.connected = false;
  f.codex.emit('disconnected');
  f.codex.epoch = 'next';
  f.codex.connected = true;
  const binding = f.store.binding(threadId);
  if (!binding) throw new Error('Missing binding');
  await f.bridge.serial(()=>f.bridge.codexSessions.drain(binding));
  expect(f.store.input(f.message)?.state).toBe('delivered');
  await privateReply(f.click(modal,submit));
  expect(f.sent).toEqual([f.message]);
});
