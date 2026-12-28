import { ComponentType, type Interaction } from 'discord.js';
import { press as pressPrompt } from './fixtures/forum-session.js';
import { modelKey, modelPickerPayload, parseModelControl, type ModelAction, type ModelPicker } from '../src/models.js';
import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanUseTool, PermissionResult, PermissionUpdate, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { Bridge } from '../src/bridge.js';
import { DiscordAdapter } from '../src/discord.js';
import { Store } from '../src/store.js';
import { agentReport, ClaudeSdkSessions, messageUuid, openInClaudeProcess, type ClaudeSdkConfig } from '../src/claude-sdk.js';
import { fakeSdk, until, type FakeQuery } from './claude-sdk-fixture.js';
import { UsageContinuations, type UsageContinuation } from '../src/usage-continuations.js';
import { readHarnessConfig } from '../src/harness-config.js';
import { approvalMenu } from '../src/approvals.js';
import type { Config } from '../src/config.js';
import type { ChatPort, CodexPort, Delivery } from '../src/types.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).toReversed()) await close(); });
const sid = '0b4f3c2a-9d1e-4f6a-8b7c-5d4e3f2a1b0c';

type ToolOptions = Parameters<CanUseTool>[2];
const toolOptions = (fields: Partial<ToolOptions>): ToolOptions => fields as ToolOptions;
const toolCall = (id: string, extra: Partial<ToolOptions> = {}): ToolOptions => ({ signal: new AbortController().signal, toolUseID: id, requestId: 'r-' + id, ...extra });
const writeOptions = (signal: AbortSignal) => ({ signal, toolUseID: 'write', requestId: 'write' });
const numberedSid = (n: number) => sid.slice(0, -2) + String(n).padStart(2, '0');
const firstText = (m: SDKUserMessage) => ((m.message.content as Array<{ text: string }>)[0]!).text;
const staticReply = (id: string) => ({ id, edit: async () => 'reply-' + id });
const eventually = async (check: () => boolean) => { for (let i = 0; i < 600 && !check(); i++) await Bun.sleep(5); expect(check()).toBe(true); };
function codexContacted(): never { throw new Error('Codex was contacted.'); }

async function host(settings: Partial<ClaudeSdkConfig> = {}, overrides: Partial<Config> = {}, database?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'diswarm-sdk-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const config: Config = { stateDir: dir, guildId: 'guild', channelId: 'parent', sessionForumId: 'parent', projectRoots: [dir], allowedUserIds: ['owner', 'other'],
    approverUserIds: ['owner', 'other'], autoDiscover: false, socketPath: '/unused', harnesses: { codex: { enabled: false } }, ...overrides };
  const deliveries: Array<{ key?: string; delivery: Delivery }> = [];
  const chat: ChatPort = { createThread: async t => 'discord/' + t.id, checkThread: async () => {}, hasUserInputAfter: async () => false,
    send: async (_c, d) => { deliveries.push({ delivery: d }); return { id: String(deliveries.length), approvalReview: d.approvalReview }; },
    edit: async (_c, _id, d) => { deliveries.push({ delivery: d }); return { approvalReview: d.approvalReview }; } };
  const codex = Object.assign(new EventEmitter(), { epoch: 'codex', connected: false, request: async () => codexContacted(), respond: async () => codexContacted() }) as CodexPort;
  const store = new Store(database ?? join(dir, 'state.sqlite'));
  const bridge = new Bridge({ config, codex, store, chat, log: () => {} });
  const sdk = fakeSdk();
  const harness = new ClaudeSdkSessions(bridge, sdk.port, { ownerUserId: 'owner', ...settings }, () => {});
  bridge.runtimes.register(harness);
  bridge.start();
  cleanup.push(() => bridge.stop().finally(() => store.close()));
  sdk.sessions.push({ sessionId: sid, summary: 'Refactor the parser', lastModified: 1, cwd: dir });
  const payload = (key: string) => {
    const row = store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key=?').get(key);
    return row ? JSON.parse(row.payload) as Delivery : undefined;
  };
  const submit = (channel: string, id: string, text: string, actor = 'owner') => bridge.serial(() => bridge.submit({ channelId: channel, id, userId: actor, name: 'Alice', text }));
  return { dir, bridge, store, sdk, harness, chat, deliveries, payload, submit };
}

const autoContinue = { autoContinueAtUsageLimit: true };
function rateResult(query: FakeQuery, uuid: string, status = 429) {
  query.emit({ type: 'result', subtype: 'success', is_error: true, api_error_status: status, user_message_uuid: uuid,
    result: 'Provider error', usage: { input_tokens: 1, output_tokens: 0 } });
}
function rejected(query: FakeQuery, resetsAt = Date.now() + 60_000) {
  query.emit({ type: 'rate_limit_event', session_id: sid, rate_limit_info: { status: 'rejected', resetsAt } });
}
function savedWait(store: Store) {
  return store.db.query<UsageContinuation, []>('SELECT * FROM usage_continuations').get();
}
async function limitedSession(settings: Partial<ClaudeSdkConfig> = autoContinue) {
  const h = await host(settings);
  const binding = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(binding.channelId, '501', 'Finish the task');
  return { ...h, binding, query: h.sdk.queries[0]! };
}

test('a confirmed limit resumes the original card and goal after reset with a fresh prompt and normal approvals', async () => {
  const h = await limitedSession();
  const q = h.query;
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Ready.', user_message_uuid: messageUuid('501'),
    usage: { input_tokens: 0, output_tokens: 1 } });
  await until(() => h.payload('harness-reply:501')?.content === 'Ready.');
  q.commands = ['goal'];
  await h.submit(h.binding.channelId, '502', '/goal finish the work');
  const uuid = messageUuid('502');
  q.emit({ type: 'assistant', parent_tool_use_id: null, user_message_uuid: uuid, error: 'rate_limit', message: { content: [] } });
  q.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, user_message_uuid: uuid,
    errors: ['rate-limited'], usage: { input_tokens: 3, output_tokens: 0 } });
  await until(() => h.store.goalCard(h.binding.threadId)?.goal?.status === 'usageLimited');
  expect(savedWait(h.store)).toBeNull();
  rejected(q, Date.now() + 150);
  await until(() => !!savedWait(h.store));
  const wait = savedWait(h.store)!;
  expect(h.payload('harness-reply:502')?.buttons?.[0]?.id).toBe('dx:cancel-continue:' + wait.token);
  await until(() => q.received.some(m => m.uuid === wait.token));
  expect(q.received.at(-1)?.message.content).toBe('Continue the interrupted task from where you left off.');
  expect(h.store.goalCard(h.binding.threadId)?.goal?.status).toBe('usageLimited');
  q.emit({ type: 'system', subtype: 'init', model: 'opus', user_message_uuids: [wait.token] });
  await until(() => h.store.goalCard(h.binding.threadId)?.goal?.status === 'active');
  const verdict = q.options.canUseTool!('Write', { file_path: 'note.md' },
    toolOptions({ signal: new AbortController().signal, toolUseID: 'continued-write' }));
  await until(() => h.store.pendingApprovals().length === 1);
  await h.bridge.decide({ token: h.store.pendingApprovals()[0]!.token, action: 'accept', channelId: h.binding.channelId, userId: 'owner' });
  expect((await verdict)?.behavior).toBe('allow');
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Finished.', user_message_uuid: wait.token,
    usage: { input_tokens: 2, output_tokens: 3 } });
  await until(() => h.payload('harness-reply:502')?.content === 'Finished.');
  expect(h.store.goalCard(h.binding.threadId)?.goal?.status).toBe('complete');
  expect(savedWait(h.store)).toBeNull();
});

test('the default, warnings, credits, distant or missing resets and unrelated errors never schedule work', async () => {
  const off = await limitedSession({});
  rejected(off.query);
  rateResult(off.query, messageUuid('501'));
  await until(() => off.payload('harness-reply:501')?.card?.footer?.endsWith('Failed') === true);
  expect(savedWait(off.store)).toBeNull();
  const h = await limitedSession();
  const cases = [
    { info: { status: 'allowed_warning', resetsAt: Date.now() + 60_000 } },
    { info: { status: 'rejected', resetsAt: Date.now() + 60_000, errorCode: 'credits_required' } },
    { info: { status: 'rejected', resetsAt: Date.now() + 25 * 3600_000 } },
    { info: { status: 'rejected', resetsAt: Date.now() - 1000 } }, { info: { status: 'rejected' } },
    { info: { status: 'rejected', resetsAt: Date.now() + 60_000 }, status: 500 },
  ];
  for (const [index, c] of cases.entries()) {
    const id = String(501 + index);
    if (index) await h.submit(h.binding.channelId, id, 'New task');
    h.query.emit({ type: 'rate_limit_event', session_id: sid, rate_limit_info: c.info });
    rateResult(h.query, messageUuid(id), c.status);
    await until(() => !!h.payload('harness-reply:' + id));
    expect(savedWait(h.store)).toBeNull();
  }
  expect(h.query.received).toHaveLength(cases.length);
});

test('a goal created from Discord controls uses its interaction as the history boundary and clearing it cancels the wait', async () => {
  const h = await host(autoContinue);
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.bridge.showGoal(b.channelId, 'owner', { id: '700', edit: async () => '701' });
  await h.bridge.goalAction({ channelId: b.channelId, userId: 'owner', threadId: b.threadId, version: h.store.goalCard(b.threadId)!.version, action: 'create', input: { objective: 'Finish the work', interactionId: '750' } });
  const q = h.sdk.queries[0]!;
  const uuid = q.received[0]!.uuid!;
  rejected(q);
  rateResult(q, uuid);
  await until(() => !!savedWait(h.store));
  expect(savedWait(h.store)?.cursor).toBe('750');
  expect(h.payload('turn:' + b.threadId + ':' + uuid)?.buttons?.[0]?.label).toBe('Cancel');
  await h.bridge.goalAction({ channelId: b.channelId, userId: 'owner', threadId: b.threadId, version: h.store.goalCard(b.threadId)!.version, action: 'clear', input: { interactionId: '760' } });
  expect(savedWait(h.store)).toBeNull();
  expect(h.store.goalCard(b.threadId)?.goal).toBeNull();
});

test('Cancel is owner- and wait-specific, and stop and newer inputs supersede a wait', async () => {
  const h = await limitedSession();
  const channel = h.binding.channelId;
  rejected(h.query);
  rateResult(h.query, messageUuid('501'));
  await until(() => !!savedWait(h.store));
  const first = savedWait(h.store)!.token;
  expect(() => h.bridge.cancelContinuation(channel, 'other', first)).toThrow('owner');
  const adapter = new DiscordAdapter({ ...h.bridge.config, approverUserIds: [] }, h.store);
  let acknowledged = false;
  try {
    Object.assign(adapter, { bridge: h.bridge });
    const press = { guildId: 'guild', channelId: channel, user: { id: 'owner' },
      customId: h.payload('harness-reply:501')!.buttons![0]!.id, isChatInputCommand: () => false, isButton: () => true,
      isModalSubmit: () => false, deferUpdate: async () => { acknowledged = true; } };
    await adapter['interact'](press as unknown as Interaction);
  } finally { await adapter.close(); }
  expect(acknowledged).toBe(true);
  expect(h.payload('harness-reply:501')?.content).toContain('cancelled');
  await h.submit(channel, '502', 'Second task');
  rateResult(h.query, messageUuid('502'));
  await until(() => !!savedWait(h.store));
  expect(() => h.bridge.cancelContinuation(channel, 'owner', first)).toThrow('no longer pending');
  expect(await h.bridge.control({ channelId: channel, action: 'stop', userId: 'owner', name: 'Alice', interactionId: '600' })).toBe('Accepted');
  expect(savedWait(h.store)).toBeNull();
  await h.submit(channel, '503', 'Third task');
  rateResult(h.query, messageUuid('503'));
  await until(() => !!savedWait(h.store));
  await h.submit(channel, '504', 'Change direction');
  expect(savedWait(h.store)).toBeNull();
  expect(h.payload('harness-reply:503')?.content).toContain('newer message');
  expect(h.query.received).toHaveLength(4);
});

test('a completed turn with a previous HTTP error never reopens when a rejected snapshot arrives', async () => {
  const h = await limitedSession();
  rejected(h.query);
  h.query.emit({ type: 'result', subtype: 'success', is_error: false, api_error_status: 429, result: 'Done.',
    user_message_uuid: messageUuid('501'), usage: { input_tokens: 1, output_tokens: 1 } });
  await until(() => h.payload('harness-reply:501')?.content === 'Done.');
  expect(savedWait(h.store)).toBeNull();
});

