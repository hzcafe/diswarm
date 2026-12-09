import { approvalMethods } from '../src/approvals.js';
import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Bridge } from '../src/bridge.js';
import { RpcError } from '../src/codex.js';
import { approvalTransitions, inputTransitions, Store, type ApprovalState, type InputState } from '../src/store.js';
import { ClaudeSdkSessions, messageUuid } from '../src/claude-sdk.js';
import { parityGaps, sessionControls, type SessionControl, type SessionHarness } from '../src/session-harness.js';
import type { Config } from '../src/config.js';
import { storedApproval, type ChatPort, type CodexPort, type Delivery, type Turn } from '../src/types.js';
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeWorkers } from '../src/claude-workers.js';
import { jobStages } from '../src/swarm.js';
import { codexWorkers, type WorkerLauncher } from '../src/worker-launcher.js';
import { fakeSdk } from './claude-sdk-fixture.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function harnesses(codexSettings: NonNullable<Config['harnesses']>['codex'] = {}) {
  const config: Config = { stateDir: '/unused', guildId: 'guild', channelId: 'parent', projectRoots: ['/work'], allowedUserIds: ['owner'],
    approverUserIds: ['owner'], autoDiscover: false, socketPath: '/unused', harnesses: { codex: codexSettings } };
  const calls: Array<{ method: string; params: any }> = [];
  const thread = { id: 't1', cwd: '/work/app', status: { type: 'idle' }, threadSource: null as string | null };
  const settings: { sandbox: unknown; activePermissionProfile: { id: string } | null } = { sandbox: { type: 'workspaceWrite', networkAccess: false }, activePermissionProfile: null };
  const codex = Object.assign(new EventEmitter(), { epoch: 'e1', connected: true, respond: async () => {},
    request: async (method: string, params: any) => {
      calls.push({ method, params });
      if (method === 'thread/read') return { thread };
      // What a session reports about itself when it is resumed.
      if (method === 'thread/resume') return { thread, model: 'gpt-6', reasoningEffort: 'high', approvalPolicy: 'on-request', ...settings };
      return {};
    } });
  const chat: ChatPort = { createThread: async t => 'discord/' + t.id, checkThread: async () => {}, send: async () => '1', edit: async () => {} };
  const store = new Store(':memory:');
  const bridge = new Bridge(config, codex as unknown as CodexPort, store, chat, () => {});
  cleanup.push(() => bridge.stop().finally(() => store.close()));
  const sdk = fakeSdk();
  const claude = new ClaudeSdkSessions(bridge, sdk.port, { ownerUserId: 'owner' }, () => {});
  return { bridge, store, calls, thread, settings, codex: bridge.runtimes.provider('codex'), claude, sdk };
}

test('Codex and Claude offer the same session controls except for the declared gaps', () => {
  const { codex, claude } = harnesses();
  const builtIn: Record<keyof typeof parityGaps, SessionHarness> = { codex, 'claude-sdk': claude };
  for (const [id, harness] of Object.entries(builtIn) as Array<[keyof typeof parityGaps, SessionHarness]>) {
    expect(harness.id).toBe(id);
    const missing = (Object.keys(sessionControls) as SessionControl[]).filter(control => !harness[control]);
    expect(missing.sort() as string[]).toEqual(Object.keys(parityGaps[id]).sort());
    for (const reason of Object.values(parityGaps[id])) expect(reason.length).toBeGreaterThan(20);
  }
});

/**
 * What a session may ask its Discord approvers, and the request each harness sends for it. A
 * harness that sends none needs a reason. This is the complete list of such requests.
 */
const sessionRequests: Record<string, { codex: string[]; 'claude-sdk': string[]; gap?: string }> = {
  permission: { codex: ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval',
    'execCommandApproval', 'applyPatchApproval'], 'claude-sdk': ['harness/permission'] },
  question: { codex: ['item/tool/requestUserInput'], 'claude-sdk': ['item/tool/requestUserInput'] },
  mcpInput: { codex: ['mcpServer/elicitation/request'], 'claude-sdk': ['mcpServer/elicitation/request'] },
  // Codex sends no request for a plan, so the bridge makes this one itself when a plan-mode turn ends with a plan.
  plan: { codex: ['harness/plan'], 'claude-sdk': ['harness/plan'] },
};

