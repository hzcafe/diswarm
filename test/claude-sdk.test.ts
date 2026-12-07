import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanUseTool, Options, PermissionResult, PermissionUpdate, Query, SDKMessage, SDKSessionInfo, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { Bridge } from '../src/bridge.js';
import { Store } from '../src/store.js';
import { ClaudeSdkSessions, messageUuid, type ClaudeSdkConfig, type ClaudeSdkPort } from '../src/claude-sdk.js';
import { readHarnessConfig } from '../src/harness-config.js';
import type { Config } from '../src/config.js';
import type { ChatPort, CodexPort, Delivery } from '../src/types.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const sid = '0b4f3c2a-9d1e-4f6a-8b7c-5d4e3f2a1b0c';
const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
};

/** One fake `query()`: records input and control calls; the test emits SDK messages. */
class FakeQuery {
  received: SDKUserMessage[] = [];
  calls: string[] = [];
  commands: string[] = [];
  private queue: SDKMessage[] = [];
  private wake?: () => void;
  private ended = false;
  private failure?: Error;
  constructor(readonly options: Options, prompt: AsyncIterable<SDKUserMessage>) {
    void (async () => { for await (const m of prompt) this.received.push(m); })();
  }
  emit(message: Partial<SDKMessage> & { type: string }) { this.queue.push(message as SDKMessage); this.wake?.(); }
  fail(error: Error) { this.failure = error; this.wake?.(); }
  async *messages(): AsyncGenerator<SDKMessage, void> {
    for (;;) {
      while (this.queue.length) yield this.queue.shift()!;
      if (this.failure) throw this.failure;
      if (this.ended) return;
      await new Promise<void>(r => { this.wake = r; });
    }
  }
  asQuery(): Query {
    const generator = this.messages();
    return Object.assign(generator, {
      interrupt: async () => { this.calls.push('interrupt'); return undefined; },
      setModel: async (m?: string) => { this.calls.push('setModel:' + m); },
      applyFlagSettings: async (s: { effortLevel?: string | null }) => { this.calls.push('effort:' + s.effortLevel); },
      supportedModels: async () => [
        { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default', description: 'Recommended', supportedEffortLevels: ['low', 'medium', 'high'] },
        { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus', description: 'Most capable', supportedEffortLevels: ['low', 'medium', 'high'] },
        { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet', description: 'Fast', supportedEffortLevels: ['low', 'high'] },
      ],
      getContextUsage: async () => ({ percentage: 12.5, maxTokens: 1_000_000 }),
      supportedCommands: async () => { this.calls.push('supportedCommands'); return this.commands.map(name => ({ name, description: '', argumentHint: '' })); },
      setPermissionMode: async (mode: string) => { this.calls.push('mode:' + mode); },
      close: () => { this.calls.push('close'); this.ended = true; this.wake?.(); },
    }) as unknown as Query;
  }
}

function fakeSdk() {
  const queries: FakeQuery[] = [];
  const sessions: SDKSessionInfo[] = [];
  const open = new Set<string>();
  const port: ClaudeSdkPort = {
    async query(prompt, options) { const q = new FakeQuery(options, prompt); queries.push(q); return q.asQuery(); },
    async listSessions() { return sessions; },
    async openElsewhere(id) { return open.has(id); },
  };
  return { port, queries, sessions, open };
}

async function host(settings: Partial<ClaudeSdkConfig> = {}, overrides: Partial<Config> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'diswarm-sdk-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const config: Config = { stateDir: dir, guildId: 'guild', channelId: 'parent', projectRoots: [dir], allowedUserIds: ['owner', 'other'],
    approverUserIds: ['owner', 'other'], autoDiscover: false, socketPath: '/unused', harnesses: { codex: { enabled: false } }, ...overrides };
  const deliveries: Array<{ key?: string; delivery: Delivery }> = [];
  const chat: ChatPort = { createThread: async t => 'discord/' + t.id, checkThread: async () => {},
    send: async (_c, d) => { deliveries.push({ delivery: d }); return { id: String(deliveries.length), approvalReview: d.approvalReview }; },
    edit: async (_c, _id, d) => { deliveries.push({ delivery: d }); return { approvalReview: d.approvalReview }; } };
  const never = () => { throw Error('Codex was contacted.'); };
  const codex = Object.assign(new EventEmitter(), { epoch: 'codex', connected: false, request: async () => never(), respond: async () => never() }) as CodexPort;
  const store = new Store(join(dir, 'state.sqlite'));
  const bridge = new Bridge(config, codex, store, chat, () => {});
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
  const submit = (channel: string, id: string, text: string, actor = 'owner') => bridge.serial(() => bridge.submit(channel, id, actor, 'Alice', text));
  return { dir, bridge, store, sdk, harness, deliveries, payload, submit };
}

test('the configuration enables the SDK harness for an allowed owner and counts it as a Codex replacement', () => {
  const owner = '100000000000000001';
  expect(readHarnessConfig({ codex: { enabled: false }, claudeSdk: { ownerUserId: owner } }, [owner], false)?.claudeSdk).toEqual({ ownerUserId: owner });
  expect(() => readHarnessConfig({ claudeSdk: { ownerUserId: owner } }, [], false)).toThrow('allowed');
  expect(() => readHarnessConfig({ claudeSdk: { ownerUserId: owner, executable: 'claude' } }, [owner], false)).toThrow();
  expect(() => readHarnessConfig({ claudeSdk: { ownerUserId: owner, permissionMode: 'bypassPermissions' } }, [owner], false)).toThrow('allowBypassPermissions');
  expect(readHarnessConfig({ claudeSdk: { ownerUserId: owner, permissionMode: 'bypassPermissions', allowBypassPermissions: true } }, [owner], false)?.claudeSdk)
    .toMatchObject({ permissionMode: 'bypassPermissions', allowBypassPermissions: true });
  expect(() => readHarnessConfig({ claudeSdk: { ownerUserId: owner, allowBypassPermissions: false } }, [owner], false)).toThrow();
});

test('saved sessions are discoverable, and linking refuses sessions open elsewhere or linked through Channels', async () => {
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
  h.store.saveBinding({ ...b, threadId: 'claude/' + sid, channelId: 'other', harness: { id: 'claude', nativeId: sid, name: 'Claude Code', owner: 'owner' } });
  expect(await h.bridge.availableSessions('owner')).toEqual([]);
});

test('with autoDiscover, sessions created since discovery began are linked once no terminal has them open', async () => {
  const h = await host({}, { autoDiscover: true });
  const since = Number(h.store.getMeta('claude-sdk:discover-since'));
  expect(since).toBeGreaterThan(0);
  const id = (n: number) => sid.slice(0, -2) + String(n).padStart(2, '0');
  h.sdk.sessions.push(
    { sessionId: id(11), summary: 'New in a terminal', lastModified: since + 5, createdAt: since + 1, cwd: h.dir },
    { sessionId: id(12), summary: 'Still open in a terminal', lastModified: since + 5, createdAt: since + 2, cwd: h.dir },
    { sessionId: id(13), summary: 'Outside the project roots', lastModified: since + 5, createdAt: since + 3, cwd: '/elsewhere' },
    { sessionId: id(14), summary: 'Archived', lastModified: since + 5, createdAt: since + 4, cwd: h.dir, archived: true });
  h.sdk.open.add(id(12));
  await h.harness.discover();
  // The session saved before discovery began stays a manual link.
  expect(h.store.bindings().map(b => b.threadId).sort()).toEqual(['claude-sdk/' + id(11)]);
  expect(h.store.binding('claude-sdk/' + id(11))).toMatchObject({ label: 'New in a terminal', harness: { id: 'claude-sdk', owner: 'owner' } });
  h.sdk.open.delete(id(12));
  await h.harness.discover();
  expect(h.store.bindings().map(b => b.threadId).sort()).toEqual(['claude-sdk/' + id(11), 'claude-sdk/' + id(12)]);
  // A restart keeps the original start time, so the backlog is never swept in later.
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
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' } as never);
  q.emit({ type: 'assistant', parent_tool_use_id: null, user_message_uuids: [messageUuid('501')],
    message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } } as never);
  await until(() => h.payload('harness-reply:501')?.card?.footer === 'Claude Code SDK · claude-opus-5-5 · Working');
  expect(h.payload('harness-reply:501')?.content).toBe('Using `Bash` · `ls`');
  expect(h.store.input('501')?.state).toBe('delivered');

  // Two messages sent close together run as one turn.
  await h.submit(b.channelId, '502', 'Also count them');
  await h.submit(b.channelId, '503', 'And sort them');
  expect(h.sdk.queries).toHaveLength(1);
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Three files.', user_message_uuids: [messageUuid('501')],
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 },
    modelUsage: { 'claude-opus-5-5': { contextWindow: 1_000_000 } }, total_cost_usd: 0.02 } as never);
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Sorted: a, b, c.', user_message_uuids: [messageUuid('502'), messageUuid('503')],
    usage: { input_tokens: 10, output_tokens: 5 }, modelUsage: {}, total_cost_usd: 0.03 } as never);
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
  q.emit({ type: 'system', subtype: 'status', status: 'compacting' } as never);
  await until(() => h.payload('harness-reply:555')?.content === 'Compacting the conversation…');
  q.emit({ type: 'user', message: { role: 'user', content: '<local-command-stdout>Compacted </local-command-stdout>' } } as never);
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [messageUuid('552')],
    usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, total_cost_usd: 0 } as never);
  await until(() => h.payload('harness-reply:552')?.content === 'Compacted');
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [messageUuid('551')],
    usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, total_cost_usd: 0 } as never);
  await until(() => h.payload('harness-reply:551')?.card?.footer?.endsWith('Complete') === true);
  expect(h.payload('harness-reply:551')?.content).not.toBe('Compacted');
});