test('three automatic continuations exhaust one task even across several reset windows', async () => {
  const h = await limitedSession();
  let uuid = messageUuid('501');
  for (let attempt = 1; attempt <= 3; attempt++) {
    rejected(h.query, Date.now() + 90);
    rateResult(h.query, uuid);
    await until(() => savedWait(h.store)?.attempt === attempt);
    uuid = savedWait(h.store)!.token;
    await until(() => h.query.received.length === attempt + 1);
  }
  rejected(h.query);
  rateResult(h.query, uuid);
  await until(() => !savedWait(h.store));
  expect(h.payload('harness-reply:501')?.content).toContain('three automatic continuations');
  expect(h.query.received).toHaveLength(4);
});

test('a revised reset replaces its timer, and cancellation during a history check wins over dispatch', async () => {
  const h = await limitedSession();
  const history = Promise.withResolvers<boolean>();
  let checking = false;
  h.chat.hasUserInputAfter = () => { checking = true; return history.promise; };
  rejected(h.query, Math.floor(Date.now() / 1000) + 60);
  rateResult(h.query, messageUuid('501'));
  await until(() => !!savedWait(h.store));
  const original = savedWait(h.store)!;
  expect(original.resetsAt).toBeGreaterThan(Date.now());
  rejected(h.query, Date.now() + 90);
  await until(() => checking);
  const replacement = savedWait(h.store)!;
  expect(replacement.attempt).toBe(1);
  expect(replacement.token).not.toBe(original.token);
  h.bridge.cancelContinuation(h.binding.channelId, 'owner', replacement.token);
  history.resolve(false);
  await history.promise;
  await h.bridge.serial(async () => {});
  expect(h.query.received).toHaveLength(1);
  expect(savedWait(h.store)).toBeNull();
  expect(h.payload('harness-reply:501')?.content).toContain('cancelled');
});

test('an overdue wait recovers in the same native session and checks Discord for offline messages before sending', async () => {
  const h = await limitedSession();
  rejected(h.query);
  rateResult(h.query, messageUuid('501'));
  await until(() => !!savedWait(h.store));
  const token = savedWait(h.store)!.token;
  await h.bridge.stop();
  h.store.db.query('UPDATE usage_continuations SET resetsAt = ?').run(Date.now() - 1);
  for (const history of ['clear', 'newer', 'unavailable', 'preparing', 'disabled']) {
    const file = join(h.dir, history + '.sqlite');
    h.store.db.query('VACUUM INTO ?').run(file);
    const next = await host(history === 'disabled' ? {} : autoContinue, { projectRoots: [h.dir] }, file);
    next.chat.hasUserInputAfter = async (channel, cursor, owner) => {
      expect([channel, cursor, owner]).toEqual([h.binding.channelId, '501', 'owner']);
      if (history === 'unavailable') throw new Error('offline');
      return history === 'newer';
    };
    if (history === 'preparing') next.store.reserveInput('502', h.binding.threadId, '{}');
    if (history === 'clear') {
      await until(() => next.sdk.queries[0]?.received.length === 1);
      expect(next.sdk.queries[0]!.options.resume).toBe(sid);
      expect(next.sdk.queries[0]!.received[0]!.uuid).toBe(token);
    } else {
      await until(() => !savedWait(next.store));
      expect(next.sdk.queries).toHaveLength(0);
      expect(next.payload('harness-reply:501')?.content).toContain(history === 'unavailable' ? 'could not verify' : history === 'disabled' ? 'turned off' : 'newer message');
    }
  }
});

test('a crash either side of SDK submission never replays a durably claimed continuation', async () => {
  for (const sent of [false, true]) {
    const h = await limitedSession();
    rejected(h.query, Date.now() + (sent ? 100 : 60_000));
    rateResult(h.query, messageUuid('501'));
    await until(() => !!savedWait(h.store));
    if (sent) await until(() => h.query.received.length === 2);
    else expect(new UsageContinuations(h.store, () => {}).claim(savedWait(h.store)!)).toBe(true);
    const file = join(h.dir, 'crash.sqlite');
    h.store.db.query('VACUUM INTO ?').run(file);
    await h.bridge.stop();
    const recovered = await host(autoContinue, { projectRoots: [h.dir] }, file);
    expect(savedWait(recovered.store)).toBeNull();
    expect(recovered.sdk.queries).toHaveLength(0);
    expect(recovered.payload('harness-reply:501')?.content).toContain('may already have acted');
  }
});

test('the configuration enables the SDK harness for an allowed owner and counts it as a Codex replacement', () => {
  const owner = '100000000000000001';
  expect(readHarnessConfig({ codex: { enabled: false }, claudeSdk: { ownerUserId: owner } }, [owner], false)?.claudeSdk).toEqual({ ownerUserId: owner });
  expect(readHarnessConfig({ claudeSdk: { ownerUserId: owner, ...autoContinue } }, [owner], false)?.claudeSdk?.autoContinueAtUsageLimit).toBe(true);
  expect(() => readHarnessConfig({ claudeSdk: { ownerUserId: owner } }, [], false)).toThrow('allowed');
  expect(() => readHarnessConfig({ claudeSdk: { ownerUserId: owner, executable: 'claude' } }, [owner], false)).toThrow();
  expect(() => readHarnessConfig({ claudeSdk: { ownerUserId: owner, permissionMode: 'bypassPermissions' } }, [owner], false)).toThrow('allowBypassPermissions');
  expect(readHarnessConfig({ claudeSdk: { ownerUserId: owner, permissionMode: 'bypassPermissions', allowBypassPermissions: true } }, [owner], false)?.claudeSdk)
    .toMatchObject({ permissionMode: 'bypassPermissions', allowBypassPermissions: true });
  expect(() => readHarnessConfig({ claudeSdk: { ownerUserId: owner, allowBypassPermissions: false } }, [owner], false)).toThrow();
});

test('saved sessions are discoverable, and linking refuses sessions open elsewhere or linked through another harness', async () => {
  const h = await host();
  expect((await h.bridge.availableSessions('owner')).map(s => s.id)).toEqual(['claude-sdk/' + sid]);
  expect(await h.bridge.availableSessions('other')).toEqual([]);
  h.sdk.open.add(sid);
  await expect(h.bridge.linkSession('claude-sdk/' + sid, 'owner')).rejects.toThrow('open in another Claude process');
  h.sdk.open.delete(sid);
  await expect(h.bridge.linkSession('claude-sdk/not-a-uuid', 'owner')).rejects.toThrow('UUID');
  await expect(h.bridge.linkSession('claude-sdk/' + sid.replace('0b', '0c'), 'owner')).rejects.toThrow('No saved Claude session');
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  expect(b).toMatchObject({ threadId: 'claude-sdk/' + sid, cwd: h.dir, label: 'Refactor the parser', harness: { id: 'claude-sdk', nativeId: sid, owner: 'owner' } });
  expect(h.bridge.runtimes.controls(b, 'owner')).toBe('Claude Code SDK thread supports messages, approvals, /diswarm steer, /diswarm stop, /diswarm goal, /diswarm model, /diswarm mode, /diswarm usage');
  expect(h.sdk.queries).toHaveLength(0);
  h.store.saveBinding({ ...b, threadId: 'claude-swarm/' + sid, channelId: 'other', harness: { id: 'claude-swarm', nativeId: sid, name: 'Claude Code swarm worker' } });
  expect(await h.bridge.availableSessions('owner')).toEqual([]);
});

test('with autoDiscover, sessions created since discovery began are linked once no terminal has them open', async () => {
  const h = await host({}, { autoDiscover: true });
  const since = Number(h.store.getMeta('claude-sdk:discover-since'));
  expect(since).toBeGreaterThan(0);
  h.sdk.sessions.push(
    { sessionId: numberedSid(11), summary: 'New in a terminal', lastModified: since + 5, createdAt: since + 1, cwd: h.dir },
    { sessionId: numberedSid(12), summary: 'Still open in a terminal', lastModified: since + 5, createdAt: since + 2, cwd: h.dir },
    { sessionId: numberedSid(13), summary: 'Outside the project roots', lastModified: since + 5, createdAt: since + 3, cwd: '/elsewhere' },
    { sessionId: numberedSid(14), summary: 'Archived', lastModified: since + 5, createdAt: since + 4, cwd: h.dir, archived: true });
  h.sdk.open.add(numberedSid(12));
  await h.harness.discover();
  // The session saved before discovery began stays a manual link.
  expect(h.store.bindings().map(b => b.threadId).toSorted()).toEqual(['claude-sdk/' + numberedSid(11)]);
  expect(h.store.binding('claude-sdk/' + numberedSid(11))).toMatchObject({ label: 'New in a terminal', harness: { id: 'claude-sdk', owner: 'owner' } });
  h.sdk.open.delete(numberedSid(12));
  await h.harness.discover();
  expect(h.store.bindings().map(b => b.threadId).toSorted()).toEqual(['claude-sdk/' + numberedSid(11), 'claude-sdk/' + numberedSid(12)]);
  // A restart keeps the original start time, so the backlog is not swept in later.
  expect(h.store.getMeta('claude-sdk:discover-since')).toBe(String(since));
  expect(h.sdk.queries).toHaveLength(0);
});

test('Discord input resumes the session, and each SDK result completes exactly the cards it answered', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  expect(await h.submit(b.channelId, '501', 'List the files')).toBe('queued');
  const q = h.sdk.queries[0]!;
  expect(q.options).toMatchObject({ cwd: h.dir, resume: sid, permissionMode: 'default', systemPrompt: { type: 'preset', preset: 'claude_code' } });
  await until(() => q.received.length === 1);
  expect(q.received[0]).toMatchObject({ type: 'user', uuid: messageUuid('501'), parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'text', text: '[Discord: Alice; user ID: owner]\nList the files' }] } });
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' });
  q.emit({ type: 'assistant', parent_tool_use_id: null, user_message_uuids: [messageUuid('501')],
    message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } });
  await until(() => h.payload('harness-reply:501')?.card?.footer === 'Claude Code SDK · claude-opus-5-5 · Working');
  expect(h.payload('harness-reply:501')?.content).toBe('Running `ls`');
  expect(h.store.input('501')?.state).toBe('delivered');

  // Two messages sent close together run as one turn.
  await h.submit(b.channelId, '502', 'Also count them');
  await h.submit(b.channelId, '503', 'And sort them');
  expect(h.sdk.queries).toHaveLength(1);
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Three files.', user_message_uuids: [messageUuid('501')],
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 },
    modelUsage: { 'claude-opus-5-5': { contextWindow: 1_000_000 } }, total_cost_usd: 0.02 });
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Sorted: a, b, c.', user_message_uuids: [messageUuid('502'), messageUuid('502'), messageUuid('503')],
    usage: { input_tokens: 10, output_tokens: 5 }, modelUsage: {}, total_cost_usd: 0.03 });
  await until(() => h.payload('harness-reply:503')?.content === 'Sorted: a, b, c.');
  expect(h.payload('harness-reply:501')).toMatchObject({ content: 'Three files.', card: { footer: 'Claude Code SDK · claude-opus-5-5 · Complete' } });
  expect(h.payload('harness-reply:502')?.content).toBe('Answered together with a later message in this thread.');
  expect(h.store.tokenUsage(b.threadId)?.total).toEqual({ inputTokens: 160, outputTokens: 25, totalTokens: 185 });
  for (const id of ['501', '502', '503']) expect(h.store.input(id)?.state).toBe('delivered');
});

test('a message that starts with a listed slash command reaches Claude as that command, and local command output answers its card', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(b.channelId, '551', 'Hello');
  const q = h.sdk.queries[0]!;
  q.commands = ['compact', 'goal'];
  await h.submit(b.channelId, '552', '/compact');
  await h.submit(b.channelId, '553', '/goal tests pass');
  await h.submit(b.channelId, '554', '/unknown thing');
  await h.submit(b.channelId, '555', 'please run /compact');
  await until(() => q.received.length === 5);
  expect(q.received.map(m => ((m.message.content as Array<{ text: string }>)[0]!).text)).toEqual([
    '[Discord: Alice; user ID: owner]\nHello', '/compact', '/goal tests pass',
    '[Discord: Alice; user ID: owner]\n/unknown thing', '[Discord: Alice; user ID: owner]\nplease run /compact']);
  expect(q.calls.filter(c => c === 'supportedCommands')).toHaveLength(1);
  // As the real CLI does: compaction status, a local-command-stdout echo, then an empty success result.
  q.emit({ type: 'system', subtype: 'status', status: 'compacting' });
  await until(() => h.payload('harness-reply:555')?.content === 'Compacting the conversation…');
  q.emit({ type: 'user', message: { role: 'user', content: '<local-command-stdout>Compacted </local-command-stdout>' } });
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [messageUuid('552')],
    usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, total_cost_usd: 0 });
  await until(() => h.payload('harness-reply:552')?.content === 'Compacted');
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [messageUuid('551')],
    usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, total_cost_usd: 0 });
  await until(() => h.payload('harness-reply:551')?.card?.footer?.endsWith('Complete') === true);
  expect(h.payload('harness-reply:551')?.content).not.toBe('Compacted');
});

