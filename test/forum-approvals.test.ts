import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { MessageFlags } from 'discord.js';
import { Bridge } from '../src/bridge.js';
import { DiscordAdapter } from '../src/discord.js';
import { Store } from '../src/store.js';
import { storedApproval } from '../src/types.js';
import type { RequestId, RpcFailure, ServerRequest } from '../src/types.js';
import { forum, guild, owner, other as post } from './fixtures/forum.js';
import { buttonId, gateway, member, press } from './fixtures/forum-session.js';

const threadId = 'local', cwd = '/work';
const permissions = { network: { enabled: true } };

async function wait<T>(read: () => T | undefined) {
  const end = Date.now() + 2500;
  while (Date.now() < end) {
    const value = read();
    if (value) return value;
    await Bun.sleep(3);
  }
  throw Error('Missing Discord or harness receipt');
}

async function session() {
  const store = new Store(':memory:');
  const config = { sessionForumId: forum, guildId: guild, channelId: 'parent', allowedUserIds: [owner, member],
    approverUserIds: [owner], stateDir: '/unused', projectRoots: [cwd], socketPath: '/unused', autoDiscover: false };
  const responses: { id: RequestId; result?: unknown; error?: RpcFailure }[] = [];
  const codex = Object.assign(new EventEmitter(), {
    connected: false, epoch: 'one',
    async request(method: string): Promise<never> { throw Error('Unexpected call ' + method); },
    async respond(id: RequestId, result: unknown, error?: RpcFailure) { responses.push({ id, result, error }); }
  });
  const adapter = new DiscordAdapter(config, store);
  const bridge = new Bridge(config, codex, store, adapter, () => {});
  const chat = gateway(adapter);
  adapter.connect(bridge);
  bridge.start();
  codex.connected = true;
  await bridge.bindSession('codex', { id: threadId, cwd, name: 'Phone' });
  const click = (id: string, options?: Parameters<typeof press>[2]) => press(adapter, id, options);
  const ask = async (id: string, method: string, params: ServerRequest['params']) => {
    codex.emit('serverRequest', { id, method, params: { threadId, ...params } });
    return wait(() => {
      const prompt = store.pendingApprovals().find(a => storedApproval(a).id === id);
      if (!prompt || prompt.reviewDelivery === 'pending') return undefined;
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

for (const example of cases) test('the forum handles ' + example.method + ' through ' + example.label, async () => {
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
});

test('two approver taps race, a replay cannot approve a second prompt, and a reconnect retires the old card', async () => {
  await using f = await session();
  const method = 'item/commandExecution/requestApproval', params = { command: 'pwd', cwd };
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
  f.codex.respond = async () => { throw Error('Transport detail for the approver'); };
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