test('both harnesses send every kind of request Discord can review, except for the declared gaps', async () => {
  const handled = [...approvalMethods()];
  expect(handled.length).toBeGreaterThan(5);
  const listed = Object.values(sessionRequests).flatMap(kind => [...kind.codex, ...kind['claude-sdk']]);
  expect([...new Set(listed)].sort()).toEqual([...new Set(handled)].sort());
  const { bridge, claude, sdk, store } = harnesses();
  bridge.runtimes.register(claude);
  const binding = await bridge.bindSession(claude.id, { id: crypto.randomUUID(), name: 'Parity', cwd: '/work/app' });
  await claude.permissionMode(binding, 'default');
  const { canUseTool, onElicitation } = sdk.queries[0]!.options;
  const stop = new AbortController();
  const options = (id: string) => ({ signal: stop.signal, requestId: id, toolUseID: id });
  const pending = [
    canUseTool!('Write', { file_path: 'report.md' }, options('permission')),
    canUseTool!('AskUserQuestion', { questions: [{ question: 'Which file?', options: [{ label: 'report.md' }] }] }, options('question')),
    canUseTool!('ExitPlanMode', { plan: 'Write the report.' }, options('plan')),
    onElicitation!({ serverName: 'report', message: 'Review the form' }, options('mcpInput')),
  ];
  await bridge.serial(async () => {});
  const packets = store.pendingApprovals(binding.threadId).map(storedApproval);
  stop.abort();
  await Promise.all(pending);
  for (const [name, kind] of Object.entries(sessionRequests)) {
    expect(packets.filter(packet => packet.id === name).map(packet => packet.method)).toEqual(kind['claude-sdk']);
    const missing = !kind.codex.length || !kind['claude-sdk'].length;
    expect([name, Boolean(kind.gap)]).toEqual([name, missing]);
    if (kind.gap) expect(kind.gap.length).toBeGreaterThan(20);
  }
});