test('tool permissions become one-time Discord decisions and resolve the SDK callback', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(b.channelId, '601', 'Write the report');
  const q = h.sdk.queries[0]!;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('601')] });
  await until(() => h.payload('harness-reply:601')?.content === 'Working…');
  const ask = (id: string) => (q.options.canUseTool as CanUseTool)('Write', { file_path: 'report.md', content: 'x' },
    { signal: new AbortController().signal, toolUseID: id, requestId: 'r-' + id, title: 'Claude wants to write report.md' });
  const verdict = ask('tool-1');
  await until(() => h.store.pendingApprovals().length === 1);
  const approval = h.store.pendingApprovals()[0]!;
  const card = h.payload('approval:' + approval.token)!;
  expect(card.buttons?.map(x => x.label)).toEqual(['Approve once', 'Decline', 'Cancel turn']);
  expect(card.content).toContain('Claude wants to write report.md');
  expect(card.content).toContain('report.md');
  expect(h.payload('harness-reply:601')?.content).toBe('Waiting for your response…');
  await expect(h.bridge.decide({ token: approval.token, action: 'accept', channelId: b.channelId, userId: 'other', interactionId: 'i1' })).rejects.toThrow();
  await h.bridge.decide({ token: approval.token, action: 'accept', channelId: b.channelId, userId: 'owner', interactionId: 'i2' });
  expect(await verdict).toEqual({ behavior: 'allow', toolUseID: 'tool-1' } satisfies PermissionResult);
  expect(h.store.approval(approval.token)?.state).toBe('resolved');
  expect(h.payload('harness-reply:601')?.content).toBe('Working…');
  await expect(h.bridge.decide({ token: approval.token, action: 'accept', channelId: b.channelId, userId: 'owner', interactionId: 'i3' })).rejects.toThrow();
  const declined = ask('tool-2');
  await until(() => h.store.pendingApprovals().length === 1);
  await h.bridge.decide({ token: h.store.pendingApprovals()[0]!.token, action: 'decline', channelId: b.channelId, userId: 'owner', interactionId: 'i4' });
  expect(await declined).toMatchObject({ behavior: 'deny', toolUseID: 'tool-2' });

  // A shell command reads as a Codex command request does: the command and where it runs, not escaped JSON.
  const shell = (q.options.canUseTool as CanUseTool)('Bash', { command: 'printf "a\\n" > out.txt && echo ```done```', description: 'Write the marker file', timeout: 60000 },
    { signal: new AbortController().signal, toolUseID: 'tool-3', requestId: 'r-tool-3', title: 'Claude wants to write out.txt' });
  await until(() => h.store.pendingApprovals().length === 1);
  const command = h.payload('approval:' + h.store.pendingApprovals()[0]!.token)!.content;
  expect(command).toContain('Claude wants to write out.txt\n\n-# Write the marker file\n\n```sh\nprintf "a\\n" > out.txt && echo \\`\\`\\`done\\`\\`\\`\n```');
  expect(command).toContain('**Working directory**\n`' + h.dir + '`');
  expect(command).toContain('**Other input**\n```json\n{\n  "timeout": 60000\n}\n```');
  expect(command).not.toContain('input_preview');
  await h.bridge.decide({ token: h.store.pendingApprovals()[0]!.token, action: 'accept', channelId: b.channelId, userId: 'owner', interactionId: 'i5' });
  expect(await shell).toEqual({ behavior: 'allow', toolUseID: 'tool-3' });
  // Cancel turn declines the request and ends the turn in one step, as it does on a Codex request. The turn then reads as stopped.
  const cancelled = (q.options.canUseTool as CanUseTool)('Bash', { command: 'rm -rf build' }, { signal: new AbortController().signal, toolUseID: 'tool-9', requestId: 'r-tool-9' });
  await until(() => h.store.pendingApprovals().length === 1);
  await h.bridge.decide({ token: h.store.pendingApprovals()[0]!.token, action: 'cancel', channelId: b.channelId, userId: 'owner', interactionId: 'i9' });
  expect(await cancelled).toEqual({ behavior: 'deny', message: 'The user cancelled this turn from Discord.', interrupt: true, toolUseID: 'tool-9' });
  // A new file and an edit read as a diff of the file, as a Codex file change does.
  expect(card.content).toContain('Claude wants to write report.md\n\n**File**\n`report.md`\n\n```diff\n+x\n```');
  const edit = (q.options.canUseTool as CanUseTool)('Edit', { file_path: 'src/a.ts', old_string: 'const a = 1;\nlet b;', new_string: 'const a = 2;', replace_all: true },
    { signal: new AbortController().signal, toolUseID: 'tool-4', requestId: 'r-tool-4', title: 'Claude wants to edit src/a.ts' });
  await until(() => h.store.pendingApprovals().length === 1);
  const edited = h.payload('approval:' + h.store.pendingApprovals()[0]!.token)!.content;
  expect(edited).toContain('**File**\n`src/a.ts`\n\n```diff\n-const a = 1;\n-let b;\n+const a = 2;\n```\n\n**Other input**\n```json\n{\n  "replace_all": true\n}\n```');
  await h.bridge.decide({ token: h.store.pendingApprovals()[0]!.token, action: 'decline', channelId: b.channelId, userId: 'owner', interactionId: 'i6' });
  await edit;
  // Any other tool shows its input as JSON, escaped once.
  const fetch = (q.options.canUseTool as CanUseTool)('WebFetch', { url: 'https://example.com', prompt: 'Summarise "it"' },
    { signal: new AbortController().signal, toolUseID: 'tool-5', requestId: 'r-tool-5' });
  await until(() => h.store.pendingApprovals().length === 1);
  expect(h.payload('approval:' + h.store.pendingApprovals()[0]!.token)!.content).toContain('"input": {\n    "url": "https://example.com",\n    "prompt": "Summarise \\"it\\""\n  }');
  await h.bridge.decide({ token: h.store.pendingApprovals()[0]!.token, action: 'decline', channelId: b.channelId, userId: 'owner', interactionId: 'i7' });
  await fetch;
});

test('a replayed permission ID keeps one live review and a replacement closes the old callback', async () => {
  const h = await host();
  const binding = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.harness.permissionMode(binding, 'default');
  const ask = h.sdk.queries[0]!.options.canUseTool!;
  const first = new AbortController();
  const original = ask('Write', { file_path: 'one.md' }, writeOptions(first.signal));
  await until(() => h.store.pendingApprovals().length === 1);
  const old = h.store.pendingApprovals()[0]!;
  const replay = await ask('Write', { file_path: 'one.md' }, writeOptions(new AbortController().signal));
  expect(replay?.behavior).toBe('deny');
  expect(h.store.pendingApprovals().map(a => a.token)).toEqual([old.token]);
  const replacement = ask('Write', { file_path: 'two.md' }, writeOptions(new AbortController().signal));
  expect((await original)?.behavior).toBe('deny');
  first.abort();
  expect(h.store.approval(old.token)?.state).toBe('expired');
  await expect(h.bridge.decide({ token: old.token, action: 'accept', channelId: binding.channelId, userId: 'owner' })).rejects.toThrow();
  await h.bridge.decide({ token: h.store.pendingApprovals()[0]!.token, action: 'accept', channelId: binding.channelId, userId: 'owner' });
  expect(await replacement).toEqual({ behavior: 'allow', toolUseID: 'write' });
});

test('a phone picker sends exact Claude labels even with option numbers and commas', async () => {
  const h = await host();
  const binding = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(binding.channelId, '642', 'Pick the preview');
  const query = h.sdk.queries[0]!;
  const can = query.options.canUseTool as CanUseTool;
  const questions = [
    {question:'Which number?', options:[{label:'2'},{label:'1'}], multiSelect:false},
    {question:'Which previews?', options:[{label:'Small, wide'},{label:'Narrow'},{label:'3D'}], multiSelect:true}
  ];
  const result = can('AskUserQuestion', { questions },
    {signal:new AbortController().signal,toolUseID:'choose',requestId:'req'});
  await until(() => h.store.pendingApprovals()[0]?.reviewDelivery === 'ready');
  const approval = h.store.pendingApprovals()[0]!;
  const picker = h.payload('approval:' + approval.token)!.buttons!.find(b => b.label === 'Choose')!;
  const adapter = new DiscordAdapter(h.bridge.config, h.store);
  adapter.connect(h.bridge);
  cleanup.push(() => adapter.close());
  const caller = {actor:'owner',channel:binding.channelId,guildId:h.bridge.config.guildId};
  const tap = pressPrompt(adapter, picker.id, caller);
  await until(() => !!tap.modal);
  pressPrompt(adapter, tap.modal, {...caller,fields:[['0'],['0','2']]});
  await until(() => h.store.approval(approval.token)?.state === 'resolved');
  expect(await result).toEqual({ behavior:'allow',toolUseID:'choose',updatedInput:{questions,
    answers:{'Which number?':'2','Which previews?':'Small, wide, 3D'}} });
});