test('tool permissions become one-time Discord decisions and resolve the SDK callback', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(b.channelId, '601', 'Write the report');
  const q = h.sdk.queries[0]!;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('601')] } as never);
  await until(() => h.payload('harness-reply:601')?.content === 'Working…');
  const ask = (id: string) => (q.options.canUseTool as CanUseTool)('Write', { file_path: 'report.md', content: 'x' },
    { signal: new AbortController().signal, toolUseID: id, requestId: 'r-' + id, title: 'Claude wants to write report.md' } as never);
  const verdict = ask('tool-1');
  await until(() => h.store.pendingApprovals().length === 1);
  const approval = h.store.pendingApprovals()[0]!;
  const card = h.payload('approval:' + approval.token)!;
  expect(card.buttons?.map(x => x.label)).toEqual(['Approve once', 'Decline']);
  expect(card.content).toContain('Claude wants to write report.md');
  expect(card.content).toContain('report.md');
  expect(h.payload('harness-reply:601')?.content).toBe('Waiting for your response…');
  await expect(h.bridge.decide(approval.token, 'accept', b.channelId, 'other', undefined, 'i1')).rejects.toThrow();
  await h.bridge.decide(approval.token, 'accept', b.channelId, 'owner', undefined, 'i2');
  expect(await verdict).toEqual({ behavior: 'allow', toolUseID: 'tool-1' } satisfies PermissionResult);
  expect(h.store.approval(approval.token)?.state).toBe('resolved');
  expect(h.payload('harness-reply:601')?.content).toBe('Working…');
  await expect(h.bridge.decide(approval.token, 'accept', b.channelId, 'owner', undefined, 'i3')).rejects.toThrow();
  const declined = ask('tool-2');
  await until(() => h.store.pendingApprovals().length === 1);
  await h.bridge.decide(h.store.pendingApprovals()[0]!.token, 'decline', b.channelId, 'owner', undefined, 'i4');
  expect(await declined).toMatchObject({ behavior: 'deny', toolUseID: 'tool-2' });
});