test('a linked thread opens with the same card on both harnesses, naming the controls the harness offers', async () => {
  const { bridge, store, claude } = harnesses();
  bridge.runtimes.register(claude);
  const first = (key: string) => JSON.parse(store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key=?').get('attached:' + key)!.payload).content;
  const codex = await bridge.bindSession('codex', { id: 't9', cwd: '/work/app', name: 'App' });
  const sid = '0b4f3c2a-9d1e-4f6a-8b7c-5d4e3f2a1b0c';
  const claudeBinding = await bridge.bindSession('claude-sdk', { id: sid, cwd: '/work/app', name: 'App' });
  expect(first(codex.threadId)).toBe('Messages here reach this agent. Use `/diswarm steer` to guide an active turn, or `/diswarm stop` to interrupt it.');
  expect(first(claudeBinding.threadId)).toBe(first(codex.threadId));
  // A harness without turn controls, such as a swarm worker's session, does not advertise them.
  bridge.runtimes.register({ id: 'plain', name: 'Plain', status: () => 'ok', list: () => [], link: async () => { throw Error('unused'); }, drain: async () => {} });
  expect(first((await bridge.bindSession('plain', { id: 'p1', cwd: '/work/app', name: 'App' })).threadId)).toBe('Messages here reach this agent.');
});

test('an approver switches a Codex session through the same five modes a Claude session has, but not a swarm worker', async () => {
  const { bridge, store, calls, thread } = harnesses();
  store.saveBinding({ threadId: 't1', channelId: 'c1', parentThreadId: null, label: 'App', cwd: '/work/app', since: 0, initialTurnId: null, checkpoint: null });
  const collaboration = (mode: string) => ({ mode, settings: { model: 'gpt-6', reasoning_effort: 'high', developer_instructions: null } });
  expect(await bridge.permissionMode('c1', 'owner', 'dontAsk')).toContain('never request approval');
  expect(calls.at(-1)).toEqual({ method: 'thread/settings/update', params: { threadId: 't1', approvalPolicy: 'never', collaborationMode: collaboration('default') } });
  expect(await bridge.permissionMode('c1', 'owner', 'default')).toContain('ask when Codex requests approval');
  expect(calls.at(-1)?.params).toEqual({ threadId: 't1', approvalPolicy: 'on-request', collaborationMode: collaboration('default') });
  expect(await bridge.permissionMode('c1', 'owner', 'plan')).toContain('Plan (read and plan only)');
  expect(calls.at(-1)?.params).toEqual({ threadId: 't1', approvalPolicy: 'on-request', collaborationMode: collaboration('plan') });
  // Codex already edits inside its sandbox without asking, so acceptEdits is its default mode.
  expect(await bridge.permissionMode('c1', 'owner', 'acceptEdits')).toContain('already edits inside its sandbox');
  expect(calls.at(-1)?.params).toEqual({ threadId: 't1', approvalPolicy: 'on-request', collaborationMode: collaboration('default') });
  await expect(bridge.permissionMode('c1', 'owner', 'yolo')).rejects.toThrow('Choose default, acceptEdits, plan, dontAsk or bypassPermissions.');
  await expect(bridge.permissionMode('c1', 'owner', 'toString')).rejects.toThrow('Choose default');
  await expect(bridge.permissionMode('c1', 'stranger', 'default')).rejects.toThrow('approver');
  // Bypass is off unless the operator allowed it, as on Claude.
  const before = calls.length;
  await expect(bridge.permissionMode('c1', 'owner', 'bypassPermissions')).rejects.toThrow('Set "allowBypassPermissions": true under harnesses.codex');
  expect(calls).toHaveLength(before);

  // Codex keeps no settings for a session before its first message, and says so instead of guessing.
  const { codex } = bridge;
  const request = codex.request.bind(codex);
  codex.request = async (method: string, params?: Record<string, unknown>) => {
    if (method === 'thread/resume') throw new RpcError(-32600, 'no rollout found for thread id t1');
    return request(method, params);
  };
  await expect(bridge.permissionMode('c1', 'owner', 'plan')).rejects.toThrow('Send it a first message, then change the mode.');
  // A daemon reconnect while the session is being read must not let the write go out on the new connection.
  codex.request = async (method: string, params?: Record<string, unknown>) => {
    if (method === 'thread/resume') (codex as { epoch: string }).epoch = 'e2';
    return request(method, params);
  };
  const sent = calls.length;
  await expect(bridge.permissionMode('c1', 'owner', 'dontAsk')).rejects.toThrow('reconnected');
  expect(calls.slice(sent).map(c => c.method)).toEqual(['thread/resume']);
  codex.request = request;
  thread.threadSource = 'discordex-swarm/worker-1';
  const read = calls.length;
  await expect(bridge.permissionMode('c1', 'owner', 'dontAsk')).rejects.toThrow('swarm manages');
  expect(calls.slice(read).map(c => c.method)).toEqual(['thread/resume']);
});

test('bypass on Codex removes the sandbox only when allowed, and any other mode puts back what the session had', async () => {
  for (const profile of [null, { id: ':read-only' }]) {
    const { bridge, store, calls, settings } = harnesses({ allowBypassPermissions: true });
    settings.activePermissionProfile = profile;
    store.saveBinding({ threadId: 't1', channelId: 'c1', parentThreadId: null, label: 'App', cwd: '/work/app', since: 0, initialTurnId: null, checkpoint: null });
    const had = profile ? { permissions: ':read-only' } : { sandboxPolicy: { type: 'workspaceWrite', networkAccess: false } };
    expect(await bridge.permissionMode('c1', 'owner', 'bypassPermissions')).toContain('no sandbox and no approval requests');
    expect(calls.at(-1)?.params).toMatchObject({ approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } });
    // The session now reports full access. Asking for bypass again must not record that as what it had.
    settings.sandbox = { type: 'dangerFullAccess' }; settings.activePermissionProfile = null;
    await bridge.permissionMode('c1', 'owner', 'bypassPermissions');
    expect(JSON.parse(store.getMeta('codex:sandbox-before-bypass:t1')!)).toEqual(had);
    expect(await bridge.permissionMode('c1', 'owner', 'plan')).toContain('Plan');
    expect(calls.at(-1)?.params).toMatchObject({ approvalPolicy: 'on-request', collaborationMode: { mode: 'plan' }, ...had });
    expect(store.getMeta('codex:sandbox-before-bypass:t1')).toBe('');
    // With nothing to put back, a later mode change leaves the sandbox alone.
    await bridge.permissionMode('c1', 'owner', 'default');
    expect(Object.keys(calls.at(-1)!.params).sort()).toEqual(['approvalPolicy', 'collaborationMode', 'threadId']);
  }
});