test('Claude questions use the answer form, plans get a plan review, and suggested rules stay in the session', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(b.channelId, '651', 'Pick for me');
  const q = h.sdk.queries[0]!;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('651')] });
  await until(() => h.payload('harness-reply:651')?.content === 'Working…');
  const can = q.options.canUseTool as CanUseTool;
  const pending = async () => { await until(() => h.store.pendingApprovals().length === 1); return h.store.pendingApprovals()[0]!; };

  const questions = [
    { question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue', description: 'Cool' }] },
    { question: 'Which sizes?', header: 'Sizes', multiSelect: true, options: [{ label: 'S', description: '' }, { label: 'M', description: '' }, { label: 'L', description: '' }] }];
  const asked = can('AskUserQuestion', { questions }, toolCall('q1'));
  const question = await pending();
  expect(h.payload('approval:' + question.token)).toMatchObject({ card: { title: 'Your input is needed' } });
  expect(h.payload('approval:' + question.token)?.content).toContain('**Which color?**\n- **Red** — Warm');
  expect(h.payload('harness-reply:651')?.content).toBe('Waiting for your response…');
  await h.bridge.flush();
  await until(() => h.store.approval(question.token)?.reviewDelivery === 'ready');
  expect(h.payload('approval:' + question.token)?.buttons?.map(x => x.label)).toContain('Type answer');
  await expect(h.bridge.decide({ token: question.token, action: 'answer', channelId: b.channelId, userId: 'owner', answers: { 0: 'blue' }, interactionId: 'i0' })).rejects.toThrow('Every question needs an answer.');
  expect(h.store.approval(question.token)?.state).toBe('pending');
  await expect(h.bridge.decide({ token: question.token, action: 'answer', channelId: b.channelId, userId: 'other', answers: { 0: '1', 1: 'S' }, interactionId: 'i1' })).rejects.toThrow();
  // Option numbers and labels become the option's label; anything else is the user's own answer.
  await h.bridge.decide({ token: question.token, action: 'answer', channelId: b.channelId, userId: 'owner', answers: { 0: '2', 1: 's, l, XL' }, interactionId: 'i2' });
  expect(await asked).toEqual({ behavior: 'allow', toolUseID: 'q1', updatedInput: { questions, answers: { 'Which color?': 'Blue', 'Which sizes?': 'S, L, XL' } } });
  expect(h.payload('harness-reply:651')?.content).toBe('Working…');
  const skipped = can('AskUserQuestion', { questions }, toolCall('q2'));
  const second = await pending();
  await h.bridge.decide({ token: second.token, action: 'skip', channelId: b.channelId, userId: 'owner', interactionId: 'i3', privateReview: second.packet });
  expect(await skipped).toMatchObject({ behavior: 'deny', message: 'The user skipped these questions from Discord.' });

  const planned = can('ExitPlanMode', { plan: '# Plan\n1. Add hello.txt', planFilePath: '/plans/p.md' }, toolCall('p1'));
  const plan = await pending();
  expect(h.payload('approval:' + plan.token)).toMatchObject({ card: { title: 'Plan ready for review' } });
  expect(h.payload('approval:' + plan.token)?.content).toContain('# Plan\n1. Add hello.txt');
  expect(h.payload('approval:' + plan.token)?.buttons?.map(x => x.label)).toEqual(['Approve plan', 'Approve and auto-accept edits', 'Keep planning']);
  await h.bridge.decide({ token: plan.token, action: 'acceptEdits', channelId: b.channelId, userId: 'owner', interactionId: 'i4' });
  expect(await planned).toEqual({ behavior: 'allow', toolUseID: 'p1', updatedInput: { plan: '# Plan\n1. Add hello.txt', planFilePath: '/plans/p.md' },
    updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] });
  const replanned = can('ExitPlanMode', { plan: 'Version 2' }, toolCall('p2'));
  await h.bridge.decide({ token: (await pending()).token, action: 'decline', channelId: b.channelId, userId: 'owner', interactionId: 'i5' });
  expect(await replanned).toMatchObject({ behavior: 'deny', message: expect.stringContaining('keep planning') });

  // Claude's suggested rule is offered for this session only, even when it names a settings file.
  const rule = { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }], behavior: 'allow', destination: 'localSettings' } satisfies PermissionUpdate;
  const ruled = can('Bash', { command: 'npm test' }, toolCall('b1', { suggestions: [rule, { type: 'removeRules', rules: [], behavior: 'deny', destination: 'userSettings' }] }));
  const approval = await pending();
  expect(h.payload('approval:' + approval.token)?.buttons?.map(x => x.label)).toEqual(['Approve once', 'Approve for this session', 'Decline', 'Cancel turn']);
  expect(h.payload('approval:' + approval.token)?.content).toContain('`Bash(npm test:*)`');
  await h.bridge.decide({ token: approval.token, action: 'acceptForSession', channelId: b.channelId, userId: 'owner', interactionId: 'i6' });
  expect(await ruled).toEqual({ behavior: 'allow', toolUseID: 'b1', updatedPermissions: [{ ...rule, destination: 'session' }] });

  // Claude keeps a session rule only in its process. The next process, and the next bridge, get it back, as a Codex session keeps its own.
  const folder = { type: 'addDirectories', directories: ['/srv/shared'], destination: 'userSettings' } satisfies PermissionUpdate;
  const shared = can('Read', { file_path: '/srv/shared/notes.md' }, toolCall('r1', { suggestions: [folder, { type: 'addRules', rules: [{ toolName: 'WebFetch' }], behavior: 'allow', destination: 'session' }] }));
  await h.bridge.decide({ token: (await pending()).token, action: 'acceptForSession', channelId: b.channelId, userId: 'owner', interactionId: 'i7' });
  await shared;
  // An approval given once is not remembered.
  const once = can('Bash', { command: 'rm -rf build' }, toolCall('b2', { suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'rm:*' }], behavior: 'allow', destination: 'session' }] }));
  await h.bridge.decide({ token: (await pending()).token, action: 'accept', channelId: b.channelId, userId: 'owner', interactionId: 'i8' });
  await once;
  q.fail(new Error('process exited'));
  await until(() => !(h.harness as unknown as { lives: Map<string, unknown> }).lives.has(b.threadId));
  await h.submit(b.channelId, '652', 'Continue');
  expect(h.sdk.queries[1]!.options).toMatchObject({ allowedTools: ['Bash(npm test:*)', 'WebFetch'], additionalDirectories: ['/srv/shared'] });
  const file = join(h.dir, 'restarted.sqlite');
  h.store.db.query('VACUUM INTO ?').run(file);
  await h.bridge.stop();
  const next = await host({ allowedTools: ['Read', 'WebFetch'] }, { projectRoots: [h.dir] }, file);
  const report = await next.bridge.permissionMode(b.channelId, 'owner');
  expect(report).toContain('Host rules');
  expect(report).toContain('Session rules');
  expect(report).toContain('Bash(npm test:*)');
  expect(report).toContain('Extra directories · 1');
  expect(report).not.toMatch(/rm:\*|\/srv\/shared|All Bash commands/);
  expect(next.sdk.queries).toHaveLength(0);
  await next.submit(b.channelId, '653', 'Continue');
  expect(next.sdk.queries[0]!.options).toMatchObject({ allowedTools: ['Read', 'WebFetch', 'Bash(npm test:*)'], additionalDirectories: ['/srv/shared'] });
});

test('an MCP server’s request for input in a Claude session gets the same private review as in a Codex session', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(b.channelId, '661', 'Book the room');
  const q = h.sdk.queries[0]!;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('661')] });
  await until(() => h.payload('harness-reply:661')?.content === 'Working…');
  const elicit = q.options.onElicitation!;
  const pending = async () => { await until(() => h.store.pendingApprovals().length === 1); return h.store.pendingApprovals()[0]!; };
  const requestedSchema = { type: 'object', required: ['count'], properties: { count: { type: 'integer' } } };

  // A form: the entry is checked against the schema the server asked for before anything is recorded.
  const form = elicit({ serverName: 'Rooms', message: 'How many seats?', requestedSchema }, { signal: new AbortController().signal, requestId: 'e1' });
  const asked = await pending();
  expect(JSON.parse(asked.packet)).toMatchObject({ method: 'mcpServer/elicitation/request', params: { threadId: b.threadId, serverName: 'Rooms', mode: 'form', message: 'How many seats?', requestedSchema } });
  expect(h.payload('approval:' + asked.token)?.content).toContain('Input requested by `Rooms`. Open the private review for details.');
  expect(h.payload('harness-reply:661')?.content).toBe('Waiting for your response…');
  expect(approvalMenu(JSON.parse(asked.packet)).choices.map(o => o.action)).toEqual(['form', 'decline', 'cancel']);
  await expect(h.bridge.decide({ token: asked.token, action: 'form', channelId: b.channelId, userId: 'owner', answers: { form: '{"count":"three"}' }, interactionId: 'i1', privateReview: asked.packet })).rejects.toThrow('match the requested');
  expect(h.store.approval(asked.token)?.state).toBe('pending');
  await expect(h.bridge.decide({ token: asked.token, action: 'form', channelId: b.channelId, userId: 'other', answers: { form: '{"count":3}' }, interactionId: 'i2', privateReview: asked.packet })).rejects.toThrow();
  await h.bridge.decide({ token: asked.token, action: 'form', channelId: b.channelId, userId: 'owner', answers: { form: '{"count":3}' }, interactionId: 'i3', privateReview: asked.packet });
  expect(await form).toEqual({ action: 'accept', content: { count: 3 } });
  expect(h.store.approval(asked.token)?.state).toBe('resolved');
  expect(h.payload('harness-reply:661')?.content).toBe('Working…');

  // A step in the browser is confirmed or declined, and only an https link is offered.
  const url = elicit({ serverName: 'Rooms', message: 'Sign in', mode: 'url', url: 'https://example.com/login' }, { signal: new AbortController().signal, requestId: 'e2' });
  const link = await pending();
  expect(approvalMenu(JSON.parse(link.packet)).choices.map(o => o.action)).toEqual(['accept', 'decline', 'cancel']);
  await h.bridge.decide({ token: link.token, action: 'accept', channelId: b.channelId, userId: 'owner', interactionId: 'i4', privateReview: link.packet });
  expect(await url).toEqual({ action: 'accept' });
  const unsafe = elicit({ serverName: 'Rooms', message: 'Sign in', mode: 'url', url: 'http://example.com/login' }, { signal: new AbortController().signal, requestId: 'e3' });
  const plain = await pending();
  expect(approvalMenu(JSON.parse(plain.packet)).choices.map(o => o.action)).toEqual(['decline', 'cancel']);
  await h.bridge.decide({ token: plain.token, action: 'decline', channelId: b.channelId, userId: 'owner', interactionId: 'i5', privateReview: plain.packet });
  expect(await unsafe).toEqual({ action: 'decline' });

  // A request the server withdraws, or that is open when the process ends, is cancelled and its card closes.
  const withdrawn = new AbortController();
  const gone = elicit({ serverName: 'Rooms', message: 'Still there?', requestedSchema }, { signal: withdrawn.signal, requestId: 'e4' });
  const fourth = await pending();
  withdrawn.abort();
  expect(await gone).toEqual({ action: 'cancel' });
  await until(() => h.store.approval(fourth.token)?.state === 'expired');
  const open = elicit({ serverName: 'Rooms', message: 'One more', requestedSchema }, { signal: new AbortController().signal, requestId: 'e5' });
  const fifth = await pending();
  q.fail(new Error('process exited'));
  expect(await open).toEqual({ action: 'cancel' });
  expect(h.store.approval(fifth.token)?.state).toBe('expired');
});

test('/diswarm mode switches the permission mode for approvers, and the reported mode carries into the next process', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  expect(h.bridge.runtimes.controls(b, 'owner')).toContain('/diswarm mode');
  await expect(h.bridge.permissionMode(b.channelId, 'owner', 'yolo')).rejects.toThrow('Choose default');
  await expect(h.bridge.permissionMode(b.channelId, 'owner', 'bypassPermissions')).rejects.toThrow('Bypass permissions is off');
  expect(await h.bridge.permissionMode(b.channelId, 'owner', 'plan')).toContain('Plan (read and plan only)');
  const q = h.sdk.queries[0]!;
  expect(q.calls).toContain('mode:plan');
  expect(q.options.allowDangerouslySkipPermissions).toBeUndefined();
  // An approved plan with auto-accept switches Claude to acceptEdits, which it reports in a status message.
  q.emit({ type: 'system', subtype: 'status', status: null, permissionMode: 'acceptEdits' });
  await until(() => h.store.getMeta('claude-sdk:mode:' + b.threadId) === 'acceptEdits');
  q.fail(new Error('process exited'));
  await until(() => !(h.harness as unknown as { lives: Map<string, unknown> }).lives.has(b.threadId));
  await h.submit(b.channelId, '681', 'Continue');
  expect(h.sdk.queries[1]!.options).toMatchObject({ permissionMode: 'acceptEdits' });

  // The mode is stored with the session, so it also survives a bridge restart, as a Codex session's does.
  const file = join(h.dir, 'restarted.sqlite');
  h.store.db.query('VACUUM INTO ?').run(file);
  await h.bridge.stop();
  const roots = { projectRoots: [h.dir] };
  const next = await host({}, roots, file);
  await next.submit(b.channelId, '682', 'Continue');
  expect(next.sdk.queries[0]!.options).toMatchObject({ permissionMode: 'acceptEdits' });
  // A mode equal to the configured default is not stored, so a later change of that default still applies.
  next.sdk.queries[0]!.emit({ type: 'system', subtype: 'status', status: null, permissionMode: 'default' });
  await until(() => next.store.getMeta('claude-sdk:mode:' + b.threadId) === '');
  // A stored bypass mode is not restored once the config no longer allows it.
  const allowed = join(h.dir, 'bypass.sqlite');
  next.store.setMeta('claude-sdk:mode:' + b.threadId, 'bypassPermissions');
  next.store.db.query('VACUUM INTO ?').run(allowed);
  await next.bridge.stop();
  const last = await host({ permissionMode: 'plan' }, roots, allowed);
  await last.submit(b.channelId, '683', 'Continue');
  expect(last.sdk.queries[0]!.options).toMatchObject({ permissionMode: 'plan' });
});

