import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk';
import { Bridge } from '../src/bridge.js';
import { Store } from '../src/store.js';
import { ClaudeSdkSessions } from '../src/claude-sdk.js';
import { SessionHarnesses, type SessionHarness } from '../src/session-harness.js';
import type { Config } from '../src/config.js';
import type { CodexPort, ChatPort, Delivery } from '../src/types.js';
import { fakeSdk, until } from './claude-sdk-fixture.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).toReversed()) await close(); });
const id = '1d439724-174d-4b00-b748-3989d363c747';
const neverCodex = () => { throw new Error('A session of another harness reached the Codex transport.'); };

async function host(daemon?: CodexPort) {
  const dir = await mkdtemp(join(tmpdir(), 'diswarm-harness-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const config: Config = { stateDir: dir, guildId: 'guild', channelId: 'parent', sessionForumId: 'parent', projectRoots: [dir], allowedUserIds: ['owner', 'other'],
    approverUserIds: ['owner', 'other'], autoDiscover: false, socketPath: '/unused', harnesses: { codex: { enabled: !!daemon } } };
  const deliveries: Delivery[] = [];
  const created: string[] = [];
  const chat: ChatPort = { createThread: async t => { created.push(t.id); return 'discord/' + t.id; }, checkThread: async () => {},
    send: async (_c, d) => { deliveries.push(d); return { id: String(deliveries.length), approvalReview: d.approvalReview }; },
    edit: async (_c, _id, d) => { deliveries.push(d); return { approvalReview: d.approvalReview }; } };
  const codex = daemon ?? Object.assign(new EventEmitter(), { epoch: 'codex', connected: false, request: async () => neverCodex(), respond: async () => neverCodex() }) as CodexPort;
  const store = new Store(join(dir, 'state.sqlite'));
  const bridge = new Bridge({ config, codex, store, chat, log: () => {} });
  bridge.start();
  cleanup.push(() => bridge.stop().finally(() => store.close()));
  return { dir, bridge, store, deliveries, created };
}

test('Codex and Claude share the session commands, keep separate inboxes and survive independent disconnects', async () => {
  const queued: string[] = [];
  let dir = '';
  const daemon = Object.assign(new EventEmitter(), {
    connected: true, epoch: 'native-epoch',
    request: async (method: string, p: { threadId?: string; clientUserMessageId?: string }) => {
      if (p.threadId) expect(p.threadId).toBe(id);
      switch (method) {
        case 'thread/loaded/list': return { data: [id] };
        case 'thread/read': case 'thread/resume': return { thread: { id, cwd: dir, name: 'Native', status: { type: 'active' } } };
        case 'thread/turns/list': case 'thread/queue/list': return { data: [] };
        case 'thread/queue/add': queued.push(p.clientUserMessageId!); return { queuedSubmission: { id: 'inbox' } };
        default: throw new Error('Unexpected native RPC ' + method);
      }
    },
    respond: async () => {},
  });
  const h = await host(daemon as CodexPort);
  dir = h.dir;
  const { bridge, store } = h;
  const sdk = fakeSdk();
  // The same native ID under both harnesses names two different sessions.
  sdk.sessions.push({ sessionId: id, summary: 'Claude work', lastModified: 1, cwd: dir });
  const removeClaude = bridge.runtimes.register(new ClaudeSdkSessions(bridge, sdk.port, { ownerUserId: 'owner' }, () => {}));
  expect((await bridge.availableSessions('owner')).map(s => s.id)).toEqual([id, 'claude-sdk/' + id]);
  expect((await bridge.availableSessions('other')).map(s => s.id)).toEqual([id]);
  const codex = await bridge.linkSession('codex/' + id, 'other');
  expect((await bridge.linkSession(id, 'other')).channelId).toBe(codex.channelId);
  expect(codex.harness).toMatchObject({ id: 'codex', nativeId: id });
  const claude = await bridge.linkSession('claude-sdk/' + id, 'owner');
  expect(claude.channelId).not.toBe(codex.channelId);
  await bridge.serial(() => bridge.submit({ channelId: claude.channelId, id: '1001', userId: 'owner', name: 'Alice', text: 'Claude input' }));
  await bridge.serial(() => bridge.submit({ channelId: codex.channelId, id: '1002', userId: 'other', name: 'Bob', text: 'native input' }));
  expect(queued).toEqual(['1002']);
  const q = sdk.queries[0]!;
  await until(() => q.received.length === 1);
  await expect(bridge.submit({ channelId: claude.channelId, id: '1003', userId: 'other', name: 'Bob', text: 'not mine' })).rejects.toThrow('owner');

  const permission: unknown = { signal: new AbortController().signal, toolUseID: 'r1' };
  void (q.options.canUseTool as CanUseTool)('Read', { file_path: 'a.md' }, permission as Parameters<CanUseTool>[2]);
  await until(() => store.pendingApprovals().length === 1);
  const approval = store.pendingApprovals()[0]!;
  daemon.connected = false;
  daemon.emit('disconnected');
  expect(bridge.approvalActive(claude, approval, 'owner')).toBe(true);
  expect(bridge.approvalActive(codex, approval, 'other')).toBe(false);
  expect((await bridge.availableSessions('owner')).map(s => s.id)).toEqual(['claude-sdk/' + id]);
  removeClaude();
  expect(bridge.approvalActive(claude, approval, 'owner')).toBe(false);
  expect(store.approval(approval.token)?.state).toBe('expired');
  expect(store.input('1002')?.state).toBe('queued');
  // Bindings saved before harnesses were recorded belong to Codex.
  const legacy = { ...codex };
  delete legacy.harness;
  store.saveBinding(legacy);
  expect(bridge.runtimes.require(legacy, 'other').id).toBe('codex');
});

test('a registered runtime publishes turn responses and gets only the controls it implements', async () => {
  const { bridge, dir, store, created, deliveries } = await host();
  const calls: string[] = [];
  const unregister = bridge.runtimes.register({
    id: 'example', name: 'Example', owner: 'owner',
    status: () => 'connected', list: () => [{ id: 'one', cwd: dir, status: { type: 'idle' } }],
    link: nativeId => bridge.bindSession('example', { id: nativeId, cwd: dir }),
    drain: async b => {
      for (const input of store.readyInputs(b.threadId)) store.inputState(input.id, 'delivered');
    },
    start() { calls.push('start'); }, stop() { calls.push('closed'); },
    async stopTurn(b, r) { calls.push(b.threadId, r.actor); return 'Accepted'; },
    async usage() { return { content: this.name + ' usage' }; },
  });
  const [b, again] = await Promise.all([bridge.linkSession('example/one', 'owner'), bridge.linkSession('example/one', 'owner')]);
  expect(again.channelId).toBe(b.channelId);
  expect(created).toEqual(['example/one']);
  await expect(bridge.linkSession('example/one', 'other')).rejects.toThrow('unavailable');
  await expect(bridge.control({ channelId: b.channelId, action: 'steer', text: 'wrong control', userId: 'owner', name: 'Alice', interactionId: 'one' })).rejects.toThrow('unavailable');
  await expect(bridge.control({ channelId: b.channelId, action: 'stop', userId: 'other', name: 'Bob', interactionId: 'two' })).rejects.toThrow('owner');
  expect(await bridge.control({ channelId: b.channelId, action: 'stop', userId: 'owner', name: 'Alice', interactionId: 'three' })).toBe('Accepted');
  expect((await bridge.usage(b.channelId, 'owner')).content).toBe('Example usage');
  expect((await bridge.usage('parent', 'owner')).content).toBe('Example usage');
  expect((await bridge.submit({ channelId: b.channelId, id: '4', userId: 'owner', name: 'Alice', text: 'hi' }))).toBe('delivered');
  const turn = { turnId: 'native-turn' };
  store.publishResponse(b, turn, { status: 'working', text: 'Reviewing.' });
  await bridge.flush();
  expect(deliveries.at(-1)?.card?.footer).toBe('Example · Working');
  store.publishResponse(b, turn, { status: 'complete', text: 'Review complete.', model: { name: 'native-model' } });
  store.publishResponse(b, turn, { status: 'working', text: 'Late activity.' });
  store.db.query('UPDATE outbox SET nextAttempt=0 WHERE key=?').run(`turn:${b.threadId}:${turn.turnId}`);
  await bridge.flush();
  expect(deliveries.at(-1)).toMatchObject({ content: 'Review complete.', card: { footer: 'Example · native-model · Complete' } });
  unregister(); unregister();
  expect(calls).toEqual(['start', 'example/one', 'owner', 'closed']);
  await expect(bridge.submit({ channelId: b.channelId, id: '5', userId: 'owner', name: 'Alice', text: 'offline' })).rejects.toThrow('disabled');
  expect(store.input('5')).toBeUndefined();
});

test('a harness failure is isolated during discovery and a failed startup releases only acquired resources', async () => {
  const warnings: string[] = []; const lifecycle: string[] = [];
  const registry = new SessionHarnesses(['owner'], session => session.cwd === '/work', msg => warnings.push(msg));
  const adapter = (harnessId: string): SessionHarness => ({
    id: harnessId, name: harnessId, list: () => [{ id: 'one', cwd: '/work', status: { type: 'idle' } }, { id: 'outside', cwd: '/private', status: { type: 'idle' } }],
    status: () => 'ready', link: async () => { throw new Error('unused'); }, drain: async () => {},
    start: () => { lifecycle.push('start ' + harnessId); }, stop: () => { lifecycle.push('stop ' + harnessId); },
  });
  registry.register(adapter('healthy'));
  const remove = registry.register({ ...adapter('broken'), list: () => { throw new Error('disconnected'); }, status: () => { throw new Error('offline'); },
    start: () => { lifecycle.push('start broken'); throw new Error('setup failed'); } });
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

test('account usage shows every harness that reports one instead of refusing in the parent channel', async () => {
  const providers = new SessionHarnesses(['owner'], () => true, () => {});
  const base = { status: () => 'ok', list: () => [], link: async () => { throw new Error('unused'); }, drain: async () => {} };
  providers.register({ ...base, id: 'codex', name: 'Codex', usage: async () => ({ content: 'Weekly 65% left', card: { title: 'Codex usage', tone: 'info', footer: 'Host account' } }) });
  providers.register({ ...base, id: 'claude-sdk', name: 'Claude Code', owner: 'owner', usage: async () => ({ content: '5-hour 10% left', card: { title: 'Claude Code usage', tone: 'danger' } }) });
  const merged = await providers.accountUsage('owner');
  expect(merged.card).toMatchObject({ title: 'Account usage', tone: 'danger' });
  expect(merged.content).toBe('### Codex usage\nWeekly 65% left\n-# Host account\n\n### Claude Code usage\n5-hour 10% left');
  providers.register({ ...base, id: 'broken', name: 'Broken', usage: async () => { throw new Error('down'); } });
  expect((await providers.accountUsage('owner')).content).toContain('### Broken usage\nUsage is unavailable right now.');
});