test('harness state is written only through the store, so its transition tables cannot be bypassed', () => {
  const src = join(import.meta.dir, '../src');
  const offenders = readdirSync(src).filter(name => name.endsWith('.ts') && name !== 'store.ts').filter(name =>
    /UPDATE\s+(inputs|approvals)\s+SET\s+state|INSERT\s+(OR\s+\w+\s+)?INTO\s+(inputs|approvals)\b/i.test(readFileSync(join(src, name), 'utf8')));
  expect(offenders).toEqual([]);
});

test('the store allows exactly the input and approval transitions its tables declare', () => {
  const store = new Store(':memory:');
  cleanup.push(() => store.close());
  const inputStates = Object.keys(inputTransitions) as InputState[];
  for (const from of inputStates) for (const to of inputStates) {
    const id = from + '>' + to;
    store.db.query('INSERT INTO inputs (id, threadId, text, images, state) VALUES (?,?,?,?,?)').run(id, 't1', 'text', '[]', from);
    const allowed = (inputTransitions[from] as readonly InputState[]).includes(to);
    expect([id, store.inputState(id, to)]).toEqual([id, allowed]);
    expect(store.input(id)?.state).toBe(allowed ? to : from);
  }
  // A delivery that may already have run is never offered again, and a delivered input never reopens.
  expect(inputTransitions.unknown).not.toContain('new');
  expect(inputTransitions.unknown).not.toContain('submitting');
  expect(inputTransitions.delivered).toEqual(['delivered']);

  const approvalStates = Object.keys(approvalTransitions) as ApprovalState[];
  let n = 0;
  for (const from of approvalStates) for (const to of approvalStates) {
    if (to === 'pending') continue;
    const approval = store.addApproval('epoch', { id: ++n, method: 'harness/permission', params: { threadId: 't1' } }, 'c1');
    store.db.query('UPDATE approvals SET state=? WHERE token=?').run(from, approval.token);
    const allowed = (approvalTransitions[from] as readonly ApprovalState[]).includes(to);
    expect([from, to, store.approvalState(approval.token, to)]).toEqual([from, to, allowed]);
    expect(store.approval(approval.token)?.state).toBe(allowed ? to : from);
  }
  expect([approvalTransitions.resolved, approvalTransitions.expired]).toEqual([[], []]);
});

test('the swarm treats both worker providers alike: it names a provider only to route a worker and to word a note', () => {
  // Both launchers implement every member of `WorkerLauncher`, so a difference in behavior can only come from
  // code that asks which provider it has. These are the places that do, and what each is for.
  const allowed: Record<string, number> = {
    'swarm.ts': 5,      // build the Claude launcher, route a spec to its launcher, route a run's model, and two note wordings
    'swarm-runs.ts': 2, // the value and the name of a model option
  };
  const harnessModules = ['claude-workers.ts', 'claude-sdk.ts', 'codex-sessions.ts', 'worker-launcher.ts', 'swarm-provider.ts', 'config.ts', 'harness-config.ts', 'models.ts'];
  const asksProvider = /kind\s*[!=]==\s*'(codex|claude)'|[pP]rovider\s*[!=]==\s*'claude'|\?\?\s*'codex'\)\s*[!=]==/;
  const src = join(import.meta.dir, '../src');
  const found = Object.fromEntries(readdirSync(src).filter(name => name.endsWith('.ts') && !harnessModules.includes(name))
    .map(name => [name, readFileSync(join(src, name), 'utf8').split('\n').filter(line => asksProvider.test(line)).length] as const).filter(([, count]) => count));
  expect(found).toEqual(allowed);
  const launchers: WorkerLauncher[] = [codexWorkers(harnesses().bridge), new ClaudeWorkers(harnesses().bridge, { query: async () => { throw Error('unused'); }, saved: async () => false, models: async () => [] })];
  expect(launchers.map(l => l.kind)).toEqual(['codex', 'claude']);
});