test('/diswarm goal drives Claude’s /goal: create from the card, follow it to completion or the stop-hook cap, and clear it', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  expect(h.bridge.runtimes.controls(b, 'owner')).toContain('/diswarm goal');
  const replies: Delivery[] = [];
  const reply = (id: string) => ({ id, edit: async (d: Delivery) => { replies.push(d); return 'reply-' + id; } });
  await h.bridge.serial(() => h.bridge.showGoal(b.channelId, 'owner', reply('1000')));
  expect(replies.at(-1)?.content).toBe('No goal set.');
  expect(replies.at(-1)?.buttons?.map(x => x.label)).toEqual(['Create goal', 'Refresh']);
  let state = h.store.goalCard(b.threadId)!;
  expect(state.selfChecked).toBe(true);
  expect(() => h.bridge.goalForm({ channelId: b.channelId, userId: 'owner', threadId: b.threadId, version: state.version, action: 'budget' })).toThrow('out of date');
  expect(h.bridge.goalForm({ channelId: b.channelId, userId: 'owner', threadId: b.threadId, version: state.version, action: 'create' }).selfChecked).toBe(true);

  await h.bridge.serial(() => h.bridge.goalAction({ channelId: b.channelId, userId: 'owner', threadId: b.threadId, version: state.version, action: 'create', input: { objective: 'All tests pass', budget: '500' }, reply: reply('1001') }));
  const q = h.sdk.queries[0]!;
  await until(() => q.received.length === 1);
  expect(firstText(q.received[0]!)).toBe('/goal All tests pass');
  const goalTurn = q.received[0]!.uuid!;
  expect(h.store.goalCard(b.threadId)?.goal).toMatchObject({ objective: 'All tests pass', status: 'active', tokenBudget: 500 });
  expect(replies.at(-1)?.buttons?.map(x => x.label)).toEqual(['Pause', 'Edit budget', 'Clear', 'Refresh']);
  expect(replies.at(-1)?.card?.footer).toContain('Claude checks the goal after each turn');
  expect(replies.at(-1)?.content).toContain('Goal budget · 500 tokens left');
  // The goal's turn has its own card, since no Discord message started it.
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [goalTurn] });
  await until(() => h.payload('turn:' + b.threadId + ':' + goalTurn)?.content === 'Working…');
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'All 12 tests pass.', user_message_uuids: [goalTurn],
    usage: { input_tokens: 100, output_tokens: 20 }, modelUsage: {}, total_cost_usd: 0.1 });
  await until(() => h.store.goalCard(b.threadId)?.goal?.status === 'complete');
  expect(h.store.goalCard(b.threadId)?.goal?.tokensUsed).toBe(120);
  expect(h.payload('turn:' + b.threadId + ':' + goalTurn)).toMatchObject({ content: 'All 12 tests pass.', card: { footer: 'Claude Code SDK · claude-opus-5-5 · Complete' } });

  // A /goal typed in the thread is tracked too. An interrupted turn leaves it active; the stop-hook cap leaves it blocked.
  q.commands = ['goal'];
  await h.submit(b.channelId, '1101', '/goal The build is green');
  await until(() => q.received.length === 2 && h.store.goalCard(b.threadId)?.goal?.objective === 'The build is green');
  expect(h.store.goalCard(b.threadId)?.goal?.status).toBe('active');
  q.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['aborted'], user_message_uuids: [messageUuid('1101')],
    usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, total_cost_usd: 0.1 });
  await h.submit(b.channelId, '1102', 'Keep going');
  await until(() => q.received.length === 3);
  expect(h.store.goalCard(b.threadId)?.goal?.status).toBe('active');
  q.emit({ type: 'system', subtype: 'notification', key: 'stop-hook-block-cap', text: 'A hook blocked the turn from ending 9 consecutive times' });
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Still red.', user_message_uuids: [messageUuid('1102')],
    usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, total_cost_usd: 0.1 });
  await until(() => h.store.goalCard(b.threadId)?.goal?.status === 'blocked');
  await until(() => h.payload(h.store.goalCard(b.threadId)!.deliveryKey!)?.content.includes('too many times') === true);

  state = h.store.goalCard(b.threadId)!;
  expect(await h.bridge.serial(() => h.bridge.goalAction({ channelId: b.channelId, userId: 'owner', threadId: b.threadId, version: state.version, action: 'clear' }))).toContain('Goal cleared');
  await until(() => q.received.length === 4);
  expect(firstText(q.received[3]!)).toBe('/goal clear');
  expect(h.store.goalCard(b.threadId)?.goal).toBeNull();
});

test('allowedTools pre-approves tools for the session, as claude --allowedTools does', async () => {
  expect(readHarnessConfig({ claudeSdk: { ownerUserId: '100000000000000001', allowedTools: ['Bash', 'Edit'] } }, ['100000000000000001'], false)?.claudeSdk?.allowedTools).toEqual(['Bash', 'Edit']);
  expect(() => readHarnessConfig({ claudeSdk: { ownerUserId: '100000000000000001', allowedTools: [''] } }, ['100000000000000001'], false)).toThrow();
  const h = await host({ permissionMode: 'acceptEdits', allowedTools: ['Bash', 'WebFetch'] });
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  const report = await h.bridge.permissionMode(b.channelId, 'owner');
  expect(report).toContain('Accept edits');
  expect(report).toContain('All Bash commands');
  expect(report).toContain('WebFetch');
  await expect(h.bridge.permissionMode(b.channelId, 'other')).rejects.toThrow();
  expect(h.sdk.queries).toHaveLength(0);
  await h.submit(b.channelId, '695', 'Go');
  expect(h.sdk.queries[0]!.options).toMatchObject({ permissionMode: 'acceptEdits', allowedTools: ['Bash', 'WebFetch'] });
  expect(await h.bridge.permissionMode(b.channelId, 'owner', 'default')).toContain('All Bash commands');
  const changed = await h.bridge.permissionMode(b.channelId, 'owner');
  expect(changed).toContain('Default');
  expect(changed).toContain('All Bash commands');
  expect(h.sdk.queries).toHaveLength(1);
});

test('with allowBypassPermissions, a session can start in or switch to bypassPermissions', async () => {
  const h = await host({ allowBypassPermissions: true, permissionMode: 'bypassPermissions' });
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(b.channelId, '691', 'Go');
  expect(h.sdk.queries[0]!.options).toMatchObject({ permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true });
  expect(await h.bridge.permissionMode(b.channelId, 'owner', 'default')).toContain('Default');
  expect(await h.bridge.permissionMode(b.channelId, 'owner', 'bypassPermissions')).toContain('every tool runs without asking');
  expect(h.sdk.queries[0]!.calls).toEqual(expect.arrayContaining(['mode:default', 'mode:bypassPermissions']));
});

test('the usage card asks a running Claude process for the allowance and cost now, and keeps the last report when it cannot', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(b.channelId, '691', 'Start');
  const q = h.sdk.queries[0]!;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('691')] });
  q.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.25, resetsAt: 1_900_000_000 } });
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', user_message_uuids: [messageUuid('691')],
    usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, total_cost_usd: 0.5 });
  await until(() => h.payload('harness-reply:691')?.content === 'Done.');
  // An SDK without the query shows what the session last reported.
  expect((await h.bridge.usage(b.channelId, 'owner')).content).toContain('**5-hour allowance · 75% left**');

  // The live answer gives percentages and ISO times. Windows the card does not know are left out.
  q.liveUsage = async () => ({ session: { total_cost_usd: 0.75 }, rate_limits: { five_hour: { utilization: 40, resets_at: '2030-03-17T17:46:40.112574+00:00' },
    seven_day: { utilization: 10, resets_at: null }, seven_day_opus: null, seven_day_oauth_apps: { utilization: 99, resets_at: null }, extra_usage: { is_enabled: false } } });
  const fresh = await h.bridge.usage(b.channelId, 'owner');
  expect(q.calls).toContain('usage:{"skipBehaviors":true}');
  expect(fresh.content).toContain('**5-hour allowance · 60% left**');
  expect(fresh.content).toContain('Resets <t:1900000000:R>');
  expect(fresh.content).toContain('**Weekly allowance · 90% left**');
  expect(fresh.content).not.toContain('1% left');
  expect(fresh.content).toContain('$0.75 estimated');
  // Outside a session thread the same running process answers for the account.
  q.liveUsage = async () => ({ session: { total_cost_usd: 0.75 }, rate_limits: { five_hour: { utilization: 55, resets_at: null } } });
  expect((await h.bridge.usage('parent', 'owner')).content).toContain('**5-hour allowance · 45% left**');
  // A failing or absent answer changes nothing.
  q.liveUsage = async () => { throw new Error('not supported'); };
  expect((await h.bridge.usage(b.channelId, 'owner')).content).toContain('**5-hour allowance · 45% left**');
  q.liveUsage = async () => ({ session: {}, rate_limits: null });
  expect((await h.bridge.usage(b.channelId, 'owner')).content).toContain('**5-hour allowance · 45% left**');

  // The allowance is the account's: a session that has not answered yet shows what another session last reported, not an empty card.
  const other = '1c5a4d3b-0e2f-4a7b-9c8d-6e5f4a3b2c1d';
  h.sdk.sessions.push({ sessionId: other, summary: 'Second', lastModified: 2, cwd: h.dir });
  const second = await h.bridge.linkSession('claude-sdk/' + other, 'owner');
  const unused = (await h.bridge.usage(second.channelId, 'owner')).content;
  expect(unused).toContain('**5-hour allowance · 45% left**');
  expect(unused).not.toContain('$0.75');
});

test('when Claude moves a session to its fallback model the card and the session name that model, as a Codex reroute does', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(b.channelId, '671', 'Summarise the log');
  const q = h.sdk.queries[0]!;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-fable-5-2', user_message_uuids: [messageUuid('671')] });
  await until(() => h.payload('harness-reply:671')?.card?.footer === 'Claude Code SDK · claude-fable-5-2 · Working');
  const fallback = { type: 'system', subtype: 'model_refusal_fallback', trigger: 'refusal', direction: 'retry', original_model: 'claude-fable-5-2', fallback_model: 'claude-opus-5-5', request_id: null, content: '' };
  // A sub-agent's fallback does not change the session's model.
  q.emit({ ...fallback, scope: 'local' });
  await Bun.sleep(20);
  expect(h.store.binding(b.threadId)?.model).toBe('claude-fable-5-2');
  q.emit({ ...fallback, scope: 'session' });
  await until(() => h.payload('harness-reply:671')?.card?.footer === 'Claude Code SDK · claude-opus-5-5 · Working');
  expect(h.store.binding(b.threadId)?.model).toBe('claude-opus-5-5');
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', user_message_uuids: [messageUuid('671')], usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, total_cost_usd: 0 });
  await until(() => h.payload('harness-reply:671')?.card?.footer === 'Claude Code SDK · claude-opus-5-5 · Complete');
});

test('steer, stop, model and usage use the native SDK controls', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await expect(h.bridge.control({ channelId: b.channelId, action: 'stop', userId: 'owner', name: 'Alice', interactionId: 'x0' })).rejects.toThrow('This session has no active turn.');
  await h.submit(b.channelId, '701', 'Refactor');
  const q = h.sdk.queries[0]!;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('701')] });
  await until(() => h.payload('harness-reply:701')?.content === 'Working…');
  // An open permission request blocks Claude from reading the steer, so steering declines it.
  const blocked = (q.options.canUseTool as CanUseTool)('Bash', { command: 'make' }, { signal: new AbortController().signal, toolUseID: 'tb', requestId: 'rb' });
  await until(() => h.store.pendingApprovals().length === 1);
  const blockedToken = h.store.pendingApprovals()[0]!.token;
  expect(await h.bridge.control({ channelId: b.channelId, action: 'steer', text: 'Use small commits', userId: 'owner', name: 'Alice', interactionId: 'x1' })).toBe('Accepted');
  expect(await blocked).toMatchObject({ behavior: 'deny' });
  expect(h.store.approval(blockedToken)?.state).toBe('expired');
  expect(await h.bridge.control({ channelId: b.channelId, action: 'steer', text: 'Use small commits', userId: 'owner', name: 'Alice', interactionId: 'x1' })).toBe('Accepted');
  await until(() => q.received.length === 2);
  expect(q.received[1]).toMatchObject({ priority: 'now', message: { content: '[Discord steer: Alice; user ID: owner]\nUse small commits' } });
  // As the real SDK does, the steer aborts the running turn with an empty success and runs as its own turn.
  const steer = q.received[1]!.uuid!;
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [messageUuid('701')],
    usage: { input_tokens: 1, output_tokens: 0 }, modelUsage: {}, total_cost_usd: 0.4 });
  await until(() => h.payload('harness-reply:701')?.content === 'Steering…');
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [steer] });
  // Assistant messages without uuids belong to the running turn.
  q.emit({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'git add -p' } }] } });
  await until(() => h.payload('harness-reply:701')?.content === 'Running `git add -p`');
  expect(await h.bridge.control({ channelId: b.channelId, action: 'stop', userId: 'owner', name: 'Alice', interactionId: 'x2' })).toBe('Accepted');
  expect(q.calls).toContain('interrupt');
  q.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['aborted'], user_message_uuids: [steer],
    usage: { input_tokens: 0, output_tokens: 1 }, modelUsage: {}, total_cost_usd: 0.5 });
  // The CLI reports every window under unifiedWindows; the typed utilization appears only near a limit.
  q.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1_900_000_000,
    unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: 1_900_000_000 }, seven_day: { utilization: 0.5, resetsAt: 'soon' }, mystery: { utilization: 1 } } } });
  q.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'seven_day_opus', utilization: 0.9, resetsAt: 1_900_000_000_000 } });
  await until(() => h.payload('harness-reply:701')?.card?.footer === 'Claude Code SDK · claude-opus-5-5 · Interrupted');
  expect(h.payload('harness-reply:701')?.content).not.toContain('Turn failed');
  await expect(h.bridge.control({ channelId: b.channelId, action: 'stop', userId: 'owner', name: 'Alice', interactionId: 'x3' })).rejects.toThrow('This session has no active turn.');

  // An answer for a message this thread does not know lands on no card.
  await h.submit(b.channelId, '702', 'Next');
  await until(() => q.received.length === 3);
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Stray', user_message_uuids: [messageUuid('elsewhere')],
    usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, total_cost_usd: 0.5 });
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', user_message_uuids: [messageUuid('702')],
    usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, total_cost_usd: 0.5 });
  await until(() => h.payload('harness-reply:702')?.content === 'Done.');

  const picker = await h.bridge.modelPicker(b.channelId, 'owner');
  expect(picker.current).toEqual({ model: 'opus', effort: null, provider: null });
  expect(picker.models.map(m => m.model)).toEqual(['default', 'opus', 'sonnet']);
  const press = (shown: ModelPicker, action: ModelAction, value?: string) => {
    const ids = modelPickerPayload(shown).components[0]!.toJSON().components.filter(c => c.type === ComponentType.ActionRow).flatMap(c => c.components).flatMap(c => 'custom_id' in c ? [c.custom_id] : []);
    return h.bridge.modelAction(b.channelId, 'owner', parseModelControl(ids.find(id => parseModelControl(id).action === action)!), value);
  };
  const chosen = await press(picker, 'model', modelKey('sonnet'));
  const effort = await press(chosen, 'effort', 'high');
  const applied = await press(effort, 'apply');
  // Claude takes the change before its next response, so the receipt does not promise that a running turn is untouched.
  expect(applied.notice).toBe('Saved. It applies from the next response, also in a turn that is running.');
  expect(q.calls).toEqual(expect.arrayContaining(['setModel:sonnet', 'effort:high']));
  expect(applied.current).toEqual({ model: 'sonnet', effort: 'high', provider: null });
  expect(h.store.binding(b.threadId)).toMatchObject({ model: 'sonnet', reasoningEffort: 'high' });

  await until(() => true);
  const usage = await h.bridge.usage(b.channelId, 'owner');
  expect(usage.card?.title).toBe('Claude Code SDK usage');
  expect(usage.content).toContain('**5-hour allowance · 75% left**');
  expect(usage.content).toContain('Resets <t:1900000000:R>');
  expect(usage.content).toContain('**Opus · Weekly allowance · 10% left**');
  expect(usage.content).toContain('Weekly allowance · 50% left');
  expect(usage.content).not.toContain('mystery');
  expect(usage.content).toContain('**Context · 12.5% used**');
  expect(usage.content).toContain('$0.50 estimated');
  expect(usage.content).toContain('**Session tokens · 2 used**');
  expect((await h.bridge.usage('parent', 'owner')).content).toContain('5-hour allowance');

  // The report outlives the bridge process, as a Codex session's counters do. No Claude process is started to show it.
  const file = join(h.dir, 'restarted.sqlite');
  h.store.db.query('VACUUM INTO ?').run(file);
  await h.bridge.stop();
  const next = await host({}, { projectRoots: [h.dir] }, file);
  expect((await next.bridge.usage('parent', 'owner')).content).toContain('**5-hour allowance · 75% left**');
  const later = await next.bridge.usage(b.channelId, 'owner');
  expect(later.content).toContain('**Opus · Weekly allowance · 10% left**');
  expect(later.content).toContain('**Context · 12.5% used**');
  expect(later.content).toContain('$0.50 estimated');
  expect(later.content).toContain('**Session tokens · 2 used**');
  expect(next.sdk.queries).toHaveLength(0);
});

