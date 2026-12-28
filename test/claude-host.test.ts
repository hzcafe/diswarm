import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanUseTool, PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import { Bridge } from '../src/bridge.js';
import { ClaudeSdkSessions, messageUuid } from '../src/claude-sdk.js';
import { QueryHost } from '../src/claude-host.js';
import { HostClient } from '../src/claude-host-client.js';
import { hostedPort } from '../src/claude-host-port.js';
import { claudeHostSocket } from '../src/claude-host-wire.js';
import { readHarnessConfig } from '../src/harness-config.js';
import { Store } from '../src/store.js';
import type { Config } from '../src/config.js';
import type { ChatPort, CodexPort, Delivery } from '../src/types.js';
import { fakeSdk, until } from './claude-sdk-fixture.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0).toReversed()) await close(); });
const sid = '0b4f3c2a-9d1e-4f6a-8b7c-5d4e3f2a1b0c';
const settings = { ownerUserId: 'owner', autoContinueAfterRestart: true, host: true };
const tool = (id: string, signal = new AbortController().signal) => ({ signal, toolUseID: id, requestId: 'r-' + id });

async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), 'diswarm-host-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function startHost(path: string) {
  const sdk = fakeSdk();
  const host = new QueryHost((prompt, options) => sdk.port.query(prompt, options, ''), () => {});
  await host.listen(path);
  cleanup.push(() => host.close());
  return { host, sdk };
}

/** A relay between the bridge and the host, so a test can cut the connection or point it at a fresh host. */
async function relay(path: string, target: () => string) {
  const sockets = new Set<Socket>();
  const server = createServer(inbound => {
    const outbound = createConnection(target());
    for (const s of [inbound, outbound]) { sockets.add(s); s.on('error', () => {}); s.on('close', () => { inbound.destroy(); outbound.destroy(); }); }
    inbound.pipe(outbound);
    outbound.pipe(inbound);
  });
  await new Promise<void>(resolve => server.listen(path, resolve));
  cleanup.push(() => new Promise<void>(resolve => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }));
  return { cut: () => { for (const s of sockets) s.destroy(); sockets.clear(); } };
}

async function bridgeOn(dir: string, socket: string) {
  const config: Config = { stateDir: dir, guildId: 'guild', channelId: 'parent', sessionForumId: 'parent', projectRoots: [dir], allowedUserIds: ['owner'],
    approverUserIds: ['owner'], autoDiscover: false, socketPath: '/unused', harnesses: { codex: { enabled: false } } };
  const chat: ChatPort = { createThread: async t => 'discord/' + t.id, checkThread: async () => {}, hasUserInputAfter: async () => false,
    send: async (_c, d) => ({ id: crypto.randomUUID(), approvalReview: d.approvalReview }), edit: async (_c, _id, d) => ({ approvalReview: d.approvalReview }) };
  const codex = Object.assign(new EventEmitter(), { epoch: 'codex', connected: false, request: async () => { throw new Error('Codex'); }, respond: async () => {} }) as CodexPort;
  const store = new Store(join(dir, 'state.sqlite'));
  const bridge = new Bridge({ config, codex, store, chat, log: () => {} });
  const local = fakeSdk();
  local.sessions.push({ sessionId: sid, summary: 'Refactor', lastModified: 1, cwd: dir });
  bridge.runtimes.register(new ClaudeSdkSessions(bridge, hostedPort(local.port, socket), settings, () => {}));
  bridge.start();
  let stopped = false;
  const stop = async () => { if (stopped) return; stopped = true; await bridge.stop(); };
  cleanup.push(() => store.close(), stop);
  const payload = (key: string) => {
    const row = store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key=?').get(key);
    return row ? JSON.parse(row.payload) as Delivery : undefined;
  };
  const submit = (channel: string, id: string, text: string) => bridge.serial(() => bridge.submit({ channelId: channel, id, userId: 'owner', name: 'Alice', text }));
  return { bridge, store, payload, submit, stop };
}