test('Claude questions use the answer form, plans get a plan review, and suggested rules stay in the session', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(b.channelId, '651', 'Pick for me');
  const q = h.sdk.queries[0]!;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('651')] } as never);
  await until(() => h.payload('harness-reply:651')?.content === 'Working…');
  const can = q.options.canUseTool as CanUseTool;
  const opts = (id: string, extra: object = {}) => ({ signal: new AbortController().signal, toolUseID: id, requestId: 'r-' + id, ...extra }) as never;
  const pending = async () => { await until(() => h.store.pendingApprovals().length === 1); return h.store.pendingApprovals()[0]!; };

  const questions = [
    { question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue', description: 'Cool' }] },
    { question: 'Which sizes?', header: 'Sizes', multiSelect: true, options: [{ label: 'S', description: '' }, { label: 'M', description: '' }, { label: 'L', description: '' }] }];
  const asked = can('AskUserQuestion', { questions }, opts('q1'));
  const question = await pending();
  expect(h.payload('approval:' + question.token)).toMatchObject({ card: { title: 'Your input is needed' } });
  expect(h.payload('approval:' + question.token)?.content).toContain('**Which color?**\n- **Red** — Warm');
  expect(h.payload('harness-reply:651')?.content).toBe('Waiting for your response…');
  await h.bridge.flush();
  await until(() => h.store.approval(question.token)?.reviewDelivery === 'ready');
  expect(h.payload('approval:' + question.token)?.buttons?.map(x => x.label)).toContain('Answer');
  await expect(h.bridge.decide(question.token, 'answer', b.channelId, 'owner', { 0: 'blue' }, 'i0')).rejects.toThrow('Every question needs an answer.');
  expect(h.store.approval(question.token)?.state).toBe('pending');
  await expect(h.bridge.decide(question.token, 'answer', b.channelId, 'other', { 0: '1', 1: 'S' }, 'i1')).rejects.toThrow();
  // Option numbers and labels become the option's label; anything else is the user's own answer.
  await h.bridge.decide(question.token, 'answer', b.channelId, 'owner', { 0: '2', 1: 's, l, XL' }, 'i2');
  expect(await asked).toEqual({ behavior: 'allow', toolUseID: 'q1', updatedInput: { questions, answers: { 'Which color?': 'Blue', 'Which sizes?': 'S, L, XL' } } });
  expect(h.payload('harness-reply:651')?.content).toBe('Working…');
  const skipped = can('AskUserQuestion', { questions }, opts('q2'));
  const second = await pending();
  await h.bridge.decide(second.token, 'skip', b.channelId, 'owner', undefined, 'i3', second.packet);
  expect(await skipped).toMatchObject({ behavior: 'deny', message: 'The user skipped these questions from Discord.' });

  const planned = can('ExitPlanMode', { plan: '# Plan\n1. Add hello.txt', planFilePath: '/plans/p.md' }, opts('p1'));
  const plan = await pending();
  expect(h.payload('approval:' + plan.token)).toMatchObject({ card: { title: 'Plan ready for review' } });
  expect(h.payload('approval:' + plan.token)?.content).toContain('# Plan\n1. Add hello.txt');
  expect(h.payload('approval:' + plan.token)?.buttons?.map(x => x.label)).toEqual(['Approve plan', 'Approve and auto-accept edits', 'Keep planning']);
  await h.bridge.decide(plan.token, 'acceptEdits', b.channelId, 'owner', undefined, 'i4');
  expect(await planned).toEqual({ behavior: 'allow', toolUseID: 'p1', updatedInput: { plan: '# Plan\n1. Add hello.txt', planFilePath: '/plans/p.md' },
    updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] });
  const replanned = can('ExitPlanMode', { plan: 'Version 2' }, opts('p2'));
  await h.bridge.decide((await pending()).token, 'decline', b.channelId, 'owner', undefined, 'i5');
  expect(await replanned).toMatchObject({ behavior: 'deny', message: expect.stringContaining('keep planning') });

  // Claude's suggested rule is offered for this session only, even when it names a settings file.
  const rule = { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }], behavior: 'allow', destination: 'localSettings' } satisfies PermissionUpdate;
  const ruled = can('Bash', { command: 'npm test' }, opts('b1', { suggestions: [rule, { type: 'removeRules', rules: [], behavior: 'deny', destination: 'userSettings' }] }));
  const approval = await pending();
  expect(h.payload('approval:' + approval.token)?.buttons?.map(x => x.label)).toEqual(['Approve once', 'Approve for this session', 'Decline']);
  expect(h.payload('approval:' + approval.token)?.content).toContain('`Bash(npm test:*)`');
  await h.bridge.decide(approval.token, 'acceptForSession', b.channelId, 'owner', undefined, 'i6');
  expect(await ruled).toEqual({ behavior: 'allow', toolUseID: 'b1', updatedPermissions: [{ ...rule, destination: 'session' }] });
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
  q.emit({ type: 'system', subtype: 'status', status: null, permissionMode: 'acceptEdits' } as never);
  await until(() => (h.harness as unknown as { modes: Map<string, string> }).modes.get(b.threadId) === 'acceptEdits');
  q.fail(Error('process exited'));
  await until(() => !(h.harness as unknown as { lives: Map<string, unknown> }).lives.has(b.threadId));
  await h.submit(b.channelId, '681', 'Continue');
  expect(h.sdk.queries[1]!.options).toMatchObject({ permissionMode: 'acceptEdits' });
});

