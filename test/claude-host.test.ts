import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanUseTool, PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import { Bridge } from '../src/bridge.js';
import { ClaudeSdkSessions, messageUuid } from '../src/claude-sdk.js';
import { QueryHost } from '../src/claude-host.js';
import { HostClient } from '../src/claude-host-client.js';
import { hostedPort } from '../src/claude-host-port.js';
import { metaAnswers } from '../src/claude-host-callbacks.js';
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

/** A relay between the bridge and the host, so a test can cut the connection, take the host away, or point it at a fresh host. */
async function relay(path: string, target: () => string) {
  const sockets = new Set<Socket>();
  let server: Server | undefined;
  const cut = () => { for (const s of sockets) s.destroy(); sockets.clear(); };
  const up = async () => {
    const listening = createServer(inbound => {
      const outbound = createConnection(target());
      for (const s of [inbound, outbound]) { sockets.add(s); s.on('error', () => {}); s.on('close', () => { inbound.destroy(); outbound.destroy(); }); }
      inbound.pipe(outbound);
      outbound.pipe(inbound);
    });
    await new Promise<void>(resolve => listening.listen(path, resolve));
    server = listening;
  };
  const down = async () => {
    cut();
    const closing = server;
    server = undefined;
    if (closing) await new Promise<void>(resolve => closing.close(() => resolve()));
  };
  await up();
  cleanup.push(down);
  return { cut, up, down };
}

async function bridgeOn(dir: string, socket: string, timing: { graceMs?: number; timeoutMs?: number } = {}) {
  const config: Config = { stateDir: dir, guildId: 'guild', channelId: 'parent', sessionForumId: 'parent', projectRoots: [dir], allowedUserIds: ['owner'],
    approverUserIds: ['owner'], autoDiscover: false, socketPath: '/unused', harnesses: { codex: { enabled: false } } };
  const chat: ChatPort = { createThread: async t => 'discord/' + t.id, checkThread: async () => {}, hasUserInputAfter: async () => false,
    send: async (_c, d) => ({ id: crypto.randomUUID(), approvalReview: d.approvalReview }), edit: async (_c, _id, d) => ({ approvalReview: d.approvalReview }) };
  const codex = Object.assign(new EventEmitter(), { epoch: 'codex', connected: false, request: async () => { throw new Error('Codex'); }, respond: async () => {} }) as CodexPort;
  const store = new Store(join(dir, 'state.sqlite'));
  const bridge = new Bridge({ config, codex, store, chat, log: () => {} });
  const local = fakeSdk();
  local.sessions.push({ sessionId: sid, summary: 'Refactor', lastModified: 1, cwd: dir });
  const harness = new ClaudeSdkSessions(bridge, hostedPort(local.port, socket, { answers: metaAnswers(store), ...timing }), settings, () => {});
  bridge.runtimes.register(harness);
  bridge.start();
  let stopped = false;
  const stop = async () => { if (stopped) return; stopped = true; await bridge.stop(); };
  cleanup.push(() => store.close(), stop);
  const payload = (key: string) => {
    const row = store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key=?').get(key);
    return row ? JSON.parse(row.payload) as Delivery : undefined;
  };
  const submit = (channel: string, id: string, text: string) => bridge.serial(() => bridge.submit({ channelId: channel, id, userId: 'owner', name: 'Alice', text }));
  return { bridge, store, harness, payload, submit, stop };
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
  client.subscribe('k', { notify: (method, params) => seen.push({ method, params }), reconnected: () => {}, disconnected: () => {} });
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

const reports = (store: Store) => store.db.query("SELECT key FROM outbox WHERE key LIKE '%report-%'").all();
const init = (uuid: string) => ({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [uuid] });
const result = (uuid: string, text: string) => ({ type: 'result', subtype: 'success', is_error: false, result: text, user_message_uuids: [uuid],
  usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, total_cost_usd: 0 });

test('a host that is not answering yet when the bridge starts is waited for: its turn is neither cut off nor sent twice, and a message that never reached it is sent', async () => {
  const dir = await workspace();
  const hostPath = join(dir, 'host.sock');
  const { sdk } = await startHost(hostPath);
  const link = await relay(claudeHostSocket(dir), () => hostPath);
  const first = await bridgeOn(dir, claudeHostSocket(dir));
  const binding = await first.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await first.submit(binding.channelId, '601', 'Start');
  await until(() => sdk.queries[0]?.received.length === 1);
  const q = sdk.queries[0]!;
  q.emit(init(messageUuid('601')));
  await until(() => first.payload('harness-reply:601')?.content === 'Working…');
  // This message is queued while the host is away, and the bridge stops before it goes out.
  await link.down();
  await first.submit(binding.channelId, '602', 'Then this');
  expect(first.store.input('602')?.state).toBe('queued');
  await first.stop();

  // Each request gives up long before the host is back, as it does for a host that takes a while to restart.
  const second = await bridgeOn(dir, claudeHostSocket(dir), { timeoutMs: 100 });
  await Bun.sleep(400);
  await link.up();
  await until(() => q.received.length === 2);
  expect(q.received.map(m => m.uuid)).toEqual([messageUuid('601'), messageUuid('602')]);
  expect(second.store.db.query('SELECT * FROM usage_continuations').all()).toEqual([]);
  expect(second.store.input('601')?.state).toBe('delivered');
  expect(second.payload('uncertain:602')).toBeUndefined();
  q.emit(result(messageUuid('601'), 'First done.'));
  q.emit(init(messageUuid('602')));
  q.emit(result(messageUuid('602'), 'Second done.'));
  await until(() => second.payload('harness-reply:602')?.content === 'Second done.');
  expect(second.payload('harness-reply:601')?.content).toBe('First done.');
  await Bun.sleep(50);
  expect(q.received).toHaveLength(2);
});

test('across a restart a steer still answers on its card, a decision made just before keeps its verdict, a withdrawn request closes its card, and a report card is not repeated', async () => {
  const dir = await workspace();
  const hostPath = join(dir, 'host.sock');
  const { sdk } = await startHost(hostPath);
  const link = await relay(claudeHostSocket(dir), () => hostPath);
  const first = await bridgeOn(dir, claudeHostSocket(dir));
  const binding = await first.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await first.submit(binding.channelId, '701', 'Work on it');
  await until(() => sdk.queries[0]?.received.length === 1);
  const q = sdk.queries[0]!;
  q.emit(init(messageUuid('701')));
  q.emit({ type: 'assistant', parent_tool_use_id: null, user_message_uuids: [messageUuid('701')], message: { content: [{ type: 'text', text: 'First pass done.' }] } });
  q.emit({ type: 'user', uuid: 'feedback-1', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: 'Stop hook feedback: keep going' }] } });
  await until(() => reports(first.store).length === 1);
  await first.harness.steer(binding, { actor: 'owner', name: 'Alice', interactionId: 'steer-1', text: 'Use the other file' });
  await until(() => q.received.length === 2);
  const allowed = (q.options.canUseTool as CanUseTool)('Write', { file_path: 'a.md' }, tool('w1'));
  const abort = new AbortController();
  const withdrawn = (q.options.canUseTool as CanUseTool)('Bash', { command: 'ls' }, tool('b2', abort.signal));
  await until(() => first.store.pendingApprovals().length === 2);
  const [write, bash] = first.store.pendingApprovals();

  // The decision is made as the host goes away, so its answer is still to be sent when the bridge stops.
  await link.down();
  await first.bridge.decide({ token: write!.token, action: 'accept', channelId: binding.channelId, userId: 'owner', interactionId: 'i1' });
  await first.stop();
  abort.abort();
  expect(await withdrawn).toMatchObject({ behavior: 'deny' });
  await link.up();

  const second = await bridgeOn(dir, claudeHostSocket(dir));
  expect(await allowed).toEqual({ behavior: 'allow', toolUseID: 'w1' });
  await until(() => second.store.approval(bash!.token)?.state === 'expired');
  expect(second.store.pendingApprovals()).toEqual([]);
  q.emit(result(messageUuid('steer:steer-1'), 'Used the other file.'));
  await until(() => second.payload('harness-reply:701')?.content === 'Used the other file.');
  expect(reports(second.store)).toHaveLength(1);
});