test('the host runs one query per key, relays only Diswarm’s controls, and keeps the running turn until its result is acked', async () => {
  const dir = await workspace();
  const path = claudeHostSocket(dir);
  const { host, sdk } = await startHost(path);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  const client = new HostClient(path, 2000);
  client.start();
  cleanup.push(() => client.stop());
  const seen: Array<{ method: string; params: Record<string, unknown> }> = [];
  client.subscribe('k', { notify: (method, params) => seen.push({ method, params }), reconnected: () => {} });
  expect(await client.request('open', { key: 'k', options: { cwd: dir } })).toEqual({ attached: false });
  expect(await client.request('open', { key: 'k', options: { cwd: dir } })).toEqual({ attached: true });
  expect(await client.request('list')).toEqual({ keys: ['k'] });
  const q = sdk.queries[0]!;
  expect(q.options.cwd).toBe(dir);
  const message = { type: 'user', parent_tool_use_id: null, uuid: 'u-1', message: { role: 'user', content: 'Hi' } };
  await client.request('send', { key: 'k', message });
  await client.request('send', { key: 'k', message });
  await until(() => q.received.length === 1);
  await client.request('call', { key: 'k', method: 'interrupt', args: [] });
  expect(q.calls).toContain('interrupt');
  expect(await client.request('call', { key: 'k', method: 'supportedModels', args: [] })).toHaveLength(3);
  await expect(client.request('call', { key: 'k', method: 'streamInput', args: [] })).rejects.toThrow('does not relay');
  await expect(client.request('send', { key: 'other', message })).rejects.toThrow('runs no query');

  q.emit({ type: 'assistant', message: { content: [] } });
  q.emit({ type: 'stream_event', event: {} });
  q.emit({ type: 'result', subtype: 'success', result: 'Done' });
  q.emit({ type: 'system', subtype: 'init' });
  await until(() => host.retained('k') === 3);
  expect(seen).toHaveLength(0);
  await client.request('attach', { key: 'k', after: 0 });
  expect(seen.map(s => s.params.seq)).toEqual([1, 3, 4]);
  await client.request('ack', { key: 'k', seq: 3 });
  expect(host.retained('k')).toBe(1);

  // A permission waits in the host for the bridge's answer, and is asked again on every attach.
  const verdict = (q.options.canUseTool as CanUseTool)('Write', { file_path: 'a.md' }, tool('t1'));
  await until(() => seen.some(s => s.method === 'callback'));
  const asked = seen.find(s => s.method === 'callback')!.params;
  expect(asked).toMatchObject({ key: 'k', kind: 'canUseTool', args: { tool: 'Write', input: { file_path: 'a.md' }, options: { toolUseID: 't1' } } });
  seen.length = 0;
  await client.request('attach', { key: 'k', after: 4 });
  expect(seen).toEqual([{ method: 'callback', params: asked }]);
  await client.request('answer', { key: 'k', id: asked.id, result: { behavior: 'allow', toolUseID: 't1' } });
  expect(await verdict).toEqual({ behavior: 'allow', toolUseID: 't1' } satisfies PermissionResult);
  // Claude Code withdrawing a request tells the bridge to drop it.
  const abort = new AbortController();
  const withdrawn = (q.options.canUseTool as CanUseTool)('Bash', { command: 'ls' }, tool('t2', abort.signal));
  await until(() => seen.filter(s => s.method === 'callback').length === 2);
  abort.abort();
  expect(await withdrawn).toMatchObject({ behavior: 'deny' });
  await until(() => seen.some(s => s.method === 'callbackAborted'));

  q.fail(new Error('process exited'));
  await until(() => seen.some(s => s.method === 'ended'));
  expect(seen.at(-1)).toEqual({ method: 'ended', params: { key: 'k', error: 'process exited' } });
  expect(await client.request('list')).toEqual({ keys: [] });
});