test('/diswarm goal drives Claude’s /goal: create from the card, follow it to completion or the stop-hook cap, and clear it', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  expect(h.bridge.runtimes.controls(b, 'owner')).toContain('/diswarm goal');
  const replies: Delivery[] = [];
  const reply = (id: string) => ({ id, edit: async (d: Delivery) => { replies.push(d); return 'reply-' + id; } });
  const text = (m: SDKUserMessage) => ((m.message.content as Array<{ text: string }>)[0]!).text;
  await h.bridge.serial(() => h.bridge.showGoal(b.channelId, 'owner', reply('1000')));
  expect(replies.at(-1)?.content).toBe('No goal set.');
  expect(replies.at(-1)?.buttons?.map(x => x.label)).toEqual(['Create goal', 'Refresh']);
  let state = h.store.goalCard(b.threadId)!;
  expect(state.limited).toBe(true);
  expect(() => h.bridge.goalForm(b.channelId, 'owner', b.threadId, state.version, 'budget')).toThrow('out of date');
  expect(h.bridge.goalForm(b.channelId, 'owner', b.threadId, state.version, 'create').limited).toBe(true);

  await h.bridge.serial(() => h.bridge.goalAction(b.channelId, 'owner', b.threadId, state.version, 'create', { objective: 'All tests pass', budget: '500' }, reply('1001')));
  const q = h.sdk.queries[0]!;
  await until(() => q.received.length === 1);
  expect(text(q.received[0]!)).toBe('/goal All tests pass');
  const goalTurn = q.received[0]!.uuid!;
  expect(h.store.goalCard(b.threadId)?.goal).toMatchObject({ objective: 'All tests pass', status: 'active', tokenBudget: null });
  expect(replies.at(-1)?.buttons?.map(x => x.label)).toEqual(['New goal', 'Clear', 'Refresh']);
  expect(replies.at(-1)?.card?.footer).toBe('Claude checks the goal after each turn');
  expect(replies.at(-1)?.content).not.toContain('budget');
  // The goal's turn has its own card, since no Discord message started it.
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [goalTurn] } as never);
  await until(() => h.payload('turn:' + b.threadId + ':' + goalTurn)?.content === 'Working…');
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'All 12 tests pass.', user_message_uuids: [goalTurn],
    usage: { input_tokens: 100, output_tokens: 20 }, modelUsage: {}, total_cost_usd: 0.1 } as never);
  await until(() => h.store.goalCard(b.threadId)?.goal?.status === 'complete');
  expect(h.store.goalCard(b.threadId)?.goal?.tokensUsed).toBe(120);
  expect(h.payload('turn:' + b.threadId + ':' + goalTurn)).toMatchObject({ content: 'All 12 tests pass.', card: { footer: 'Claude Code SDK · claude-opus-5-5 · Complete' } });

  // A /goal typed in the thread is tracked too. An interrupted turn leaves it active; the stop-hook cap leaves it blocked.
  q.commands = ['goal'];
  await h.submit(b.channelId, '1101', '/goal The build is green');
  await until(() => q.received.length === 2 && h.store.goalCard(b.threadId)?.goal?.objective === 'The build is green');
  expect(h.store.goalCard(b.threadId)?.goal?.status).toBe('active');
  q.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['aborted'], user_message_uuids: [messageUuid('1101')],
    usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, total_cost_usd: 0.1 } as never);
  await h.submit(b.channelId, '1102', 'Keep going');
  await until(() => q.received.length === 3);
  expect(h.store.goalCard(b.threadId)?.goal?.status).toBe('active');
  q.emit({ type: 'system', subtype: 'notification', key: 'stop-hook-block-cap', text: 'A hook blocked the turn from ending 9 consecutive times' } as never);
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Still red.', user_message_uuids: [messageUuid('1102')],
    usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, total_cost_usd: 0.1 } as never);
  await until(() => h.store.goalCard(b.threadId)?.goal?.status === 'blocked');
  await until(() => h.payload(h.store.goalCard(b.threadId)!.deliveryKey!)?.content?.includes('too many times') === true);

  state = h.store.goalCard(b.threadId)!;
  expect(await h.bridge.serial(() => h.bridge.goalAction(b.channelId, 'owner', b.threadId, state.version, 'clear'))).toContain('Goal cleared');
  await until(() => q.received.length === 4);
  expect(text(q.received[3]!)).toBe('/goal clear');
  expect(h.store.goalCard(b.threadId)?.goal).toBeNull();
});