test('a crashed session leaves its in-flight input uncertain and the next message resumes with the chosen settings', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  h.store.saveBinding({ ...b, model: 'sonnet', reasoningEffort: 'high' });
  await h.submit(b.channelId, '801', 'Start');
  const first = h.sdk.queries[0]!;
  expect(first.options).toMatchObject({ model: 'sonnet', effort: 'high' });
  const verdict = (first.options.canUseTool as CanUseTool)('Bash', { command: 'rm -rf build' },
    { signal: new AbortController().signal, toolUseID: 't', requestId: 'r' });
  await until(() => h.store.pendingApprovals().length === 1);
  await h.submit(b.channelId, '802', 'Queued behind the first');
  first.fail(new Error('process exited'));
  expect(await verdict).toMatchObject({ behavior: 'deny' });
  await until(() => h.store.input('802')?.state === 'unknown');
  expect(h.store.pendingApprovals()).toHaveLength(0);
  // The first input was acknowledged by its waiting card, so it ends with the failure instead of uncertainty.
  expect(h.store.input('801')?.state).toBe('delivered');
  expect(h.payload('harness-reply:801')).toMatchObject({ content: 'Turn failed: The Claude session stopped: process exited. Send a message to continue.', card: { footer: 'Claude Code SDK · sonnet · high · Failed' } });
  expect(h.payload('uncertain:802')).toMatchObject({ replyTo: '802', content: 'Could not confirm that Claude received this message. It may already have acted on it. Check its latest reply before sending it again.' });
  expect(h.payload('uncertain:801')).toBeUndefined();
  await h.submit(b.channelId, '803', 'Try again');
  expect(h.sdk.queries).toHaveLength(2);
  expect(h.sdk.queries[1]!.options).toMatchObject({ resume: sid });
  h.sdk.open.add(sid);
  await h.bridge.stop();
  expect(h.sdk.queries[1]!.calls).toContain('close');
});

test('an uncertain message that Claude’s saved history holds is confirmed afterwards, as Codex history confirms one', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(b.channelId, '811', 'Start');
  await h.submit(b.channelId, '812', 'Read before the crash');
  // Claude wrote the second message to its history, but the process ended before it acknowledged it.
  let reads = 0;
  h.sdk.port.received = async () => { reads++; return h.sdk.history; };
  h.sdk.history.add(messageUuid('812'));
  h.sdk.queries[0]!.fail(new Error('process exited'));
  await until(() => h.store.input('812')?.state === 'delivered');
  expect(reads).toBe(1);
  expect(h.payload('uncertain:812')).toMatchObject({ replyTo: '812', content: 'Delivery of this message is confirmed. No need to resend it.' });
  // The first message is not in the history, so it stays uncertain.
  expect(h.store.input('811')?.state).toBe('unknown');
  expect(h.payload('uncertain:811')?.content).toStartWith('Could not confirm that Claude received this message.');
});

test('a Claude goal can be paused, resumed and capped by a token budget that the bridge enforces', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  const goal = () => h.store.goalCard(b.threadId)!.goal!;
  const act = (action: 'pause' | 'resume' | 'budget' | 'clear', input = {}) =>
    h.bridge.serial(() => h.bridge.goalAction({ channelId: b.channelId, userId: 'owner', threadId: b.threadId, version: h.store.goalCard(b.threadId)!.version, action, input }));
  await h.bridge.serial(() => h.bridge.showGoal(b.channelId, 'owner', staticReply('2000')));
  await h.bridge.serial(() => h.bridge.goalAction({ channelId: b.channelId, userId: 'owner', threadId: b.threadId, version: h.store.goalCard(b.threadId)!.version, action: 'create', input: { objective: 'The build is green' }, reply: staticReply('2001') }));
  const q = h.sdk.queries[0]!;
  await until(() => q.received.length === 1);
  const goalTurn = q.received[0]!.uuid!;
  expect(goal()).toMatchObject({ status: 'active', tokenBudget: null });
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [goalTurn] });
  const usage = { input_tokens: 10, cache_read_input_tokens: 60, cache_creation_input_tokens: 10, output_tokens: 20 };
  const respond = (id: string) => q.emit({ type: 'assistant', parent_tool_use_id: null, user_message_uuids: [goalTurn],
    message: { id, usage, content: [{ type: 'tool_use', name: 'Bash', input: { command: 'make' } }] } });
  respond('msg-1'); respond('msg-1');
  await until(() => h.payload('turn:' + b.threadId + ':' + goalTurn)?.content === 'Running `make`');

  // Pause: Claude reads a queued prompt only after the goal's turn ends, so the clear goes in at interrupt priority.
  expect(await act('pause')).toBe('Goal paused. Claude stops at its next tool boundary.');
  await until(() => q.received.length === 2);
  expect(q.received[1]).toMatchObject({ priority: 'now' });
  expect(firstText(q.received[1]!)).toBe('/goal clear');
  // Usage counts each response once, as it arrives.
  expect(goal()).toMatchObject({ status: 'paused', tokensUsed: 100 });
  expect(h.payload(h.store.goalCard(b.threadId)!.deliveryKey!)?.buttons?.map(x => x.label)).toEqual(['Resume', 'Edit budget', 'Clear', 'Refresh']);
  // The interrupted turn ends without an answer, and the paused goal is neither completed nor reactivated by it.
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [goalTurn], usage, modelUsage: {}, total_cost_usd: 0.01 });
  await until(() => h.payload('turn:' + b.threadId + ':' + goalTurn)?.card?.footer?.endsWith('Interrupted') === true);
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [q.received[1]!.uuid] });
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Goal cleared: The build is green', user_message_uuids: [q.received[1]!.uuid],
    usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, total_cost_usd: 0.01 });
  await Bun.sleep(30);
  // The goal card says Paused. Claude's own "Goal cleared" for the bridge's housekeeping message gets no card, as a Codex pause posts none.
  expect(h.payload('turn:' + b.threadId + ':' + q.received[1]!.uuid)).toBeUndefined();
  expect(goal()).toMatchObject({ status: 'paused', tokensUsed: 100 });

  // A budget below what is already used refuses to resume. Raising it allows it.
  expect(await act('budget', { budget: '80' })).toContain('Token budget set to 80');
  await expect(act('resume')).rejects.toThrow('used its token budget');
  await act('budget', { budget: '250' });
  expect(await act('resume')).toContain('Active');
  await until(() => q.received.length === 3);
  expect(firstText(q.received[2]!)).toBe('/goal The build is green');
  expect(q.received[2]!.priority).toBeUndefined();
  const resumed = q.received[2]!.uuid!;
  expect(goal()).toMatchObject({ status: 'active', tokenBudget: 250, tokensUsed: 100 });

  // The budget runs out mid-turn: the bridge stops the goal at once and keeps it for a later Resume.
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [resumed] });
  respond('msg-2');
  await Bun.sleep(20);
  // 200 of 250 tokens used: still within budget, and nothing is sent to Claude.
  expect(goal().status).toBe('active');
  expect(q.received).toHaveLength(3);
  respond('msg-3');
  await until(() => goal().status === 'budgetLimited');
  await until(() => q.received.length === 4);
  expect(q.received[3]).toMatchObject({ priority: 'now' });
  expect(firstText(q.received[3]!)).toBe('/goal clear');
  expect(goal().tokensUsed).toBe(300);
  expect(h.payload(h.store.goalCard(b.threadId)!.deliveryKey!)?.content).toContain('Increase or remove the budget, then choose Resume.');
  // Later responses of the interrupted turn send no second clear.
  respond('msg-4');
  await Bun.sleep(20);
  expect(q.received).toHaveLength(4);
  // If Claude fails to take the clear, that failure has a card.
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [resumed], usage, modelUsage: {}, total_cost_usd: 0 });
  await until(() => h.payload('turn:' + b.threadId + ':' + resumed)?.card?.footer?.endsWith('Interrupted') === true);
  q.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['boom'], user_message_uuids: [q.received[3]!.uuid],
    usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, total_cost_usd: 0 });
  await until(() => h.payload('turn:' + b.threadId + ':' + q.received[3]!.uuid)?.card?.footer?.endsWith('Failed') === true);
  await expect(act('resume')).rejects.toThrow('used its token budget');
  // A held goal survives a bridge restart as held: a new turn does not mark it active.
  expect(h.store.getMeta('claude-sdk:goal-held:' + b.threadId)).toBe('1');
  expect(await act('clear')).toContain('Goal cleared');
  expect(h.store.goalCard(b.threadId)?.goal).toBeNull();
  expect(h.store.getMeta('claude-sdk:goal-held:' + b.threadId)).toBe('');
});