test('every worker-job stage the swarm writes is a move its stage table allows', () => {
  const source = readFileSync(join(import.meta.dir, '../src/swarm.ts'), 'utf8');
  const stages = Object.keys(jobStages);
  const writes = [...source.matchAll(/SET stage='(\w+)'([^"`]*)/g)].map(m => ({ to: m[1]!, from: /stage='(\w+)'/.exec(m[2]!)?.[1] }));
  expect(writes.length).toBeGreaterThanOrEqual(7);
  for (const { to, from } of writes) {
    expect(stages).toContain(to);
    if (from) expect([from, (jobStages as Record<string, readonly string[]>)[from]]).toEqual([from, expect.arrayContaining([to])]);
  }
  const created = [...source.matchAll(/INSERT INTO board_workers\([^)]*\)\s*VALUES\s*\(([^)]*)\)/g)].flatMap(m => [...m[1]!.matchAll(/'(\w+)'/g)].map(x => x[1]!));
  // Every stage is either where a job starts or the target of a write, and nothing leaves `ended`.
  expect([...new Set([...created, ...writes.map(w => w.to)])].sort()).toEqual([...stages].sort());
  expect(jobStages.ended).toEqual([]);
  for (const stage of stages) if (stage !== 'ended') expect((jobStages as Record<string, readonly string[]>)[stage]).toContain('ended');
});

/**
 * Differences a Discord user can see between a Codex session and a Claude session that are meant
 * to stay. Each has the reason it exists, and the test below shows each is still true, so a
 * difference that disappears or a new one that appears both fail.
 */
const declaredDifferences = {
  whoMayDrive: 'A Claude session runs with its owner’s Claude account and permissions, so only that owner may message, steer or stop it. A Codex session is shared by every allowed user.',
  whenAModeApplies: 'Codex reads a session’s mode when a turn starts, so a change applies from the next turn. Claude takes it at once, from the next tool call.',
  whatAModeMeans: 'The five modes map onto each agent’s own permission model, so the description of a mode names what that agent does in it.',
  allowanceBeforeAnyReply: 'Codex reads the account’s limits from its daemon on request. Claude reports them only from a running process, so until one Claude session has answered, the Claude usage card has no allowance to show.',
  privateReviewOnCodexRequests: 'A Codex request can carry choices that only fit a private review, such as saving a command rule, so its card adds Review privately. A Claude request offers all of its choices on the card.',
  whenADecisionIsFinal: 'Codex confirms a decision after it is sent, so its card reads as submitted until then. Claude takes the decision at once.',
  whatAnExpiredRequestSays: 'Codex sends an unanswered request again after a reconnect, so its expired card points to the new one. A Claude request ends with its turn or process, so its card says it is closed.',
} as const;

/** One session on each harness, driven through the same steps, with the cards Discord would show. */
async function sideBySide() {
  const turns: Turn[] = [];
  const status = { type: 'idle' };
  const config: Config = { stateDir: '/unused', guildId: 'guild', channelId: 'parent', projectRoots: ['/work'], allowedUserIds: ['owner', 'member'],
    approverUserIds: ['owner', 'member'], autoDiscover: false, socketPath: '/unused' };
  const codex = Object.assign(new EventEmitter(), { epoch: 'e1', connected: true, respond: async () => {},
    request: async (method: string, params: any) => {
      if (method === 'thread/read' || method === 'thread/resume') return { thread: { id: 't1', cwd: '/work/app', status, threadSource: null, model: 'gpt-6', reasoningEffort: null }, model: 'gpt-6' };
      if (method === 'thread/turns/list') return { data: [...turns].reverse().slice(0, params.limit ?? 50) };
      if (method === 'thread/queue/list') return { data: [] };
      if (method === 'thread/goal/get') return { goal: null };
      if (method === 'account/rateLimits/read') return { rateLimits: { limitId: 'codex', primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: null } } };
      return {};
    } });
  const chat: ChatPort = { createThread: async t => 'discord/' + t.id, checkThread: async () => {}, send: async () => '1', edit: async () => {} };
  const store = new Store(':memory:');
  const bridge = new Bridge(config, codex as unknown as CodexPort, store, chat, () => {});
  cleanup.push(() => bridge.stop().finally(() => store.close()));
  const sdk = fakeSdk();
  bridge.runtimes.register(new ClaudeSdkSessions(bridge, sdk.port, { ownerUserId: 'owner' }, () => {}));
  bridge.start();
  store.saveBinding({ threadId: 't1', channelId: 'codex-channel', parentThreadId: null, label: 'App', cwd: '/work/app', since: 0, initialTurnId: null, checkpoint: null });
  const sid = '0b4f3c2a-9d1e-4f6a-8b7c-5d4e3f2a1b0c';
  sdk.sessions.push({ sessionId: sid, summary: 'App', lastModified: 1, cwd: '/work/app' });
  const claude = await bridge.linkSession('claude-sdk/' + sid, 'owner');
  const note = (method: string, params: object) => bridge.serial(() => bridge.codexSessions.notification({ method, params: { threadId: 't1', ...params } }));
  /** The text of the newest card whose key matches, without the footer, which names the agent and model. */
  const card = (like: string) => {
    const row = store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key LIKE ? ORDER BY rowid DESC LIMIT 1').get(like);
    const delivery = row && JSON.parse(row.payload) as { content: string; card?: { footer?: string } };
    return delivery ? [delivery.content, delivery.card?.footer?.split(' · ').at(-1)] : undefined;
  };
  const said = async (fn: () => Promise<unknown>) => fn().then(String, error => 'Error: ' + (error as Error).message);
  return { bridge, store, sdk, turns, status, note, card, said, codexChannel: 'codex-channel', claudeChannel: claude.channelId };
}

test('the same steps read the same on a Codex card and a Claude card', async () => {
  const h = await sideBySide();
  const steps: Array<[string, unknown, unknown]> = [];
  const codexCard = () => h.card('turn:t1:T1'), claudeCard = () => h.card('harness-reply:101');
  const both = async (label: string) => { await Bun.sleep(30); steps.push([label, codexCard(), claudeCard()]); };

  await h.bridge.serial(() => h.bridge.submit(h.claudeChannel, '101', 'owner', 'Alice', 'Fix it'));
  const q = h.sdk.queries[0]!, u = messageUuid('101');
  const claude = (message: object) => q.emit({ parent_tool_use_id: null, user_message_uuids: [u], ...message } as never);
  await h.note('turn/started', { turn: { id: 'T1', status: 'inProgress' } });
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [u] } as never);
  await both('started');

  await h.note('item/completed', { turnId: 'T1', item: { id: 'a', type: 'agentMessage', phase: 'commentary', text: 'Looking at the tests first.' } });
  claude({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Looking at the tests first.' }] } });
  await both('a remark');

  await h.note('item/started', { turnId: 'T1', item: { id: 'cmd', type: 'commandExecution', command: 'bun test', status: 'inProgress' } });
  claude({ type: 'assistant', message: { id: 'm2', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'bun test' } }] } });
  await both('a command running');

  await h.note('item/completed', { turnId: 'T1', item: { id: 'cmd', type: 'commandExecution', command: 'bun test', status: 'completed' } });
  claude({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });
  await both('the command finished');

  await h.note('item/started', { turnId: 'T1', item: { id: 'bad', type: 'commandExecution', command: 'make', status: 'inProgress' } });
  await h.note('item/completed', { turnId: 'T1', item: { id: 'bad', type: 'commandExecution', command: 'make', status: 'failed' } });
  claude({ type: 'assistant', message: { id: 'm3', content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'make' } }] } });
  claude({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', is_error: true, content: 'exit 2' }] } });
  await both('a command that failed');

  await h.note('item/started', { turnId: 'T1', item: { id: 'web', type: 'webSearch' } });
  claude({ type: 'assistant', message: { id: 'm4', content: [{ type: 'tool_use', id: 't3', name: 'WebSearch', input: { query: 'bun test flags' } }] } });
  await both('a web search');

  const done: Turn = { id: 'T1', status: 'completed', items: [{ id: 'f', type: 'agentMessage', phase: 'final_answer', text: 'Fixed.' }] };
  h.turns.push(done);
  await h.note('item/completed', { turnId: 'T1', item: done.items![0] });
  await h.note('turn/completed', { turn: done });
  claude({ type: 'result', subtype: 'success', is_error: false, result: 'Fixed.', usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, total_cost_usd: 0 });
  await both('the answer');

  expect(steps.map(([label, codex]) => [label, codex])).toEqual([
    ['started', ['Working…', 'Working']],
    ['a remark', ['Looking at the tests first.', 'Working']],
    ['a command running', ['Looking at the tests first.\n\n-# Running `bun test`', 'Working']],
    ['the command finished', ['Looking at the tests first.\n\n-# Finished `bun test`', 'Working']],
    ['a command that failed', ['Looking at the tests first.\n\n-# Command failed: `make`', 'Working']],
    ['a web search', ['Looking at the tests first.\n\n-# Searching the web…', 'Working']],
    ['the answer', ['Fixed.', 'Complete']],
  ]);
  for (const [label, codex, claudeSide] of steps) expect([label, claudeSide]).toEqual([label, codex]);
});