test('allowedTools pre-approves tools for the session, as claude --allowedTools does', async () => {
  expect(readHarnessConfig({ claudeSdk: { ownerUserId: '100000000000000001', allowedTools: ['Bash', 'Edit'] } }, ['100000000000000001'], false)?.claudeSdk?.allowedTools).toEqual(['Bash', 'Edit']);
  expect(() => readHarnessConfig({ claudeSdk: { ownerUserId: '100000000000000001', allowedTools: [''] } }, ['100000000000000001'], false)).toThrow();
  const h = await host({ permissionMode: 'acceptEdits', allowedTools: ['Bash', 'WebFetch'] });
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.submit(b.channelId, '695', 'Go');
  expect(h.sdk.queries[0]!.options).toMatchObject({ permissionMode: 'acceptEdits', allowedTools: ['Bash', 'WebFetch'] });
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

test('steer, stop, model and usage use the native SDK controls', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await expect(h.bridge.control(b.channelId, 'stop', undefined, 'owner', 'Alice', 'x0')).rejects.toThrow('No Claude turn');
  await h.submit(b.channelId, '701', 'Refactor');
  const q = h.sdk.queries[0]!;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('701')] } as never);
  await until(() => h.payload('harness-reply:701')?.content === 'Working…');
  // An open permission request blocks Claude from reading the steer, so steering declines it.
  const blocked = (q.options.canUseTool as CanUseTool)('Bash', { command: 'make' }, { signal: new AbortController().signal, toolUseID: 'tb', requestId: 'rb' } as never);
  await until(() => h.store.pendingApprovals().length === 1);
  const blockedToken = h.store.pendingApprovals()[0]!.token;
  expect(await h.bridge.control(b.channelId, 'steer', 'Use small commits', 'owner', 'Alice', 'x1')).toBe('Accepted');
  expect(await blocked).toMatchObject({ behavior: 'deny' });
  expect(h.store.approval(blockedToken)?.state).toBe('expired');
  expect(await h.bridge.control(b.channelId, 'steer', 'Use small commits', 'owner', 'Alice', 'x1')).toBe('Accepted');
  await until(() => q.received.length === 2);
  expect(q.received[1]).toMatchObject({ priority: 'now', message: { content: '[Discord steer: Alice; user ID: owner]\nUse small commits' } });
  // As the real SDK does, the steer aborts the running turn with an empty success and runs as its own turn.
  const steer = q.received[1]!.uuid!;
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: '', user_message_uuids: [messageUuid('701')],
    usage: { input_tokens: 1, output_tokens: 0 }, modelUsage: {}, total_cost_usd: 0.4 } as never);
  await until(() => h.payload('harness-reply:701')?.content === 'Steering…');
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [steer] } as never);
  // Assistant messages without uuids belong to the running turn.
  q.emit({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'git add -p' } }] } } as never);
  await until(() => h.payload('harness-reply:701')?.content === 'Using `Bash` · `git add -p`');
  expect(await h.bridge.control(b.channelId, 'stop', undefined, 'owner', 'Alice', 'x2')).toBe('Accepted');
  expect(q.calls).toContain('interrupt');
  q.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['aborted'], user_message_uuids: [steer],
    usage: { input_tokens: 0, output_tokens: 1 }, modelUsage: {}, total_cost_usd: 0.5 } as never);
  // The CLI reports every window under unifiedWindows; the typed utilization appears only near a limit.
  q.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1_900_000_000,
    unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: 1_900_000_000 }, seven_day: { utilization: 0.5, resetsAt: 'soon' }, mystery: { utilization: 1 } } } } as never);
  q.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'seven_day_opus', utilization: 0.9, resetsAt: 1_900_000_000_000 } } as never);
  await until(() => h.payload('harness-reply:701')?.card?.footer === 'Claude Code SDK · claude-opus-5-5 · Interrupted');
  expect(h.payload('harness-reply:701')?.content).not.toContain('Turn failed');
  await expect(h.bridge.control(b.channelId, 'stop', undefined, 'owner', 'Alice', 'x3')).rejects.toThrow('No Claude turn');

  // An answer for a message this thread does not know never lands on another card.
  await h.submit(b.channelId, '702', 'Next');
  await until(() => q.received.length === 3);
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Stray', user_message_uuids: [messageUuid('elsewhere')],
    usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, total_cost_usd: 0.5 } as never);
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', user_message_uuids: [messageUuid('702')],
    usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, total_cost_usd: 0.5 } as never);
  await until(() => h.payload('harness-reply:702')?.content === 'Done.');

  const picker = await h.bridge.modelPicker(b.channelId, 'owner');
  expect(picker.current).toEqual({ model: 'opus', effort: null, provider: null });
  expect(picker.models.map(m => m.model)).toEqual(['default', 'opus', 'sonnet']);
  const chosen = await h.bridge.modelAction(b.channelId, 'owner', picker.token, 0, 'model', '2');
  const effort = await h.bridge.modelAction(b.channelId, 'owner', chosen.token, 1, 'effort', '1');
  const applied = await h.bridge.modelAction(b.channelId, 'owner', effort.token, 2, 'apply');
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
});