test('a bridge whose host stays away ends the running turn, and a message the host no longer takes leaves its input uncertain', async () => {
  const dir = await workspace();
  const hostPath = join(dir, 'host.sock');
  const { sdk } = await startHost(hostPath);
  const link = await relay(claudeHostSocket(dir), () => hostPath);
  const h = await bridgeOn(dir, claudeHostSocket(dir), { graceMs: 300 });
  const binding = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(binding.channelId, '801', 'Go');
  await until(() => sdk.queries[0]?.received.length === 1);
  sdk.queries[0]!.emit(init(messageUuid('801')));
  await until(() => h.payload('harness-reply:801')?.content === 'Working…');
  await link.down();
  await until(() => h.payload('harness-reply:801')?.card?.footer?.endsWith('Failed') === true);
  expect(h.payload('harness-reply:801')?.content).toContain('Lost contact with the Claude host');

  await link.up();
  await h.submit(binding.channelId, '802', 'Again');
  await until(() => sdk.queries[1]?.received.length === 1);
  // The host lets the query go behind the bridge's back, so the next message has nowhere to go.
  const client = new HostClient(hostPath, 2000);
  client.start();
  cleanup.push(() => client.stop());
  await client.request('call', { key: binding.threadId, method: 'close', args: [] });
  await h.submit(binding.channelId, '803', 'Lost');
  await until(() => h.store.input('803')?.state === 'unknown');
});

test('a second host refuses a socket another host answers on, and replaces one left over', async () => {
  const dir = await workspace();
  const path = claudeHostSocket(dir);
  await startHost(path);
  await expect(new QueryHost(async () => { throw new Error('unused'); }, () => {}).listen(path)).rejects.toThrow('Another Claude host');
  const stale = join(dir, 'stale.sock');
  await Bun.write(stale, '');
  const { host } = await startHost(stale);
  expect(host.keys()).toEqual([]);
  expect(statSync(stale).isSocket()).toBe(true);
});