test('controls answer in the same words on both harnesses, and the declared differences still hold', async () => {
  const h = await sideBySide();
  const on = (channel: string) => ({
    stop: (user = 'owner') => h.said(() => h.bridge.control(channel, 'stop', undefined, user, 'Alice', 'stop-' + channel + user)),
    steer: () => h.said(() => h.bridge.control(channel, 'steer', 'go left', 'owner', 'Alice', 'steer-' + channel)),
    mode: (mode: string, user = 'owner') => h.said(() => h.bridge.permissionMode(channel, user, mode)),
    message: (user: string) => h.said(() => h.bridge.submit(channel, 'm-' + channel + user, user, 'Eve', 'hi')),
    usage: () => h.bridge.usage(channel, 'owner').then(d => d.content),
  });
  const codex = on(h.codexChannel), claude = on(h.claudeChannel);
  // Nothing is running: both say so in the same words.
  expect(await codex.stop()).toBe('Error: This session has no active turn.');
  expect(await claude.stop()).toBe(await codex.stop());
  expect(await codex.steer()).toBe('Error: This session has no active turn. Send a message instead.');
  expect(await claude.steer()).toBe(await codex.steer());
  for (const refused of [(side: typeof codex) => side.mode('yolo'), (side: typeof codex) => side.mode('bypassPermissions'), (side: typeof codex) => side.message('stranger')]) {
    const [a, b] = [await refused(codex), await refused(claude)];
    expect(a).toStartWith('Error: ');
    expect(b).toStartWith('Error: ');
  }
  expect(await claude.message('stranger')).toBe(await codex.message('stranger'));

  // whoMayDrive: another allowed user reaches a Codex session and is turned away from a Claude one.
  expect(await codex.stop('member')).toBe('Error: This session has no active turn.');
  expect(await claude.stop('member')).toContain('belongs to another harness owner');
  // whenAModeApplies and whatAModeMeans: one prefix, each agent's own description and timing.
  for (const mode of ['default', 'acceptEdits', 'plan', 'dontAsk']) {
    const [a, b] = [await codex.mode(mode), await claude.mode(mode)];
    expect(a).toMatch(/^Mode: .+\. It applies from the next turn\.$/);
    expect(b).toMatch(/^Mode: .+\. It applies from the next tool call\.$/);
  }
  // allowanceBeforeAnyReply: Codex shows the account's limits at once, Claude once any Claude session has reported.
  expect(await codex.usage()).toContain('5-hour allowance · 65% left');
  expect(await claude.usage()).not.toContain('allowance ·');
  expect(Object.values(declaredDifferences).every(reason => reason.length > 40)).toBe(true);
});