test('a message sent during a Claude turn joins the turn when Claude reads it, and a restart then continues from it', async () => {
  const settings = { autoContinueAfterRestart: true };
  const h = await host(settings);
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  const marker = () => JSON.parse(h.store.getMeta('claude-sdk:running-turn:' + b.threadId) || '{}');
  await h.submit(b.channelId, '901', 'Work through the list');
  const q = h.sdk.queries[0]!;
  expect(q.options.extraArgs).toEqual({ 'replay-user-messages': null });
  const reads = (id: string) => q.emit({ type: 'user', isReplay: true, uuid: messageUuid(id), parent_tool_use_id: null, message: { role: 'user', content: 'x' } });
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('901')] });
  reads('901');
  await until(() => h.payload('harness-reply:901')?.content === 'Working…');
  expect(marker()).toMatchObject({ inputId: '901', cursor: '901' });

  // Sent during the turn: Claude has it, but has not read it yet.
  await h.submit(b.channelId, '902', 'Hello?');
  expect(h.store.input('902')?.state).toBe('queued');
  expect(h.payload('harness-reply:902')).toBeUndefined();
  // Claude reads it at its next tool call. Its card takes over the turn and the earlier card points to it.
  reads('902');
  await until(() => h.payload('harness-reply:902')?.content === 'Working…');
  expect(h.store.input('902')?.state).toBe('delivered');
  expect(h.payload('harness-reply:901')).toMatchObject({ content: 'Carrying on under a later message in this thread.', card: { footer: 'Claude Code SDK · claude-opus-5-5 · Working' } });
  expect(marker()).toMatchObject({ inputId: '902', cursor: '902', attempt: 0 });
  q.emit({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'make' } }] } });
  await until(() => h.payload('harness-reply:902')?.content === 'Running `make`');
  // Reading it twice, or a message of another session, changes nothing.
  reads('902'); reads('elsewhere');

  // A stop now leaves no doubt about the message, pauses its card, and the restart continues from it.
  await h.bridge.stop();
  expect(h.payload('uncertain:902')).toBeUndefined();
  expect(h.payload('harness-reply:902')?.content).toBe('Diswarm stopped during this turn. It continues when Diswarm is back.');
  // The paused card is sent before the bridge is gone, so Discord does not go on showing a turn at work.
  expect(h.deliveries.at(-1)?.delivery.content).toBe('Diswarm stopped during this turn. It continues when Diswarm is back.');
  const file = join(h.dir, 'restarted.sqlite');
  h.store.db.query('VACUUM INTO ?').run(file);
  const next = await host(settings, { projectRoots: [h.dir] }, file);
  expect(savedWait(next.store)).toMatchObject({ inputId: '902', cursor: '902', attempt: 1, reason: 'restart' });
  await until(() => next.sdk.queries[0]?.received.length === 1);
  const wait = savedWait(next.store)!;
  next.sdk.queries[0]!.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [wait.token] });
  next.sdk.queries[0]!.emit({ type: 'result', subtype: 'success', is_error: false, result: 'All done.', user_message_uuids: [wait.token], usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, total_cost_usd: 0 });
  await until(() => next.payload('harness-reply:902')?.content === 'All done.');
}, 20000);

test('the working card shows what Claude says between steps, as a Codex card shows its commentary', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(b.channelId, '821', 'Fix the parser');
  const q = h.sdk.queries[0]!;
  const turn = messageUuid('821');
  const says = (parent: string | null, ...content: object[]) => q.emit({ type: 'assistant', parent_tool_use_id: parent, user_message_uuids: [turn], message: { id: 'm' + Math.random(), content } });
  const card = () => h.payload('harness-reply:821');
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [turn] });
  await until(() => card()?.content === 'Working…');
  says(null, { type: 'text', text: 'The date handling looks wrong. Checking the tests first.' });
  await until(() => card()?.content === 'The date handling looks wrong. Checking the tests first.');
  expect(card()?.card?.footer).toBe('Claude Code SDK · claude-opus-5-5 · Working');
  // Thinking alone changes nothing. A tool call usually follows at once, so what was said stays above the tool in use.
  says(null, { type: 'thinking', thinking: '' });
  await Bun.sleep(20);
  expect(card()?.content).toBe('The date handling looks wrong. Checking the tests first.');
  says(null, { type: 'tool_use', id: 't0', name: 'Bash', input: { command: 'ls test' } });
  await until(() => card()?.content === 'The date handling looks wrong. Checking the tests first.\n\n-# Running `ls test`');
  says(null, { type: 'text', text: 'Running them now.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'bun test' } });
  await until(() => card()?.content === 'Running them now.\n\n-# Running `bun test`');
  // A sub-agent's card shows what it says, too.
  says(null, { type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: 'Look at the dates' } });
  says('agent-1', { type: 'text', text: 'The parser drops the time zone.' });
  await until(() => h.payload('turn:' + b.threadId + ':agent-agent-1')?.content === 'The parser drops the time zone.');
  // Long commentary is shortened on the card, and the final answer still ends the turn.
  says(null, { type: 'text', text: 'x'.repeat(4000) });
  await until(() => (card()?.content.length ?? 0) > 1000);
  expect(card()!.content.length).toBeLessThanOrEqual(1500);
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Fixed.', user_message_uuids: [turn], usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, total_cost_usd: 0 });
  await until(() => card()?.card?.footer === 'Claude Code SDK · claude-opus-5-5 · Complete');
  expect(card()?.content).toBe('Fixed.');
  // The next turn starts with a clean card: nothing said in the earlier turn carries over.
  await h.submit(b.channelId, '822', 'And the docs');
  const next = messageUuid('822');
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [next] });
  q.emit({ type: 'assistant', parent_tool_use_id: null, user_message_uuids: [next], message: { id: 'n1', content: [{ type: 'tool_use', id: 't9', name: 'Bash', input: { command: 'ls docs' } }] } });
  await until(() => h.payload('harness-reply:822')?.content === 'Running `ls docs`');
});

test('when a Stop hook keeps a Claude turn going, the answer Claude gave is posted as its own card, as each turn of a Codex goal is', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(b.channelId, '811', 'Work through the list');
  const q = h.sdk.queries[0]!;
  const turn = messageUuid('811');
  const reports = () => h.store.db.query<{ payload: string }, [string]>("SELECT payload FROM outbox WHERE key LIKE ? ORDER BY rowid").all('turn:' + b.threadId + ':report-%')
    .map(row => JSON.parse(row.payload) as Delivery);
  const says = (...content: object[]) => q.emit({ type: 'assistant', parent_tool_use_id: null, user_message_uuids: [turn], message: { id: 'm' + Math.random(), content } });
  const hook = () => q.emit({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: 'Stop hook feedback:\nThe goal is not met yet.' }] } });
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [turn] });
  // Text before a tool call is commentary, and a line the /goal command writes itself is not Claude's. Neither is an answer.
  says({ type: 'text', text: 'Let me look.' });
  says({ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } });
  q.emit({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a.txt' }] } });
  says({ type: 'text', text: 'Not part of the answer.' });
  q.emit({ type: 'assistant', parent_tool_use_id: null, user_message_uuids: [turn], message: { id: 'm0', model: '<synthetic>', content: [{ type: 'text', text: 'Goal set: finish the list' }] } });
  says({ type: 'thinking', thinking: '…' });
  says({ type: 'text', text: 'Item one is done.' });
  says({ type: 'text', text: 'Two remain.' });
  hook();
  await until(() => reports().length === 1);
  expect(reports()[0]).toMatchObject({ content: 'Item one is done.\n\nTwo remain.', card: { footer: 'Claude Code SDK · claude-opus-5-5 · Complete' } });
  // The turn's own card keeps following the work.
  says({ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'make' } });
  await until(() => h.payload('harness-reply:811')?.content === 'Running `make`');
  // A block with nothing said since the last tool call posts nothing.
  hook();
  says({ type: 'text', text: 'Everything is done.' });
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Everything is done.', user_message_uuids: [turn], usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, total_cost_usd: 0 });
  await until(() => h.payload('harness-reply:811')?.content === 'Everything is done.');
  // The final answer is the turn's card alone, and is not posted a second time when a later turn is blocked.
  await h.submit(b.channelId, '812', 'One more');
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('812')] });
  hook();
  await Bun.sleep(30);
  expect(reports()).toHaveLength(1);
});

test('a Claude sub-agent gets its own card that follows its work and ends with its report', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(b.channelId, '801', 'Find where the parser handles dates');
  const q = h.sdk.queries[0]!;
  const turn = messageUuid('801');
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [turn] });
  q.emit({ type: 'assistant', parent_tool_use_id: null, user_message_uuids: [turn], message: { id: 'm1', content: [
    { type: 'tool_use', id: 'agent-1', name: 'Agent', input: { subagent_type: 'Explore', description: 'Find the date parser', prompt: 'Look for it' } },
    { type: 'tool_use', id: 'agent-2', name: 'Agent', input: { description: 'Check the tests' } }] } });
  const card = (id: string) => h.payload('turn:' + b.threadId + ':agent-' + id);
  q.emit({ type: 'assistant', parent_tool_use_id: 'agent-1', message: { id: 'm2', content: [{ type: 'tool_use', name: 'Grep', input: { pattern: 'parseDate' } }] } });
  await until(() => card('agent-1')?.content === 'Using `Grep` · `parseDate`');
  expect(card('agent-1')?.card?.footer).toBe('Agent · Explore · Find the date parser · claude-opus-5-5 · Working');
  // The parent's own card is not replaced by the sub-agent's activity.
  expect(h.payload('harness-reply:801')?.content).toBe('Coordinating agents…');
  q.emit({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'agent-1', content: [{ type: 'text', text: 'Dates are parsed in src/dates.ts.' }] }] } });
  await until(() => card('agent-1')?.card?.footer === 'Agent · Explore · Find the date parser · claude-opus-5-5 · Complete');
  expect(card('agent-1')?.content).toBe('Dates are parsed in src/dates.ts.');
  // Claude Code frames a report for the model. The card shows the report only.
  const framed = '<tools-used-before-summary>Bash</tools-used-before-summary>\n  \n[Subagent hand-back] The text below is the final report of a subagent. The report follows:\n'
    + '  **Files:** `notes.txt`\n  \n  ```\n  hello\n  ```\nagentId: a9f82 (use SendMessage to continue this agent)\n<usage>subagent_tokens: 20081\ntool_uses: 1</usage>';
  expect(agentReport(framed)).toBe('**Files:** `notes.txt`\n\n```\nhello\n```');
  expect(agentReport('  Plain report\n')).toBe('Plain report');
  // A sub-agent that fails says so, and one still running when the session stops is closed with the reason.
  q.emit({ type: 'assistant', parent_tool_use_id: 'agent-2', message: { id: 'm3', content: [{ type: 'text', text: 'Looking' }] } });
  await until(() => card('agent-2')?.card?.footer === 'Agent · Check the tests · claude-opus-5-5 · Working');
  q.fail(new Error('process exited'));
  await until(() => card('agent-2')?.card?.footer?.endsWith('Failed') === true);
  expect(card('agent-2')?.content).toContain('process exited');
});

test('a Claude sub-agent sent to the background keeps its card working until its task reports, without the launch notice', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(b.channelId, '811', 'Count the words in the background');
  const q = h.sdk.queries[0]!;
  const turn = messageUuid('811');
  const card = (id: string) => h.payload('turn:' + b.threadId + ':agent-' + id);
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [turn] });
  q.emit({ type: 'assistant', parent_tool_use_id: null, user_message_uuids: [turn], message: { id: 'm1', content: [
    { type: 'tool_use', id: 'agent-bg', name: 'Agent', input: { subagent_type: 'general-purpose', description: 'Count words', prompt: 'Count', run_in_background: true } },
    { type: 'tool_use', id: 'agent-later', name: 'Agent', input: { description: 'Read the docs' } }] } });
  q.emit({ type: 'system', subtype: 'task_started', task_id: 'task-bg', tool_use_id: 'agent-bg', is_backgrounded: true, description: 'Count words' });
  await until(() => card('agent-bg')?.content === 'Running in the background…');
  // The tool result of a background launch is Claude Code's notice for the model, not the sub-agent's report.
  const notice = 'Async agent launched successfully. (This tool result is internal metadata.)\nagentId: task-bg';
  q.emit({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'agent-bg', content: [{ type: 'text', text: notice }] }] } });
  q.emit({ type: 'assistant', parent_tool_use_id: 'agent-bg', message: { id: 'm2', content: [{ type: 'text', text: 'Counting.' }] } });
  await until(() => card('agent-bg')?.content === 'Counting.');
  expect(card('agent-bg')?.card?.footer).toBe('Agent · general-purpose · Count words · claude-opus-5-5 · Working');
  q.emit({ type: 'system', subtype: 'task_notification', task_id: 'task-bg', tool_use_id: 'agent-bg', status: 'completed', summary: 'Seven words.', output_file: '/unused' });
  await until(() => card('agent-bg')?.card?.footer?.endsWith('Complete') === true);
  expect(card('agent-bg')?.content).toBe('Seven words.');
  // A foreground sub-agent moved to the background follows its task the same way, and one that is stopped says so.
  q.emit({ type: 'system', subtype: 'task_started', task_id: 'task-later', tool_use_id: 'agent-later', is_backgrounded: false, description: 'Read the docs' });
  q.emit({ type: 'system', subtype: 'task_updated', task_id: 'task-later', patch: { is_backgrounded: true } });
  await until(() => card('agent-later')?.content === 'Running in the background…');
  q.emit({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'agent-later', content: [{ type: 'text', text: 'Running in the background.' }] }] } });
  q.emit({ type: 'system', subtype: 'task_notification', task_id: 'task-later', status: 'stopped', summary: '', output_file: '/unused' });
  await until(() => card('agent-later')?.card?.footer?.endsWith('Interrupted') === true);
  expect(card('agent-later')?.content).toBe('Stopped.');
});