test('a crashed session leaves its in-flight input uncertain and the next message resumes with the chosen settings', async () => {
  const h = await host();
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  h.store.saveBinding({ ...b, model: 'sonnet', reasoningEffort: 'high' });
  await h.submit(b.channelId, '801', 'Start');
  const first = h.sdk.queries[0]!;
  expect(first.options).toMatchObject({ model: 'sonnet', effort: 'high' });
  const verdict = (first.options.canUseTool as CanUseTool)('Bash', { command: 'rm -rf build' },
    { signal: new AbortController().signal, toolUseID: 't', requestId: 'r' } as never);
  await until(() => h.store.pendingApprovals().length === 1);
  await h.submit(b.channelId, '802', 'Queued behind the first');
  first.fail(Error('process exited'));
  expect(await verdict).toMatchObject({ behavior: 'deny' });
  await until(() => h.store.input('802')?.state === 'unknown');
  expect(h.store.pendingApprovals()).toHaveLength(0);
  // The first input was acknowledged by its waiting card, so it ends with the failure instead of uncertainty.
  expect(h.store.input('801')?.state).toBe('delivered');
  expect(h.payload('harness-reply:801')).toMatchObject({ content: 'Turn failed: The Claude session stopped: process exited', card: { footer: 'Claude Code SDK · sonnet · high · Failed' } });
  expect(h.payload('uncertain:802')?.content).toContain('stopped before it answered');
  expect(h.payload('uncertain:801')).toBeUndefined();
  await h.submit(b.channelId, '803', 'Try again');
  expect(h.sdk.queries).toHaveLength(2);
  expect(h.sdk.queries[1]!.options).toMatchObject({ resume: sid });
  h.sdk.open.add(sid);
  await h.bridge.stop();
  expect(h.sdk.queries[1]!.calls).toContain('close');
});