test('a hosted turn keeps running through a bridge restart, finishes on the same card, and a permission asked meanwhile is answered after', async () => {
  const dir = await workspace();
  const path = claudeHostSocket(dir);
  const { host, sdk } = await startHost(path);
  const first = await bridgeOn(dir, path);
  const binding = await first.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await first.submit(binding.channelId, '501', 'Build it');
  await until(() => sdk.queries[0]?.received.length === 1);
  const q = sdk.queries[0]!;
  expect(q.options).toMatchObject({ resume: sid, cwd: dir, systemPrompt: { type: 'preset', preset: 'claude_code' } });
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('501')] });
  await until(() => first.payload('harness-reply:501')?.content === 'Working…');

  await first.stop();
  expect(host.keys()).toEqual([binding.threadId]);
  expect(q.calls).not.toContain('close');
  expect(first.payload('harness-reply:501')?.content).toBe('Working…');

  // While no bridge is attached, Claude goes on and asks for a permission.
  q.emit({ type: 'assistant', parent_tool_use_id: null, user_message_uuids: [messageUuid('501')],
    message: { content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'make' } }] } });
  const verdict = (q.options.canUseTool as CanUseTool)('Write', { file_path: 'out.md', content: 'x' }, tool('w1'));

  const second = await bridgeOn(dir, path);
  await until(() => second.store.pendingApprovals().length === 1);
  expect(second.payload('harness-reply:501')?.content).toBe('Waiting for your response…');
  expect(second.store.getMeta('claude-sdk:running-turn:' + binding.threadId)).toContain('"inputId":"501"');
  expect(second.store.db.query('SELECT * FROM usage_continuations').all()).toEqual([]);
  await second.bridge.decide({ token: second.store.pendingApprovals()[0]!.token, action: 'accept', channelId: binding.channelId, userId: 'owner', interactionId: 'i1' });
  expect(await verdict).toEqual({ behavior: 'allow', toolUseID: 'w1' });
  expect(sdk.queries).toHaveLength(1);

  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Built.', user_message_uuids: [messageUuid('501')],
    usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, total_cost_usd: 0 });
  await until(() => second.payload('harness-reply:501')?.content === 'Built.');
  expect(second.payload('harness-reply:501')?.card?.footer).toBe('Claude Code SDK · claude-opus-5-5 · Complete');
  await until(() => host.retained(binding.threadId) === 0);

  // The next message goes to the same hosted query.
  await second.submit(binding.channelId, '502', 'And test it');
  await until(() => q.received.length === 2);
  expect(q.received[1]!.uuid).toBe(messageUuid('502'));
});

test('a bridge that loses the host reattaches to a query that kept running, and ends the turn of one that did not', async () => {
  const dir = await workspace();
  const hostPath = join(dir, 'host-a.sock');
  const { sdk } = await startHost(hostPath);
  let target = hostPath;
  const link = await relay(claudeHostSocket(dir), () => target);
  const h = await bridgeOn(dir, claudeHostSocket(dir));
  const binding = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(binding.channelId, '601', 'Go');
  await until(() => sdk.queries[0]?.received.length === 1);
  const q = sdk.queries[0]!;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('601')] });
  await until(() => h.payload('harness-reply:601')?.content === 'Working…');

  link.cut();
  q.emit({ type: 'assistant', parent_tool_use_id: null, user_message_uuids: [messageUuid('601')],
    message: { content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'ls' } }] } });
  await until(() => h.payload('harness-reply:601')?.content === 'Running `ls`');

  // A host that restarted no longer runs the query, so the turn ends as a stopped session's does.
  const fresh = join(dir, 'host-b.sock');
  await startHost(fresh);
  target = fresh;
  link.cut();
  await until(() => h.payload('harness-reply:601')?.card?.footer?.endsWith('Failed') === true);
  expect(h.payload('harness-reply:601')?.content).toContain('The Claude host no longer runs this session');
});

test('harnesses.claudeSdk.host is a boolean', () => {
  expect(readHarnessConfig({ claudeSdk: { ownerUserId: '123456789012345678', host: true } }, ['123456789012345678'], false)?.claudeSdk?.host).toBe(true);
  expect(() => readHarnessConfig({ claudeSdk: { ownerUserId: '123456789012345678', host: 'yes' } }, ['123456789012345678'], false)).toThrow();
});