test('with autoContinueAfterRestart a turn cut off by a bridge restart continues in the same session and on the same card', async () => {
  const settings = { autoContinueAfterRestart: true };
  const h = await limitedSession(settings);
  const thread = h.binding.threadId; const marker = 'claude-sdk:running-turn:' + thread;
  h.query.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('501')] });
  await until(() => h.payload('harness-reply:501')?.content === 'Working…');
  expect(JSON.parse(h.store.getMeta(marker)!)).toEqual({ inputId: '501', cursor: '501', attempt: 0, since: expect.any(Number) });
  const copy = async (name: string) => { const file = join(h.dir, name + '.sqlite'); h.store.db.query('VACUUM INTO ?').run(file); return file; };
  // A crash leaves the card as it was. A clean stop says the turn is paused, not failed.
  const crashed = await copy('crashed');
  await h.bridge.stop();
  expect(h.payload('harness-reply:501')).toMatchObject({ content: 'Diswarm stopped during this turn. It continues when Diswarm is back.', card: { footer: 'Claude Code SDK · claude-opus-5-5 · Paused' } });
  const stopped = await copy('stopped');
  // Each scenario below restarts on its own copy of the crashed state.
  const again = (name: string) => { const file = join(h.dir, name + '.sqlite'); copyFileSync(crashed, file); return file; };
  const whenOff = again('off'); const whenNewer = again('newer'); const whenBusy = again('busy');
  // A stop without the setting reports the turn as failed. Turning the setting on before the restart still continues it on that card.
  const reported = again('reported');
  const earlier = new Store(reported);
  earlier.publishResponse(h.binding, { messageId: '501' }, { status: 'failed', text: '', error: 'Diswarm stopped.' });
  expect(JSON.parse(earlier.db.query<{ payload: string }, []>("SELECT payload FROM outbox WHERE key='harness-reply:501'").get()!.payload).content).toBe('Turn failed: Diswarm stopped.');
  earlier.close();
  // The same holds for a card that an earlier stop left as interrupted.
  const lost = again('lost');
  const before = new Store(lost);
  before.publishResponse(h.binding, { messageId: '501' }, { status: 'interrupted', text: 'Diswarm lost contact after dispatching the continuation.' });
  before.close();

  for (const file of [crashed, stopped, reported, lost]) {
    const next = await host(settings, { projectRoots: [h.dir] }, file);
    const wait = savedWait(next.store)!;
    expect(wait).toMatchObject({ inputId: '501', cursor: '501', attempt: 1, phase: 'waiting', reason: 'restart' });
    expect(next.payload('harness-reply:501')).toMatchObject({ content: 'Diswarm restarted during this turn. Continuing it shortly (attempt 1 of 3).',
      buttons: [{ id: 'dx:cancel-continue:' + wait.token, label: 'Cancel' }] });
    expect(next.store.getMeta(marker)).toBe('');
    await eventually(() => next.sdk.queries[0]?.received.length === 1);
    const q = next.sdk.queries[0]!;
    expect(q.options.resume).toBe(sid);
    expect(q.received[0]).toMatchObject({ uuid: wait.token, message: { content: 'Continue the interrupted task from where you left off.' } });
    expect(next.payload('harness-reply:501')?.content).toBe('Diswarm is back. Waiting for Claude to continue the turn.');
    // The continued turn answers on the original card and settles the wait.
    q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [wait.token] });
    await until(() => JSON.parse(next.store.getMeta(marker) || '{}').attempt === 1);
    q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Finished after the restart.', user_message_uuids: [wait.token],
      usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, total_cost_usd: 0.01 });
    await until(() => next.payload('harness-reply:501')?.content === 'Finished after the restart.');
    expect(next.payload('harness-reply:501')?.card?.footer).toBe('Claude Code SDK · claude-opus-5-5 · Complete');
    expect(savedWait(next.store)).toBeNull();
    expect(next.store.getMeta(marker)).toBe('');
  }

  // The Claude process of the stopped bridge may still be exiting and hold the session. The continuation waits for it.
  const busy = await host(settings, { projectRoots: [h.dir] }, whenBusy);
  busy.sdk.open.add(sid);
  await Bun.sleep(900);
  expect(savedWait(busy.store)).toMatchObject({ phase: 'waiting' });
  expect(busy.sdk.queries).toHaveLength(0);
  busy.sdk.open.delete(sid);
  await eventually(() => busy.sdk.queries[0]?.received.length === 1);
  expect(savedWait(busy.store)).toMatchObject({ phase: 'dispatched' });

  // A second restart during the continued turn pauses the card again and continues once more, counting the attempt.
  const first = savedWait(busy.store)!;
  busy.sdk.queries[0]!.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [first.token] });
  await until(() => JSON.parse(busy.store.getMeta(marker) || '{}').attempt === 1);
  await busy.bridge.stop();
  expect(busy.payload('harness-reply:501')).toMatchObject({ content: 'Diswarm stopped during this turn. It continues when Diswarm is back.', card: { footer: 'Claude Code SDK · claude-opus-5-5 · Paused' } });
  const twice = join(h.dir, 'twice.sqlite');
  busy.store.db.query('VACUUM INTO ?').run(twice);
  const third = await host(settings, { projectRoots: [h.dir] }, twice);
  expect(savedWait(third.store)).toMatchObject({ inputId: '501', attempt: 2, phase: 'waiting', reason: 'restart' });
  expect(third.payload('harness-reply:501')?.content).toBe('Diswarm restarted during this turn. Continuing it shortly (attempt 2 of 3).');
  await eventually(() => third.sdk.queries[0]?.received.length === 1);
  expect(third.payload('harness-reply:501')?.content).toBe('Diswarm is back. Waiting for Claude to continue the turn.');

  // Off by default: the card says what happened and nothing is sent.
  const off = await host({}, { projectRoots: [h.dir] }, whenOff);
  expect(off.payload('harness-reply:501')?.content).toContain('Diswarm restarted during this turn. Send a message to continue.');
  expect(savedWait(off.store)).toBeNull();
  // A message sent while the bridge was down supersedes the continuation.
  const newer = await host(settings, { projectRoots: [h.dir] }, whenNewer);
  newer.chat.hasUserInputAfter = async () => true;
  await eventually(() => !savedWait(newer.store));
  expect(newer.payload('harness-reply:501')?.content).toContain('newer message superseded');
  expect(newer.sdk.queries).toHaveLength(0);
  // Three continuations in a row is the limit, which stops a turn that keeps bringing the bridge down.
  h.store.setMeta(marker, JSON.stringify({ inputId: '501', cursor: '501', attempt: 3, since: Date.now() - 60_000 }));
  const capped = await host(settings, { projectRoots: [h.dir] }, await copy('capped'));
  expect(savedWait(capped.store)).toBeNull();
  expect(capped.payload('harness-reply:501')?.content).toContain('Send a message to continue.');
  // A turn that had worked for ten minutes since its last continuation starts the count again, so a long task outlives any number of restarts.
  h.store.setMeta(marker, JSON.stringify({ inputId: '501', cursor: '501', attempt: 3, since: Date.now() - 11 * 60_000 }));
  const settled = await host(settings, { projectRoots: [h.dir] }, await copy('settled'));
  expect(savedWait(settled.store)).toMatchObject({ inputId: '501', attempt: 1, phase: 'waiting', reason: 'restart' });
  expect(settled.payload('harness-reply:501')?.content).toBe('Diswarm restarted during this turn. Continuing it shortly (attempt 1 of 3).');
}, 30000);

test('a session’s remembered approvals keep the newest two hundred rules', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(b.channelId, '1301', 'Go');
  const q = h.sdk.queries[0]!;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('1301')] });
  const rules = Array.from({ length: 250 }, (_, i) => ({ toolName: 'Bash', ruleContent: 'cmd-' + i + ':*' }));
  const verdict = (q.options.canUseTool as CanUseTool)('Bash', { command: 'cmd-0' }, { signal: new AbortController().signal, toolUseID: 'g1', requestId: 'r1',
    suggestions: [{ type: 'addRules', behavior: 'allow', destination: 'session', rules }] });
  await until(() => h.store.pendingApprovals().length === 1);
  await h.bridge.decide({ token: h.store.pendingApprovals()[0]!.token, action: 'acceptForSession', channelId: b.channelId, userId: 'owner', interactionId: 'i1' });
  await verdict;
  const saved = JSON.parse(h.store.getMeta('claude-sdk:session-grants:' + b.threadId)!) as { tools: string[] };
  expect(saved.tools).toHaveLength(200);
  expect([saved.tools[0], saved.tools.at(-1)]).toEqual(['Bash(cmd-50:*)', 'Bash(cmd-249:*)']);
});

test('a Claude message that names a message Diswarm did not send changes no card', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(b.channelId, '1311', 'Go');
  const q = h.sdk.queries[0]!;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('1311')] });
  await until(() => h.payload('harness-reply:1311')?.content === 'Working…');
  const stranger = [crypto.randomUUID()];
  q.emit({ type: 'assistant', parent_tool_use_id: null, user_message_uuids: stranger, message: { id: 'm1', content: [{ type: 'text', text: 'For another conversation.' }] } });
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'For another conversation.', user_message_uuids: stranger, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, total_cost_usd: 0 });
  await Bun.sleep(30);
  expect(h.payload('harness-reply:1311')).toMatchObject({ content: 'Working…', card: { footer: expect.stringContaining('Working') } });
  expect(h.store.db.query<{ n: number }, []>("SELECT count(*) n FROM outbox WHERE key LIKE 'harness-reply:%' OR key LIKE 'turn:%'").get()!.n).toBe(1);
});

test('the goal card offers a new goal only when none is being pursued, so a goal is never replaced mid-turn', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  const create = (objective: string, id: string) => h.bridge.serial(() => h.bridge.goalAction({ channelId: b.channelId, userId: 'owner', threadId: b.threadId, version: h.store.goalCard(b.threadId)!.version, action: 'create', input: { objective }, reply: staticReply(id) }));
  await h.bridge.serial(() => h.bridge.showGoal(b.channelId, 'owner', staticReply('1320')));
  await create('The build is green', '1321');
  const q = h.sdk.queries[0]!;
  await until(() => q.received.length === 1);
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [q.received[0]!.uuid!] });
  await expect(create('The docs are current', '1322')).rejects.toThrow('The goal changed since this control was opened');
  expect(q.received).toHaveLength(1);
});

test('a Claude session counts as open elsewhere only for a live process other than this one', async () => {
  const dir = mkdtempSync('/tmp/dx-claude-registry-');
  const before = process.env.CLAUDE_CONFIG_DIR;
  try {
    mkdirSync(join(dir, 'sessions'));
    const exited = Bun.spawnSync(['true']).pid; const entry = (name: string, body: unknown) => writeFileSync(join(dir, 'sessions', name), typeof body === 'string' ? body : JSON.stringify(body));
    entry(process.ppid + '.json', { sessionId: 'held-by-a-live-process', pid: process.ppid });
    entry(exited + '.json', { sessionId: 'held-by-an-exited-process', pid: exited });
    entry(process.pid + '.json', { sessionId: 'held-by-this-process', pid: process.pid });
    entry('1.json', '{ not json');
    entry('notes.json', { sessionId: 'held-by-a-live-process', pid: process.ppid });
    process.env.CLAUDE_CONFIG_DIR = dir;
    expect([await openInClaudeProcess('held-by-a-live-process'), await openInClaudeProcess('held-by-an-exited-process'), await openInClaudeProcess('held-by-this-process'), await openInClaudeProcess('held-by-nobody')])
      .toEqual([true, false, false, false]);
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a turn Claude starts by itself, when background work it left running finishes, gets a card of its own', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(b.channelId, '1401', 'Start the tests in the background');
  const q = h.sdk.queries[0]!; const u = [messageUuid('1401')];
  const own = () => h.store.db.query<{ payload: string }, []>("SELECT payload FROM outbox WHERE key LIKE 'turn:%own-%'").all().map(r => JSON.parse(r.payload) as Delivery);
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: u });
  q.emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'bun test' }] });
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Started.', user_message_uuids: u, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, total_cost_usd: 0 });
  // The answer says the work goes on, so the thread is not left looking finished and silent.
  await until(() => h.payload('harness-reply:1401')?.content === 'Started.\n\n-# A background task is still running. Claude carries on in this thread when it finishes.');
  expect(own()).toEqual([]);
  // The task ends; Claude starts a turn that names no Discord message.
  q.emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' });
  await until(() => own().at(-1)?.content === 'Working…');
  q.emit({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', content: [{ type: 'text', text: 'The tests passed.' }] } });
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'The tests passed.', usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, total_cost_usd: 0 });
  await until(() => own().at(-1)?.card?.footer?.endsWith('Complete') === true);
  expect(own()).toHaveLength(1);
  expect(own()[0]!.content).toBe('The tests passed.');
  // The first card is left as it was.
  expect(h.payload('harness-reply:1401')?.content).toStartWith('Started.');
});