test('a command, an edit and a question are asked the same way on both harnesses', async () => {
  const h = await sideBySide();
  const card = (token: string) => {
    const d = JSON.parse(h.store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key=?').get('approval:' + token)!.payload) as Delivery;
    return { title: d.card?.title, buttons: (d.buttons ?? []).map(b => b.label), content: d.content };
  };
  const open = (thread: string) => h.store.pendingApprovals().filter(a => a.threadId === thread).at(-1)!;
  const codexAsks = async (id: number, method: string, params: object) => {
    await h.bridge.serial(() => h.bridge.codexSessions.serverRequest({ id, method, params: { threadId: 't1', turnId: 'T1', ...params } } as never));
    return open('t1');
  };
  await h.note('turn/started', { turn: { id: 'T1', status: 'inProgress' } });
  await h.bridge.serial(() => h.bridge.submit(h.claudeChannel, '201', 'owner', 'Alice', 'Go'));
  const q = h.sdk.queries[0]!;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('201')] } as never);
  const claudeThread = h.store.bindings().find(b => b.channelId === h.claudeChannel)!.threadId;
  const claudeAsks = async (tool: string, input: object, id: string, title?: string) => {
    const answer = (q.options.canUseTool as CanUseTool)(tool, input as Record<string, unknown>, { signal: new AbortController().signal, toolUseID: id, requestId: 'r' + id, title } as never);
    for (let i = 0; i < 200 && open(claudeThread)?.rpcId !== JSON.stringify(id); i++) await Bun.sleep(5);
    return { approval: open(claudeThread), answer };
  };
  const shell = '```sh\ngit push origin main\n```\n\n**Working directory**\n`/work/app`';

  // A command: the reason, the command and where it runs, with the same decisions.
  const codexCommand = await codexAsks(1, 'item/commandExecution/requestApproval', { itemId: 'c1', command: 'git push origin main', cwd: '/work/app', reason: 'Push the fix', availableDecisions: ['accept', 'decline', 'cancel'] });
  const claudeCommand = await claudeAsks('Bash', { command: 'git push origin main' }, 'b1', 'Push the fix');
  expect(card(codexCommand.token)).toEqual({ title: 'Approval needed', buttons: ['Approve once', 'Decline', 'Cancel turn'], content: 'Push the fix\n\n' + shell });
  expect(card(claudeCommand.approval.token)).toEqual(card(codexCommand.token));
  await h.bridge.decide(codexCommand.token, 'accept', h.codexChannel, 'owner', undefined, 'i1');
  await h.bridge.decide(claudeCommand.approval.token, 'accept', h.claudeChannel, 'owner', undefined, 'i2');
  // whenADecisionIsFinal: submitted on Codex until the daemon confirms, closed at once on Claude; then both read the same.
  expect(card(codexCommand.token)).toMatchObject({ title: 'Response submitted', buttons: [], content: 'Push the fix\n\n' + shell + '\n\nDecision submitted; waiting for Codex.' });
  await h.note('serverRequest/resolved', { requestId: 1 });
  expect(card(codexCommand.token)).toEqual({ title: 'Prompt resolved', buttons: [], content: 'Push the fix\n\n' + shell + '\n\nThis request is closed.' });
  expect(card(claudeCommand.approval.token)).toEqual(card(codexCommand.token));

  // An edit: the change as a diff, with the same decisions.
  const codexEdit = await codexAsks(2, 'item/fileChange/requestApproval', { itemId: 'f1', discordexDiff: 'src/a.ts\n-const a = 1;\n+const a = 2;' });
  const claudeEdit = await claudeAsks('Edit', { file_path: 'src/a.ts', old_string: 'const a = 1;', new_string: 'const a = 2;' }, 'e1', 'Edit src/a.ts');
  // privateReviewOnCodexRequests: Codex can also approve file changes for the session, which only its private review lists.
  expect(card(codexEdit.token)).toMatchObject({ title: 'Approval needed', buttons: ['Approve once', 'Decline', 'Cancel turn', 'Review privately'], content: '```diff\nsrc/a.ts\n-const a = 1;\n+const a = 2;\n```' });
  expect(card(claudeEdit.approval.token)).toMatchObject({ title: 'Approval needed', buttons: ['Approve once', 'Decline', 'Cancel turn'], content: 'Edit src/a.ts\n\n**File**\n`src/a.ts`\n\n```diff\n-const a = 1;\n+const a = 2;\n```' });

  // A question: identical cards. whatAnExpiredRequestSays: left open, each says what becomes of it.
  const questions = [{ header: 'Color', question: 'Which color?', options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue', description: 'Cool' }] }];
  const codexQuestion = await codexAsks(3, 'item/tool/requestUserInput', { questions: questions.map((q, i) => ({ id: 'q' + i, ...q })) });
  const claudeQuestion = await claudeAsks('AskUserQuestion', { questions: questions.map(q => ({ ...q, multiSelect: false })) }, 'q1');
  expect(card(codexQuestion.token)).toEqual({ title: 'Your input is needed', buttons: ['Answer', 'Review privately'], content: '**Which color?**\n- **Red** — Warm\n- **Blue** — Cool' });
  expect(card(claudeQuestion.approval.token)).toEqual(card(codexQuestion.token));
  (h.bridge.codexSessions as unknown as { expireApprovals(): void }).expireApprovals();
  q.fail(Error('process exited'));
  await claudeQuestion.answer;
  for (let i = 0; i < 200 && h.store.approval(claudeQuestion.approval.token)?.state !== 'expired'; i++) await Bun.sleep(5);
  expect(card(codexQuestion.token)).toMatchObject({ title: 'Prompt expired', buttons: [] });
  expect(card(codexQuestion.token).content).toEndWith('Connection changed. Use the new card if Codex replays this request.');
  expect(card(claudeQuestion.approval.token)).toMatchObject({ title: 'Prompt expired', buttons: [] });
  expect(card(claudeQuestion.approval.token).content).toEndWith('This request is closed.');
});
