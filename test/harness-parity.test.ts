import { approvalMethods } from '../src/approvals.js';
import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Bridge } from '../src/bridge.js';
import { RpcError } from '../src/codex.js';
import { approvalTransitions, inputTransitions, Store, type ApprovalState, type InputState } from '../src/store.js';
import { ClaudeSdkSessions, messageUuid } from '../src/claude-sdk.js';
import { modelPickerPayload } from '../src/models.js';
import { parityGaps, sessionControls, type SessionControl, type SessionHarness } from '../src/session-harness.js';
import type { Config } from '../src/config.js';
import { storedApproval, type ChatPort, type CodexPort, type Delivery, type JsonObject, type ThreadGoal, type Turn } from '../src/types.js';
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeWorkers } from '../src/claude-workers.js';
import { jobStages } from '../src/swarm.js';
import { codexWorkers, type WorkerLauncher } from '../src/worker-launcher.js';
import { fakeSdk } from './claude-sdk-fixture.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).toReversed()) await close(); });

const codexCollaboration = (mode: string) => ({ mode, settings: { model: 'gpt-6', reasoning_effort: 'high', developer_instructions: null } });
const said = async (fn: () => Promise<unknown>) => fn().then(String, (error: unknown) => 'Error: ' + (error as Error).message);
const answered = (text: string) => [{ status: 'completed', items: text ? [{ id: 'f', type: 'agentMessage', phase: 'final_answer', text }] : [] }, { subtype: 'success', is_error: false, result: text }] as const;
const goalReply = (id: string) => ({ id, edit: async () => 'reply-' + id });
const masked = (text: string, words: string[]) => words.reduceRight((t, w, i) => t.replaceAll(w, '<' + i + '>'), text);
/** The string literals on one source line, in order. */
function stringLiterals(line: string) {
  const found: string[] = [];
  for (let i = 0; i < line.length; i++) {
    const quote = line[i]!;
    if (quote !== '\'' && quote !== '`') continue;
    let end = i + 1;
    while (end < line.length && (line[end] !== quote || line[end - 1] === '\\')) end++;
    found.push(line.slice(i + 1, end));
    i = end;
  }
  return found;
}

function harnesses(codexSettings: NonNullable<Config['harnesses']>['codex'] = {}) {
  const config: Config = { stateDir: '/unused', guildId: 'guild', channelId: 'parent', sessionForumId: 'parent', projectRoots: ['/work'], allowedUserIds: ['owner'],
    approverUserIds: ['owner'], autoDiscover: false, socketPath: '/unused', harnesses: { codex: codexSettings } };
  const calls: Array<{ method: string; params: JsonObject }> = [];
  const thread = { id: 't1', cwd: '/work/app', status: { type: 'idle' }, threadSource: null as string | null };
  const settings: { sandbox: unknown; activePermissionProfile: { id: string } | null } = { sandbox: { type: 'workspaceWrite', networkAccess: false }, activePermissionProfile: null };
  const codex = Object.assign(new EventEmitter(), { epoch: 'e1', connected: true, respond: async () => {},
    request: async (method: string, params: JsonObject) => {
      calls.push({ method, params });
      if (method === 'thread/read') return { thread };
      // What a session reports about itself when it is resumed.
      if (method === 'thread/resume') return { thread, model: 'gpt-6', reasoningEffort: 'high', approvalPolicy: 'on-request', ...settings };
      return {};
    } });
  const chat: ChatPort = { createThread: async t => 'discord/' + t.id, checkThread: async () => {}, send: async () => '1', edit: async () => {} };
  const store = new Store(':memory:');
  const bridge = new Bridge({ config, codex: codex as unknown as CodexPort, store, chat, log: () => {} });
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
    expect(missing.toSorted() as string[]).toEqual(Object.keys(parityGaps[id]).toSorted());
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
  expect([...new Set(listed)].toSorted()).toEqual([...new Set(handled)].toSorted());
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
  bridge.runtimes.register({ id: 'plain', name: 'Plain', status: () => 'ok', list: () => [], link: async () => { throw new Error('unused'); }, drain: async () => {} });
  expect(first((await bridge.bindSession('plain', { id: 'p1', cwd: '/work/app', name: 'App' })).threadId)).toBe('Messages here reach this agent.');
});

test('inspecting Codex permissions shows actual settings, leaves the sandbox intact and skips sleeping sessions', async () => {
  const { bridge, calls, store, thread, settings } = harnesses();
  store.saveBinding({ threadId: 't1', channelId: 'c1', parentThreadId: null, label: 'App', cwd: '/work/app', initialTurnId: null, checkpoint: null });
  const check = (actor = 'owner') => bridge.permissionMode('c1', actor);
  await expect(check('other')).rejects.toThrow('approver');
  expect(calls).toHaveLength(0);
  settings.activePermissionProfile = { id: 'project' };
  Object.assign(settings, { approvalsReviewer: 'user', collaborationMode: { mode: 'plan' } });
  const report = await check();
  for (const field of ['on-request', 'user', 'workspaceWrite', 'project', 'plan', 'Network · disabled']) expect(report).toContain(field);
  expect(calls.map(c => c.method)).toEqual(['thread/read', 'thread/resume']);
  expect(calls[1]!.params).toEqual({ threadId: 't1', excludeTurns: true });
  Object.assign(settings, { approvalPolicy: 'never', approvalsReviewer: 'auto_review', sandbox: { type: 'dangerFullAccess' } });
  const unrestricted = await check();
  expect(unrestricted).toContain('never');
  expect(unrestricted).toContain('dangerFullAccess');
  expect(unrestricted).toContain('auto_review');
  thread.threadSource = 'discordex-swarm/worker-1';
  await expect(check()).rejects.toThrow('swarm manages');
  expect(calls.at(-1)?.method).toBe('thread/read');
  thread.threadSource = null;
  thread.status.type = 'notLoaded';
  await expect(check()).rejects.toThrow('unloaded');
  expect(calls.at(-1)?.method).toBe('thread/read');
  thread.status.type = 'idle';
  thread.cwd = '/elsewhere';
  await expect(check()).rejects.toThrow('project');
  expect(calls.at(-1)?.method).toBe('thread/read');
  expect(calls.some(c => c.method === 'thread/settings/update')).toBe(false);
});

test('permission inspection stops on reconnect or a different project reported by resume', async () => {
  const { bridge, calls, store, thread } = harnesses();
  store.saveBinding({ threadId: thread.id, channelId: 'c1', parentThreadId: null, label: 'App', cwd: thread.cwd, initialTurnId: null, checkpoint: null });
  const { codex } = bridge;
  const request = codex.request.bind(codex);
  const check = () => bridge.permissionMode('c1', 'owner');
  codex.request = async (method, params) => {
    if (method === 'thread/read') (codex as { epoch: string }).epoch = 'e2';
    return request(method, params);
  };
  await expect(check()).rejects.toThrow('reconnected');
  expect(calls.map(c => c.method)).toEqual(['thread/read']);
  codex.request = async (method, params) => {
    if (method === 'thread/resume') thread.cwd = '/work/different';
    return request(method, params);
  };
  await expect(check()).rejects.toThrow('project');
  expect(calls.slice(1).map(c => c.method)).toEqual(['thread/read', 'thread/resume']);
});

test('an approver switches a Codex session through the same five modes a Claude session has, but not a swarm worker', async () => {
  const { bridge, store, calls, thread } = harnesses();
  store.saveBinding({ threadId: 't1', channelId: 'c1', parentThreadId: null, label: 'App', cwd: '/work/app', since: 0, initialTurnId: null, checkpoint: null });
  expect(await bridge.permissionMode('c1', 'owner', 'dontAsk')).toContain('never request approval');
  expect(calls.at(-1)).toEqual({ method: 'thread/settings/update', params: { threadId: 't1', approvalPolicy: 'never', collaborationMode: codexCollaboration('default') } });
  expect(await bridge.permissionMode('c1', 'owner', 'default')).toContain('ask when Codex requests approval');
  expect(calls.at(-1)?.params).toEqual({ threadId: 't1', approvalPolicy: 'on-request', collaborationMode: codexCollaboration('default') });
  expect(await bridge.permissionMode('c1', 'owner', 'plan')).toContain('Plan (read and plan only)');
  expect(calls.at(-1)?.params).toEqual({ threadId: 't1', approvalPolicy: 'on-request', collaborationMode: codexCollaboration('plan') });
  // Codex already edits inside its sandbox without asking, so acceptEdits is its default mode.
  expect(await bridge.permissionMode('c1', 'owner', 'acceptEdits')).toContain('already edits inside its sandbox');
  expect(calls.at(-1)?.params).toEqual({ threadId: 't1', approvalPolicy: 'on-request', collaborationMode: codexCollaboration('default') });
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
  // A daemon reconnect while the session is being read: the write does not go out on the new connection.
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
    // The session now reports full access. Asking for bypass again does not record that as what it had.
    settings.sandbox = { type: 'dangerFullAccess' }; settings.activePermissionProfile = null;
    await bridge.permissionMode('c1', 'owner', 'bypassPermissions');
    expect(JSON.parse(store.getMeta('codex:sandbox-before-bypass:t1')!)).toEqual(had);
    expect(await bridge.permissionMode('c1', 'owner', 'plan')).toContain('Plan');
    expect(calls.at(-1)?.params).toMatchObject({ approvalPolicy: 'on-request', collaborationMode: { mode: 'plan' }, ...had });
    expect(store.getMeta('codex:sandbox-before-bypass:t1')).toBe('');
    // With nothing to put back, a later mode change leaves the sandbox alone.
    await bridge.permissionMode('c1', 'owner', 'default');
    expect(Object.keys(calls.at(-1)!.params).toSorted()).toEqual(['approvalPolicy', 'collaborationMode', 'threadId']);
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
  for (const from of inputStates) {for (const to of inputStates) {
    const id = from + '>' + to;
    store.db.query('INSERT INTO inputs (id, threadId, text, images, state) VALUES (?,?,?,?,?)').run(id, 't1', 'text', '[]', from);
    const allowed = (inputTransitions[from] as readonly InputState[]).includes(to);
    expect([id, store.inputState(id, to)]).toEqual([id, allowed]);
    expect(store.input(id)?.state).toBe(allowed ? to : from);
  }}
  // A delivery that may already have run is not offered again, and a delivered input does not reopen.
  expect(inputTransitions.unknown).not.toContain('new');
  expect(inputTransitions.unknown).not.toContain('submitting');
  expect(inputTransitions.delivered).toEqual(['delivered']);

  const approvalStates = Object.keys(approvalTransitions) as ApprovalState[];
  let n = 0;
  for (const from of approvalStates) {for (const to of approvalStates) {
    if (to === 'pending') continue;
    const approval = store.addApproval('epoch', { id: ++n, method: 'harness/permission', params: { threadId: 't1' } }, 'c1');
    store.db.query('UPDATE approvals SET state=? WHERE token=?').run(from, approval.token);
    const allowed = (approvalTransitions[from] as readonly ApprovalState[]).includes(to);
    expect([from, to, store.approvalState(approval.token, to)]).toEqual([from, to, allowed]);
    expect(store.approval(approval.token)?.state).toBe(allowed ? to : from);
  }}
  expect([approvalTransitions.resolved, approvalTransitions.expired]).toEqual([[], []]);
});

test('the swarm treats both worker providers alike: it names a provider only to route a worker and to word a note', () => {
  // Both launchers implement every member of `WorkerLauncher`, so a difference in behavior can only come from
  // code that asks which provider it has. These are the places that do, and what each is for.
  const allowed: Record<string, number> = {
    'swarm-core.ts': 2,     // build the Claude launcher and route a spec to its launcher
    'swarm-advance.ts': 1,  // route a run's model
    'swarm-dispatch.ts': 2, // two note wordings
    'swarm-run-core.ts': 2, // the value and the name of a model option
  };
  const harnessModules = ['claude-workers.ts', 'claude-sdk.ts', 'codex-sessions.ts', 'worker-launcher.ts', 'swarm-provider.ts', 'config.ts', 'harness-config.ts', 'models.ts'];
  const harnessModule = (name: string) => harnessModules.includes(name) || /^(claude-worker|claude-sdk|codex-session)-/.test(name);
  const asksProvider = /kind\s*[!=]==\s*'(codex|claude)'|[pP]rovider\s*[!=]==\s*'claude'|\?\?\s*'codex'\)\s*[!=]==/;
  const src = join(import.meta.dir, '../src');
  const found = Object.fromEntries(readdirSync(src).filter(name => name.endsWith('.ts') && !harnessModule(name))
    .map(name => [name, readFileSync(join(src, name), 'utf8').split('\n').filter(line => asksProvider.test(line)).length] as const).filter(([, count]) => count));
  expect(found).toEqual(allowed);
  const launchers: WorkerLauncher[] = [codexWorkers(harnesses().bridge), new ClaudeWorkers(harnesses().bridge, { query: async () => { throw new Error('unused'); }, saved: async () => false, models: async () => [] })];
  expect(launchers.map(l => l.kind)).toEqual(['codex', 'claude']);
});

test('every worker-job stage the swarm writes is a move its stage table allows', () => {
  const source = readFileSync(join(import.meta.dir, '../src/swarm-job-stages.ts'), 'utf8');
  const stages = Object.keys(jobStages);
  const writes = [...source.matchAll(/SET stage='(\w+)'([^"`]*)/g)].map(m => ({ to: m[1]!, from: /stage='(\w+)'/.exec(m[2]!)?.[1] }));
  expect(writes.length).toBeGreaterThanOrEqual(7);
  for (const { to, from } of writes) {
    expect(stages).toContain(to);
    if (from) expect([from, (jobStages as Record<string, readonly string[]>)[from]]).toEqual([from, expect.arrayContaining([to])]);
  }
  const created = [...source.matchAll(/INSERT INTO board_workers\([^)]*\)\s*VALUES\s*\(([^)]*)\)/g)].flatMap(m => [...m[1]!.matchAll(/'(\w+)'/g)].map(x => x[1]!));
  // Every stage is either where a job starts or the target of a write, and nothing leaves `ended`.
  expect([...new Set([...created, ...writes.map(w => w.to)])].toSorted()).toEqual([...stages].toSorted());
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
  whenAModelChangeApplies: 'Codex reads a session’s model and effort when a turn starts, so a change leaves a running turn as it is. Claude takes it before its next response, also in a running turn (checked on the real SDK). The picker says which.',
  whatStatusReports: 'Codex is reached through one daemon, so its status line says whether that connection is up. Claude has no daemon: each session is a process started on demand, so its line says it is ready and how many are running.',
  whatAModeMeans: 'The five modes map onto each agent’s own permission model, so the description of a mode names what that agent does in it.',
  allowanceBeforeAnyReply: 'Codex reads the account’s limits from its daemon on request. Claude reports them only from a running process, so until one Claude session has answered, the Claude usage card has no allowance to show.',
  whenASessionCostShows: 'Claude reports a cost estimate for every session. Codex reports what a session cost only for accounts with a billing route, so on a subscription account its usage card has no cost line. The other sections are the same.',
  privateReviewOnCodexRequests: 'A Codex request can carry choices that only fit a private review, such as saving a command rule, so its card adds Review privately. A Claude request offers all of its choices on the card.',
  whatASteerDoes: 'Codex adds a steer to the running turn, which reads it at its next step, and an open request stays open. Claude reads new input only between steps and not while a request is open, so Diswarm sends a steer at interrupt priority: the card shows Steering…, an open request is declined, and the turn carries on from the steer.',
  howLongForThisSessionLasts: 'Codex keeps an approval given for the session in its daemon, for as long as the daemon has that session loaded. Diswarm stores a Claude one with the linked session and hands it to each new Claude process, so it also holds after a restart (the owner chose this); the Claude card says so.',
  howAPlanIsReviewed: 'A Claude plan is a request made inside its running turn, so the review card carries the plan and offers approval with or without auto-accepting edits. A Codex plan is the answer of a finished plan-mode turn, so the review card points to the plan on the card above, and because Codex already edits inside its sandbox without asking there is one way to approve.',
  whenADecisionIsFinal: 'Codex confirms a decision after it is sent, so its card reads as submitted until then. Claude takes the decision at once.',
  whenAMidTurnMessageIsRead: 'Codex queues a message sent while a turn runs and starts it as the next turn. Claude reads it at its next step and carries on in the same turn, so the earlier card points to the later message.',
  whereAContinuationShows: 'A Codex turn that hits the usage limit has ended, so its card stays failed and a notice announces the continuation, which is a new turn with its own card. A Claude continuation is a message into the same session, so the card of the message it continues shows the wait and then the answer.',
  whatARestartInterrupts: 'The Codex daemon keeps a turn running while Diswarm restarts, and the card catches up afterwards. A Claude session or worker runs in a process Diswarm starts, so a restart, or that process ending, cuts its turn; its card says so, the next message resumes the session and, with autoContinueAfterRestart, a restart continues the turn itself.',
  whichSessionsCanBeLinked: 'The Codex daemon shares a session with every client, so one that is open in a terminal can also be driven from Discord. The Agent SDK cannot join another process’s session, so a Claude session that a terminal has open is refused until it is closed there. Linking and discovery are otherwise the same.',
  slashCommandsInAMessage: 'Claude Code runs a message that starts with one of its own slash commands, such as /compact or a skill, as that command, so Diswarm sends it without the sender line. Codex’s daemon has no slash commands in messages, so the text goes to the model as written. The /diswarm commands for goal, model, mode, steer and stop work on both.',
  whichWorkersRunOnClaude: 'Swarm workers run on Codex unless the config names Claude for reviewers or for implementers, because Claude workers spend the harness owner’s Claude allowance. Launch, model choice, run budget, steering and the worker card are the same for both.',
  howAWorkerIsConfined: 'A Codex worker runs inside the sandbox of its permission profile, and an implementer asks Discord when it wants to step outside it. A Claude worker has a fixed tool list instead: a reviewer may only read, and an implementer edits its checkout freely and asks Discord before any other command. Both ask on the same card with the same choices.',
  howASubAgentIsAnnounced: 'A Codex sub-agent is a session of its own in the daemon, linked like any session, so a card announces it and each of its turns has a card. A Claude sub-agent is a tool call inside its parent, so it has one card from its first step to its result. Both show in the parent’s thread under the sub-agent’s name.',
  whyAContinuationIsCalledOff: 'A waiting continuation can end early for reasons that belong to each agent’s connection: Codex’s daemon was reconnecting at the reset, or Claude’s process could not be reopened or its limit moved. Each notice names its reason and ends with the same next step.',
  whoChecksAGoal: 'Codex tracks a goal in its daemon and starts each further turn itself. Claude checks its goal with a stop hook at the end of each turn, so the goal card names that check and says what a completed or blocked check means.',
  whatPausingAGoalStops: 'Pausing or clearing a Codex goal leaves a running turn to finish, so the receipt points to stop. A Claude goal keeps its turn going until Claude is told, so pausing or clearing ends the turn at its next tool boundary.',
  whatAnExpiredRequestSays: 'Codex sends an unanswered request again after a reconnect, so its expired card points to the new one. A Claude request ends with its turn or process, so its card says it is closed.',
} as const;

const sideBySideSession = '0b4f3c2a-9d1e-4f6a-8b7c-5d4e3f2a1b0c';
interface FakeCodexParams {
  threadId?: string; limit?: number; clientUserMessageId?: string; input?: Array<{ type: string; text?: string; url?: string }>;
  queuedSubmissionId?: string; expectedTurnId?: string; objective?: string;
}
/** One session on each harness, driven through the same steps, with the cards Discord would show. */
async function sideBySide(autoContinueAtUsageLimit = false) {
  const turns: Turn[] = [];
  const status = { type: 'idle' };
  const goal: { now: ThreadGoal | null } = { now: null };
  const sent: string[] = [];
  const limit: { usedPercent: number; resetsAt: number | null } = { usedPercent: 35, resetsAt: null };
  const queue: Array<{ id: string; clientUserMessageId: string; input?: Array<{ type: string; text?: string; url?: string }> }> = []; const started = { count: 0 };
  const config: Config = { stateDir: '/unused', guildId: 'guild', channelId: 'parent', sessionForumId: 'parent', projectRoots: ['/work'], allowedUserIds: ['owner', 'member'],
    approverUserIds: ['owner', 'member'], autoDiscover: false, socketPath: '/unused', harnesses: { codex: { autoContinueAtUsageLimit } } };
  const codex = Object.assign(new EventEmitter(), { epoch: 'e1', connected: true, respond: async () => {},
    request: async (method: string, params: FakeCodexParams) => {
      if ((method === 'thread/read' || method === 'thread/resume') && params.threadId === 'child') return { thread: { id: 'child', parentThreadId: 't1', agentNickname: 'Scout', cwd: '/work/app', status: { type: 'active' }, threadSource: null } };
      if (method === 'thread/read' || method === 'thread/resume') return { thread: { id: 't1', cwd: '/work/app', status, threadSource: null, model: 'gpt-6', reasoningEffort: null }, model: 'gpt-6' };
      if (method === 'thread/turns/list') return { data: turns.toReversed().slice(0, params.limit ?? 50) };
      if (method === 'thread/queue/list') return { data: queue };
      if (method === 'thread/queue/add') { queue.push({ id: 'q' + queue.length, clientUserMessageId: params.clientUserMessageId!, input: params.input }); return { queuedSubmission: queue.at(-1) }; }
      if (method === 'thread/queue/start') { queue.splice(queue.findIndex(e => e.id === params.queuedSubmissionId), 1); return { turn: { id: 'T' + ++started.count } }; }
      if (method === 'turn/steer' || method === 'turn/interrupt') { sent.push(method); return { turnId: params.expectedTurnId }; }
      if (method === 'model/list') return { data: [{ id: 'gpt-6', model: 'gpt-6', displayName: 'GPT-6', description: 'Most capable', hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'high', description: '' }], defaultReasoningEffort: 'high' }] };
      if (method === 'thread/goal/get') return { goal: goal.now };
      if (method === 'thread/goal/set') {
        const next: unknown = { ...(params.objective ? { threadId: 't1', tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, tokenBudget: null } : goal.now!), ...params, updatedAt: 2 };
        goal.now = next as ThreadGoal;
        return { goal: goal.now };
      }
      if (method === 'thread/goal/clear') { goal.now = null; return { cleared: true }; }
      if (method === 'account/rateLimits/read') return { rateLimits: { limitId: 'codex', primary: { windowDurationMins: 300, ...limit } } };
      return {};
    } });
  const chat: ChatPort = { createThread: async t => 'discord/' + t.id, checkThread: async () => {}, send: async () => '1', edit: async () => {} };
  const store = new Store(':memory:');
  const bridge = new Bridge({ config, codex: codex as unknown as CodexPort, store, chat, log: () => {} });
  cleanup.push(() => bridge.stop().finally(() => store.close()));
  const sdk = fakeSdk();
  bridge.runtimes.register(new ClaudeSdkSessions(bridge, sdk.port, { ownerUserId: 'owner', autoContinueAtUsageLimit }, () => {}));
  bridge.start();
  store.saveBinding({ threadId: 't1', channelId: 'codex-channel', parentThreadId: null, label: 'App', cwd: '/work/app', since: 0, initialTurnId: null, checkpoint: null });
  const sid = sideBySideSession;
  sdk.sessions.push({ sessionId: sid, summary: 'App', lastModified: 1, cwd: '/work/app' });
  const claude = await bridge.linkSession('claude-sdk/' + sid, 'owner');
  const note = (method: string, params: object) => bridge.serial(() => bridge.codexSessions.notification({ method, params: { threadId: 't1', ...params } }));
  /** The text of the newest card whose key matches, without the footer, which names the agent and model. */
  const card = (like: string) => {
    const row = store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key LIKE ? ORDER BY rowid DESC LIMIT 1').get(like);
    const delivery = row && JSON.parse(row.payload) as { content: string; card?: { footer?: string } };
    return delivery ? [delivery.content, delivery.card?.footer?.split(' · ').at(-1)] : undefined;
  };
  return { bridge, store, sdk, turns, status, goal, limit, queue, sent, note, card, said, codexChannel: 'codex-channel', claudeChannel: claude.channelId };
}

test('the same steps read the same on a Codex card and a Claude card', async () => {
  const h = await sideBySide();
  const steps: Array<[string, unknown, unknown]> = [];
  const codexCard = () => h.card('turn:t1:T1'); const claudeCard = () => h.card('harness-reply:101');
  const both = async (label: string) => { await Bun.sleep(30); steps.push([label, codexCard(), claudeCard()]); };

  await h.bridge.serial(() => h.bridge.submit({ channelId: h.claudeChannel, id: '101', userId: 'owner', name: 'Alice', text: 'Fix it' }));
  const q = h.sdk.queries[0]!; const u = messageUuid('101');
  const claude = (message: Record<string, unknown> & { type: string }) => q.emit({ parent_tool_use_id: null, user_message_uuids: [u], ...message });
  await h.note('turn/started', { turn: { id: 'T1', status: 'inProgress' } });
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [u] });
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

  await h.note('item/started', { turnId: 'T1', item: { id: 'compact', type: 'contextCompaction' } });
  q.emit({ type: 'system', subtype: 'status', status: 'compacting' });
  await both('compacting the conversation');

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
    ['compacting the conversation', ['Looking at the tests first.\n\n-# Compacting the conversation…', 'Working']],
    ['the answer', ['Fixed.', 'Complete']],
  ]);
  for (const [label, codex, claudeSide] of steps) expect([label, claudeSide]).toEqual([label, codex]);
});

test('controls answer in the same words on both harnesses, and the declared differences still hold', async () => {
  const h = await sideBySide();
  const on = (channel: string) => ({
    stop: (user = 'owner') => h.said(() => h.bridge.control({ channelId: channel, action: 'stop', userId: user, name: 'Alice', interactionId: 'stop-' + channel + user })),
    steer: () => h.said(() => h.bridge.control({ channelId: channel, action: 'steer', text: 'go left', userId: 'owner', name: 'Alice', interactionId: 'steer-' + channel })),
    mode: (mode: string, user = 'owner') => h.said(() => h.bridge.permissionMode(channel, user, mode)),
    message: (user: string) => h.said(() => h.bridge.submit({ channelId: channel, id: 'm-' + channel + user, userId: user, name: 'Eve', text: 'hi' })),
    usage: () => h.bridge.usage(channel, 'owner').then(d => d.content),
  });
  const codex = on(h.codexChannel); const claude = on(h.claudeChannel);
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
  // whenAModelChangeApplies: one picker, each agent's own timing.
  const pickers = [await h.bridge.modelPicker(h.codexChannel, 'owner'), await h.bridge.modelPicker(h.claudeChannel, 'owner')];
  expect(pickers.map(p => p.notice)).toEqual(['Choose a model and effort, then Apply. Changes affect subsequent turns.', 'Choose a model and effort, then Apply. Changes apply from the next response.']);
  /** The picker's words and controls, without the model names, which are each agent's own. */
  const layout = (p: typeof pickers[0]) => [...JSON.stringify(modelPickerPayload(p).components[0]!.toJSON()).matchAll(/"(content|placeholder|label)":"((?:[^"\\]|\\.)*)"/g)]
    .filter(m => m[1] !== 'label' || ['Apply', 'Refresh'].includes(m[2]!)).map(m => m[1] + ': ' + m[2]!.replace(/Current: .*?\\n/, 'Current: <model · effort>\\n'));
  expect(layout(pickers[0]!)).toEqual(['content: **Session model**\\nCurrent: <model · effort>\\nChoose a model and effort, then Apply. Changes affect subsequent turns.',
    'placeholder: Model', 'placeholder: Reasoning effort', 'label: Apply', 'label: Refresh']);
  expect(layout(pickers[1]!).map(l => l.replace('Changes apply from the next response.', 'Changes affect subsequent turns.'))).toEqual(layout(pickers[0]!));
  // whatStatusReports: one line per agent, state first.
  expect(h.bridge.runtimes.status('owner')).toEqual(['Codex: connected', 'Claude Code SDK: ready · 1 session running']);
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
  const open = (thread: string) => h.store.pendingApprovals().filter(a => a.threadId === thread).at(-1);
  const codexAsks = async (id: number, method: string, params: object) => {
    await h.bridge.serial(() => h.bridge.codexSessions.serverRequest({ id, method, params: { threadId: 't1', turnId: 'T1', ...params } }));
    return open('t1')!;
  };
  await h.note('turn/started', { turn: { id: 'T1', status: 'inProgress' } });
  await h.bridge.serial(() => h.bridge.submit({ channelId: h.claudeChannel, id: '201', userId: 'owner', name: 'Alice', text: 'Go' }));
  const q = h.sdk.queries[0]!;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('201')] });
  const claudeThread = h.store.bindings().find(b => b.channelId === h.claudeChannel)!.threadId;
  const claudeAsks = async (tool: string, input: object, id: string, title?: string) => {
    const answer = (q.options.canUseTool as CanUseTool)(tool, input as Record<string, unknown>, { signal: new AbortController().signal, toolUseID: id, requestId: 'r' + id, title });
    for (let i = 0; i < 200 && open(claudeThread)?.rpcId !== JSON.stringify(id); i++) await Bun.sleep(5);
    return { approval: open(claudeThread)!, answer };
  };
  const shell = '```sh\ngit push origin main\n```\n\n**Working directory**\n`/work/app`';

  // A command: the reason, the command and where it runs, with the same decisions.
  const codexCommand = await codexAsks(1, 'item/commandExecution/requestApproval', { itemId: 'c1', command: 'git push origin main', cwd: '/work/app', reason: 'Push the fix', availableDecisions: ['accept', 'decline', 'cancel'] });
  const claudeCommand = await claudeAsks('Bash', { command: 'git push origin main' }, 'b1', 'Push the fix');
  expect(card(codexCommand.token)).toEqual({ title: 'Approval needed', buttons: ['Approve once', 'Decline', 'Cancel turn'], content: 'Push the fix\n\n' + shell });
  expect(card(claudeCommand.approval.token)).toEqual(card(codexCommand.token));
  await h.bridge.decide({ token: codexCommand.token, action: 'accept', channelId: h.codexChannel, userId: 'owner', interactionId: 'i1' });
  await h.bridge.decide({ token: claudeCommand.approval.token, action: 'accept', channelId: h.claudeChannel, userId: 'owner', interactionId: 'i2' });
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
  const codexQuestion = await codexAsks(3, 'item/tool/requestUserInput', { questions: questions.map((question, i) => ({ id: 'q' + i, ...question })) });
  const claudeQuestion = await claudeAsks('AskUserQuestion', { questions: questions.map(question => ({ ...question, multiSelect: false })) }, 'q1');
  expect(card(codexQuestion.token)).toEqual({ title: 'Your input is needed', buttons: ['Choose', 'Type answer', 'Review privately'], content: '**Which color?**\n- **Red** — Warm\n- **Blue** — Cool' });
  expect(card(claudeQuestion.approval.token)).toEqual(card(codexQuestion.token));
  (h.bridge.codexSessions as unknown as { expireApprovals(): void }).expireApprovals();
  q.fail(new Error('process exited'));
  await claudeQuestion.answer;
  for (let i = 0; i < 200 && h.store.approval(claudeQuestion.approval.token)?.state !== 'expired'; i++) await Bun.sleep(5);
  expect(card(codexQuestion.token)).toMatchObject({ title: 'Prompt expired', buttons: [] });
  expect(card(codexQuestion.token).content).toEndWith('Connection changed. Use the new card if Codex replays this request.');
  expect(card(claudeQuestion.approval.token)).toMatchObject({ title: 'Prompt expired', buttons: [] });
  expect(card(claudeQuestion.approval.token).content).toEndWith('This request is closed.');
});

test('a failure, a stop, a long answer and an empty answer end the same way on both harnesses', async () => {
  const h = await sideBySide();
  let n = 0;
  /** One turn on each side, ended as given. Returns the Codex card and the Claude card. */
  const ends = async (codex: object, claude: object, stop = false) => {
    const id = String(700 + ++n); const raw: unknown = { id: 'T' + n, ...codex }; const turn = raw as Turn;
    await h.bridge.serial(() => h.bridge.submit({ channelId: h.claudeChannel, id, userId: 'owner', name: 'Alice', text: 'Go' }));
    await h.note('turn/started', { turn: { id: turn.id, status: 'inProgress' } });
    for (let i = 0; i < 200 && h.sdk.queries[0]?.received.length !== n; i++) await Bun.sleep(5);
    const q = h.sdk.queries[0]!;
    q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid(id)] });
    if (stop) expect(await h.bridge.control({ channelId: h.claudeChannel, action: 'stop', userId: 'owner', name: 'Alice', interactionId: 'stop-' + id })).toBe('Accepted');
    h.turns.push(turn);
    await h.note('turn/completed', { turn });
    q.emit({ type: 'result', user_message_uuids: [messageUuid(id)], usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, total_cost_usd: 0, ...claude });
    await Bun.sleep(30);
    return [h.card('turn:t1:' + turn.id), h.card('harness-reply:' + id)];
  };

  const failed = await ends({ status: 'failed', error: { message: 'The model is overloaded.' } }, { subtype: 'success', is_error: true, api_error_status: 529, result: 'The model is overloaded.' });
  expect(failed[0]).toEqual(['Turn failed: The model is overloaded.', 'Failed']);
  expect(failed[1]).toEqual(failed[0]);
  // Claude names its own reasons in words, not by the SDK's result code.
  expect((await ends({ status: 'failed', error: { message: 'x' } }, { subtype: 'error_max_turns', is_error: true }))[1]).toEqual(['Turn failed: Claude reached its turn limit.', 'Failed']);
  const stopped = await ends({ status: 'interrupted', items: [] }, { subtype: 'error_during_execution', is_error: true, errors: ['aborted'] }, true);
  expect(stopped[0]).toEqual(['Turn interrupted.', 'Interrupted']);
  expect(stopped[1]).toEqual(stopped[0]);
  const long = await ends(...answered('A long line of the answer.\n'.repeat(300)));
  expect(long[0]![0]!.length).toBeLessThan(4000);
  expect(long[1]).toEqual(long[0]);
  const empty = await ends(...answered(''));
  expect(empty[0]).toEqual(['Turn complete.', 'Complete']);
  expect(empty[1]).toEqual(empty[0]);
});

test('a message sent while a turn runs is accepted the same way; when it is read is the declared difference', async () => {
  const h = await sideBySide();
  const cards = (channel: string) => h.store.db.query<{ n: number }, [string]>('SELECT count(*) n FROM outbox WHERE channel = ?').get(channel)!.n;
  const send = (channel: string, id: string) => h.bridge.serial(() => h.bridge.submit({ channelId: channel, id, userId: 'owner', name: 'Alice', text: 'Go' }));
  await send(h.codexChannel, '800');
  await send(h.claudeChannel, '801');
  h.status.type = 'active';
  await h.note('turn/started', { turn: { id: 'T1', status: 'inProgress' } });
  const q = h.sdk.queries[0]!;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('801')] });
  await Bun.sleep(30);
  const before = [cards(h.codexChannel), cards(h.claudeChannel)];
  // Both accept the second message without a card of its own yet.
  expect([await send(h.codexChannel, '810'), await send(h.claudeChannel, '811')]).toEqual(['queued', 'queued']);
  await Bun.sleep(30);
  expect([cards(h.codexChannel), cards(h.claudeChannel)]).toEqual(before);
  // whenAMidTurnMessageIsRead: Codex holds it in its queue for the next turn. Claude reads it in the running turn.
  expect(h.queue.map(e => e.clientUserMessageId)).toEqual(['810']);
  q.emit({ type: 'user', isReplay: true, uuid: messageUuid('811'), parent_tool_use_id: null, message: { role: 'user', content: 'Go' } });
  await Bun.sleep(30);
  expect(h.card('harness-reply:801')).toEqual(['Carrying on under a later message in this thread.', 'Working']);
  expect(h.card('harness-reply:811')).toEqual(['Working…', 'Working']);
  expect(h.card('turn:t1:T1')).toEqual(['Working…', 'Working']);
});

test('a usage limit announces the same wait on both harnesses; where it shows is the declared difference', async () => {
  const h = await sideBySide(true);
  const shown = (like: string) => {
    const d = JSON.parse(h.store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key LIKE ? ORDER BY rowid DESC LIMIT 1').get(like)!.payload) as Delivery;
    return [d.content.replace(/<t:\d+:R>/, '<t:when:R>'), (d.buttons ?? []).map(b => b.label)];
  };
  await h.bridge.serial(() => h.bridge.submit({ channelId: h.claudeChannel, id: '901', userId: 'owner', name: 'Alice', text: 'Go' }));
  await h.note('turn/started', { turn: { id: 'T1', status: 'inProgress' } });
  const q = h.sdk.queries[0]!; const reset = Math.floor(Date.now() / 1000) + 600;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('901')] });
  Object.assign(h.limit, { usedPercent: 100, resetsAt: reset });
  const limited = { id: 'T1', status: 'failed', error: { message: 'You have hit your usage limit.', codexErrorInfo: 'usageLimitExceeded' } } as unknown as Turn;
  h.turns.push(limited);
  await h.note('turn/completed', { turn: limited });
  q.emit({ type: 'rate_limit_event', session_id: sideBySideSession, rate_limit_info: { status: 'rejected', resetsAt: reset } });
  q.emit({ type: 'result', subtype: 'success', is_error: true, api_error_status: 429, user_message_uuid: messageUuid('901'), result: 'You have hit your usage limit.', usage: { input_tokens: 1, output_tokens: 0 } });
  await Bun.sleep(100);
  const wait = ['Usage limit reached. Continuing automatically <t:when:R> (attempt 1 of 3).', ['Cancel']];
  // whereAContinuationShows: a notice beside the failed Codex card, the message's own card on Claude.
  expect(shown('usage-continuation:%')).toEqual(wait);
  expect(shown('harness-reply:901')).toEqual(wait);
  expect(h.card('turn:t1:T1')).toEqual(['Turn failed: You have hit your usage limit.', 'Failed']);
  expect(h.card('harness-reply:901')![1]).toBe('Usage limited');
  // A stop while the continuation waits calls it off on both.
  const stop = (channel: string) => h.said(() => h.bridge.control({ channelId: channel, action: 'stop', userId: 'owner', name: 'Alice', interactionId: 'stop-' + channel }));
  expect([await stop(h.codexChannel), await stop(h.claudeChannel)]).toEqual(['Accepted', 'Accepted']);
  await Bun.sleep(30);
  expect(shown('usage-continuation:%')).toEqual(['Automatic continuation cancelled.', []]);
  expect(shown('harness-reply:901')).toEqual(['Automatic continuation cancelled.', []]);
  expect(h.store.db.query('SELECT count(*) n FROM usage_continuations').get()).toEqual({ n: 0 });
});

test('a goal reads the same on both harnesses apart from who checks it and what a pause stops', async () => {
  const h = await sideBySide();
  const claudeThread = h.store.bindings().find(b => b.channelId === h.claudeChannel)!.threadId;
  /** The same goal steps on one side: each receipt, then the goal card after it. */
  const run = async (channel: string, thread: string) => {
    const steps: unknown[] = [];
    const goalCard = () => {
      const key = h.store.goalCard(thread)?.deliveryKey;
      const row = key ? h.store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key = ?').get(key) : null;
      const d = row ? JSON.parse(row.payload) as Delivery : undefined;
      // The elapsed time is a clock reading, so it is left out of the comparison.
      return d && [d.card?.subtitle, d.content.replace(/ · \d+s\b/g, ' · <elapsed>'), (d.buttons ?? []).map(b => b.label).join(' | ')];
    };
    const act = async (action: string, input = {}, to?: ReturnType<typeof goalReply>) => {
      steps.push(action, await h.said(() => h.bridge.serial(() => h.bridge.goalAction({ channelId: channel, userId: 'owner', threadId: thread, version: h.store.goalCard(thread)!.version, action: action as never, input, reply: to }))));
      await Bun.sleep(30);
      steps.push(goalCard());
    };
    await h.bridge.serial(() => h.bridge.showGoal(channel, 'owner', goalReply('show-' + channel)));
    await act('create', { objective: 'The build is green' }, goalReply('create-' + channel));
    await act('pause');
    await act('resume');
    await act('budget', { budget: '5000' });
    await act('budget', { budget: 'lots' });
    await act('clear');
    return JSON.stringify(steps, null, 1);
  };
  const [codex, claude] = [await run(h.codexChannel, 't1'), await run(h.claudeChannel, claudeThread)];
  // whatPausingAGoalStops: the two sentences that differ, and nothing else.
  const codexWords = ['Use `/diswarm stop` to interrupt a running turn.', '-# Current work may still be running. Use `/diswarm stop` to interrupt it.'];
  const claudeWords = ['Claude stops at its next tool boundary.', '-# Claude stops at its next tool boundary. Choose Resume to continue the goal.'];
  for (const w of codexWords) expect(codex).toContain(w);
  for (const w of claudeWords) expect(claude).toContain(w);
  expect(masked(claude, claudeWords)).toBe(masked(codex, codexWords));
  expect(codex).toContain('Goal paused.');
  expect(codex).toContain('Token budget set to 5,000. Goal status: Active.');
  expect(codex).toContain('Error: Token budget must be a positive whole number');
  // whoChecksAGoal: the footer names the check.
  const footers = (channel: string) => new Set(h.store.db.query<{ payload: string }, [string]>("SELECT payload FROM outbox WHERE channel = ? AND key LIKE 'goal:%'").all(channel).map(r => (JSON.parse(r.payload) as Delivery).card?.footer));
  expect([...footers(h.codexChannel)]).toEqual(['Goal budget · Separate from account allowance']);
  expect([...footers(h.claudeChannel)]).toEqual(['Claude checks the goal after each turn · Budget is separate from account allowance']);
  // The messages Diswarm sends Claude to keep its goal in step get no card of their own, as a Codex goal change posts none.
  const claudeTurns = h.store.db.query<{ payload: string }, [string]>("SELECT payload FROM outbox WHERE channel = ? AND key LIKE 'turn:%'").all(h.claudeChannel).map(r => (JSON.parse(r.payload) as Delivery).content);
  expect(claudeTurns).toEqual(['Working…', 'Working…']);
});

test('sub-agents show in the session’s thread under their own name on both harnesses; how one is announced is the declared difference', async () => {
  const h = await sideBySide();
  await h.bridge.serial(() => h.bridge.submit({ channelId: h.claudeChannel, id: '950', userId: 'owner', name: 'Alice', text: 'Go' }));
  await h.note('turn/started', { turn: { id: 'T1', status: 'inProgress' } });
  const q = h.sdk.queries[0]!; const u = [messageUuid('950')];
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: u });
  await h.note('item/started', { turnId: 'T1', item: { id: 'c', type: 'collabAgentToolCall' } });
  q.emit({ type: 'assistant', parent_tool_use_id: null, user_message_uuids: u, message: { id: 'm1', content: [{ type: 'tool_use', id: 'a1', name: 'Agent', input: { subagent_type: 'Explore', description: 'Scout' } }] } });
  await Bun.sleep(30);
  expect(h.card('turn:t1:T1')).toEqual(['Coordinating agents…', 'Working']);
  expect(h.card('harness-reply:950')).toEqual(h.card('turn:t1:T1'));

  // Each sub-agent's work shows in the session's own thread, under the sub-agent's name.
  const child = await h.bridge.serial(() => h.bridge.codexSessions.attach('child'));
  expect(child).toMatchObject({ parentThreadId: 't1', label: 'Scout', channelId: h.codexChannel });
  const childNote = (method: string, params: object) => h.bridge.serial(() => h.bridge.codexSessions.notification({ method, params: { threadId: 'child', ...params } }));
  await childNote('turn/started', { turn: { id: 'C1', status: 'inProgress' } });
  await childNote('item/started', { turnId: 'C1', item: { id: 'cmd', type: 'commandExecution', command: 'ls', status: 'inProgress' } });
  q.emit({ type: 'assistant', parent_tool_use_id: 'a1', user_message_uuids: u, message: { id: 'm2', content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'ls' } }] } });
  await Bun.sleep(30);
  const shown = (key: string) => {
    const row = h.store.db.query<{ channel: string; payload: string }, [string]>('SELECT channel, payload FROM outbox WHERE key LIKE ?').get(key)!;
    const d = JSON.parse(row.payload) as Delivery;
    return [row.channel, d.content, d.card?.footer];
  };
  expect(shown('turn:child:C1')).toEqual([h.codexChannel, 'Running `ls`', 'Scout · Working']);
  expect(shown('%agent-a1')).toEqual([h.claudeChannel, 'Running `ls`', 'Agent · Explore · Scout · claude-opus-5-5 · Working']);
  // howASubAgentIsAnnounced: only the Codex one is linked as a session, and its card does not claim that messages reach it.
  expect(shown('attached:child')[1]).toBe('A sub-agent of this session. Its work shows on its own cards here. Messages in this thread still reach the main session.');
  expect(h.store.db.query("SELECT 1 FROM outbox WHERE channel = ? AND key LIKE 'attached:%agent%'").get(h.claudeChannel)).toBeNull();
});

test('the same words and pictures reach both agents; a slash command in a message is the declared difference', async () => {
  const h = await sideBySide();
  const picture = { type: 'image' as const, url: 'data:image/png;base64,iVBORw0KGgo=' };
  const send = (channel: string, id: string, text: string, images = [picture]) => h.bridge.serial(() => h.bridge.submit({ channelId: channel, id, userId: 'owner', name: 'Alice', text, images }));
  h.status.type = 'active';
  await send(h.codexChannel, '960', 'Look at this');
  await send(h.claudeChannel, '961', 'Look at this');
  const q = h.sdk.queries[0]!;
  for (let i = 0; i < 200 && !q.received.length; i++) await Bun.sleep(5);
  const header = '[Discord: Alice; user ID: owner]\n';
  expect(h.queue[0]!.input).toEqual([{ type: 'text', text: header + 'Look at this', text_elements: [] }, picture] as never);
  expect(q.received[0]!.message.content).toEqual([{ type: 'text', text: header + 'Look at this' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }]);

  // slashCommandsInAMessage: Claude gets its own command bare, Codex gets the text as written.
  q.commands = ['compact'];
  await send(h.codexChannel, '970', '/compact', []);
  await send(h.claudeChannel, '971', '/compact', []);
  for (let i = 0; i < 200 && q.received.length < 2; i++) await Bun.sleep(5);
  expect(h.queue[1]!.input).toEqual([{ type: 'text', text: header + '/compact', text_elements: [] }] as never);
  expect(q.received[1]!.message.content).toEqual([{ type: 'text', text: '/compact' }]);
  // A slash word Claude does not know is ordinary text there too.
  await send(h.claudeChannel, '981', '/nonsense', []);
  for (let i = 0; i < 200 && q.received.length < 3; i++) await Bun.sleep(5);
  expect(q.received[2]!.message.content).toEqual([{ type: 'text', text: header + '/nonsense' }]);
});

test('sessions are listed and linked the same way; one that a terminal has open is the declared difference', async () => {
  const h = await sideBySide();
  const listed = await h.bridge.availableSessions('owner');
  // One list for both agents, each entry with the same fields.
  expect(listed.map(s => Object.keys(s).toSorted().join())).toEqual(Array(listed.length).fill(Object.keys(listed[0]!).toSorted().join()));
  expect(listed.some(s => s.id.startsWith('claude-sdk/'))).toBe(true);
  // The first card of a linked thread reads the same.
  const first = (channel: string) => {
    const d = JSON.parse(h.store.db.query<{ payload: string }, [string]>("SELECT payload FROM outbox WHERE channel = ? AND key LIKE 'attached:%'").get(channel)?.payload ?? 'null') as Delivery | null;
    return d && [d.content, d.card?.subtitle];
  };
  expect(first(h.claudeChannel)).toEqual(['Messages here reach this agent. Use `/diswarm steer` to guide an active turn, or `/diswarm stop` to interrupt it.', 'Connected · app']);
  // whichSessionsCanBeLinked
  const other = 'a1b2c3d4-0000-4000-8000-000000000001';
  h.sdk.sessions.push({ sessionId: other, summary: 'Other', lastModified: 2, cwd: '/work/app' });
  h.sdk.open.add(other);
  expect(await h.said(() => h.bridge.linkSession('claude-sdk/' + other, 'owner'))).toBe('Error: This Claude session is open in another Claude process. Close it there first.');
  h.sdk.open.delete(other);
  expect((await h.bridge.linkSession('claude-sdk/' + other, 'owner')).channelId).toBeTruthy();
});

test('an approval for the session is offered on both harnesses; how long it lasts is the declared difference', async () => {
  const h = await sideBySide();
  const shown = (token: string) => {
    const d = JSON.parse(h.store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key=?').get('approval:' + token)!.payload) as Delivery;
    return { buttons: (d.buttons ?? []).map(b => b.label), content: d.content };
  };
  const open = (thread: string) => h.store.pendingApprovals().filter(a => a.threadId === thread).at(-1);
  await h.note('turn/started', { turn: { id: 'T1', status: 'inProgress' } });
  await h.bridge.serial(() => h.bridge.codexSessions.serverRequest({ id: 7, method: 'item/commandExecution/requestApproval',
    params: { threadId: 't1', turnId: 'T1', itemId: 'c1', command: 'git push', cwd: '/work/app', availableDecisions: ['accept', 'acceptForSession', 'decline', 'cancel'] } }));
  // privateReviewOnCodexRequests: the session-wide choice sits behind the private review there.
  expect(shown(open('t1')!.token).buttons).toEqual(['Approve once', 'Decline', 'Cancel turn', 'Review privately']);

  await h.bridge.serial(() => h.bridge.submit({ channelId: h.claudeChannel, id: '990', userId: 'owner', name: 'Alice', text: 'Go' }));
  const q = h.sdk.queries[0]!;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('990')] });
  const thread = h.store.bindings().find(b => b.channelId === h.claudeChannel)!.threadId;
  const permission: Parameters<CanUseTool>[2] = { signal: new AbortController().signal, toolUseID: 'p1', requestId: 'r1',
    suggestions: [{ type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Bash', ruleContent: 'git push:*' }] }] };
  const answer = (q.options.canUseTool as CanUseTool)('Bash', { command: 'git push' }, permission);
  for (let i = 0; i < 200 && !open(thread); i++) await Bun.sleep(5);
  const card = shown(open(thread)!.token);
  expect(card.buttons).toEqual(['Approve once', 'Approve for this session', 'Decline', 'Cancel turn']);
  // howLongForThisSessionLasts: the card says the rule outlives a restart, and the grant is stored with the linked session.
  expect(card.content).toEndWith('Approve for this session also allows, for the rest of this session and after a restart: `Bash(git push:*)`');
  await h.bridge.decide({ token: open(thread)!.token, action: 'acceptForSession', channelId: h.claudeChannel, userId: 'owner', interactionId: 'i9' });
  expect(await answer).toMatchObject({ behavior: 'allow' });
  expect(JSON.parse(h.store.getMeta('claude-sdk:session-grants:' + thread)!)).toEqual({ tools: ['Bash(git push:*)'], directories: [] });
});

test('a steer and a stop on a running turn are acknowledged the same way; what a steer does to the turn is the declared difference', async () => {
  const h = await sideBySide();
  await h.bridge.serial(() => h.bridge.submit({ channelId: h.claudeChannel, id: '995', userId: 'owner', name: 'Alice', text: 'Go' }));
  const running: Turn = { id: 'T1', status: 'inProgress', items: [] };
  h.turns.push(running);
  await h.note('turn/started', { turn: { id: 'T1', status: 'inProgress' } });
  const q = h.sdk.queries[0]!;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('995')] });
  const control = (channel: string, action: 'steer' | 'stop', text?: string) =>
    h.said(() => h.bridge.control({ channelId: channel, action, text, userId: 'owner', name: 'Alice', interactionId: action + channel + (text ?? ''), responseId: 'response-' + channel }));
  q.emit({ type: 'assistant', parent_tool_use_id: null, user_message_uuids: [messageUuid('995')], message: { id: 'm1', content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'sleep 60' } }] } });
  await Bun.sleep(20);
  expect(await control(h.codexChannel, 'steer', 'go left')).toBe('Accepted');
  expect(await control(h.claudeChannel, 'steer', 'go left')).toBe('Accepted');
  expect(await control(h.codexChannel, 'steer', ' ')).toBe('Error: Steering needs a message.');
  expect(await control(h.claudeChannel, 'steer', ' ')).toBe(await control(h.codexChannel, 'steer', ' '));
  // whatASteerDoes: Codex takes it into the turn. Claude gets it at interrupt priority and its card says it is steering.
  expect(h.sent).toEqual(['turn/steer']);
  expect(q.received.at(-1)).toMatchObject({ priority: 'now', message: { content: '[Discord steer: Alice; user ID: owner]\ngo left' } });
  // The command the steer cut short did not fail: its card says the steer is taking over.
  q.emit({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b1', is_error: true, content: 'interrupted' }] } });
  await Bun.sleep(30);
  expect(h.card('harness-reply:995')).toEqual(['Steering…', 'Working']);
  q.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['aborted'], user_message_uuids: [messageUuid('995')], usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, total_cost_usd: 0 });
  await Bun.sleep(30);
  expect(h.card('harness-reply:995')).toEqual(['Steering…', 'Working']);
  expect(h.card('turn:t1:T1')).toEqual(['Working…', 'Working']);
  expect(await control(h.codexChannel, 'stop')).toBe('Accepted');
  expect(await control(h.claudeChannel, 'stop')).toBe('Accepted');
  expect(h.sent).toEqual(['turn/steer', 'turn/interrupt']);
});

test('the usage card has the same sections on both harnesses; the cost line is the declared difference', async () => {
  const h = await sideBySide();
  await h.bridge.serial(() => h.bridge.submit({ channelId: h.claudeChannel, id: '996', userId: 'owner', name: 'Alice', text: 'Go' }));
  await h.note('turn/started', { turn: { id: 'T1', status: 'inProgress' } });
  const q = h.sdk.queries[0]!;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('996')] });
  const spent = { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 200, reasoningOutputTokens: 0, totalTokens: 1200 };
  await h.note('thread/tokenUsage/updated', { turnId: 'T1', tokenUsage: { total: spent, last: spent, modelContextWindow: 200000 } });
  q.emit({ type: 'rate_limit_event', session_id: sideBySideSession, rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.35, resetsAt: Math.floor(Date.now() / 1000) + 3600 } });
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', user_message_uuids: [messageUuid('996')], usage: { input_tokens: 1000, output_tokens: 200 },
    modelUsage: { 'claude-opus-5-5': { contextWindow: 200000 } }, total_cost_usd: 0.0123 });
  await Bun.sleep(30);
  const sections = async (channel: string) => (await h.bridge.usage(channel, 'owner')).content.split('\n').filter(l => l.startsWith('**')).map(l => l.replace(/ · \d[\d.,]*%? .*|\*\*/g, '').replace(/ · .*/, ''));
  expect(await sections(h.codexChannel)).toEqual(['5-hour allowance', 'Context', 'Session tokens']);
  // whenASessionCostShows
  expect(await sections(h.claudeChannel)).toEqual(['5-hour allowance', 'Context', 'Session cost', 'Session tokens']);
  const lines = async (channel: string) => (await h.bridge.usage(channel, 'owner')).content.split('\n');
  expect((await lines(h.claudeChannel)).filter(l => /allowance|Session tokens|in · /.test(l)).map(l => l.replace(/<t:\d+:R>/, '<t>')))
    .toEqual((await lines(h.codexChannel)).filter(l => /allowance|Session tokens|in · /.test(l)).map(l => l.replace(/<t:\d+:R>/, '<t>')));
});

test('a plan and an MCP question are reviewed on the same cards; how a plan is approved is the declared difference', async () => {
  const h = await sideBySide();
  const cards = (thread: string) => h.store.pendingApprovals().filter(a => a.threadId === thread).map(a => {
    const d = JSON.parse(h.store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key=?').get('approval:' + a.token)!.payload) as Delivery;
    return { title: d.card?.title, buttons: (d.buttons ?? []).map(b => b.label), content: d.content };
  });
  const plan = '# Add hello.txt\n\n1. Create the file.';
  const turn: Turn = { id: 'P1', status: 'completed', items: [{ id: 'P1-plan', type: 'plan', text: plan }] };
  await h.note('turn/started', { turn: { id: 'P1', status: 'inProgress' } });
  await h.note('item/completed', { turnId: 'P1', item: turn.items![0] });
  h.turns.push(turn);
  await h.note('turn/completed', { turn });
  await h.bridge.serial(() => h.bridge.submit({ channelId: h.claudeChannel, id: '997', userId: 'owner', name: 'Alice', text: 'Plan it' }));
  const q = h.sdk.queries[0]!;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', permissionMode: 'plan', user_message_uuids: [messageUuid('997')] });
  const thread = h.store.bindings().find(b => b.channelId === h.claudeChannel)!.threadId;
  void (q.options.canUseTool as CanUseTool)('ExitPlanMode', { plan }, { signal: new AbortController().signal, toolUseID: 'p1', requestId: 'r1' });
  for (let i = 0; i < 200 && !cards(thread).length; i++) await Bun.sleep(5);
  // howAPlanIsReviewed: the plan is on the Codex turn card and on the Claude review card.
  expect(h.card('turn:t1:P1')).toEqual([plan, 'Complete']);
  expect(cards('t1')).toEqual([{ title: 'Plan ready for review', buttons: ['Approve plan', 'Keep planning'],
    content: 'Codex proposed the plan above.\n\n-# Approving switches this session to its default mode and tells Codex to implement the plan.' }]);
  expect(cards(thread)).toEqual([{ title: 'Plan ready for review', buttons: ['Approve plan', 'Approve and auto-accept edits', 'Keep planning'],
    content: plan + '\n\n-# Approving lets Claude leave plan mode and start. Auto-accept also lets it edit files without asking.' }]);

  // An MCP server's question reads the same on both.
  const form = { serverName: 'deploy', mode: 'form', message: 'Which environment?', requestedSchema: { type: 'object', properties: { env: { type: 'string', title: 'Environment' } }, required: ['env'] } };
  await h.bridge.serial(() => h.bridge.codexSessions.serverRequest({ id: 9, method: 'mcpServer/elicitation/request', params: { threadId: 't1', turnId: 'P1', ...form } }));
  void (q.options.onElicitation as (request: object, options: object) => Promise<unknown>)(form, { signal: new AbortController().signal, requestId: 'e1' });
  for (let i = 0; i < 200 && cards(thread).length < 2; i++) await Bun.sleep(5);
  expect(cards('t1').at(-1)!.title).not.toBe('Plan ready for review');
  expect(cards(thread).at(-1)).toEqual(cards('t1').at(-1));
});

test('every notice that ends a waiting continuation says what to do next, on both harnesses', () => {
  // The next step, or the outcome of a continuation that did run.
  const next = /(Send a message to continue\.|Automatic continuation cancelled\.|superseded the automatic continuation\.|Check the session before continuing\.|Continued after the usage limit reset\.|^The continued turn ended as )$|^The continued turn ended as /;
  const ended: string[] = [];
  for (const file of ['claude-sdk.ts', 'claude-sdk-continuations.ts', 'codex-sessions.ts', 'codex-session-continuations.ts', 'usage-continuations.ts']) {
    for (const line of readFileSync(join(import.meta.dir, '../src', file), 'utf8').split('\n')) {
      if (!/endWait\(|cancelWaiting\(|const superseded =|export const (turnedOff|lostContact) =/.test(line) || /private (endWait|cancelWaiting)\(/.test(line)) continue;
      // A reason spliced into a notice leaves several literals; the last one carries the next step.
      const sentence = stringLiterals(line).filter(text => /[.!]$/.test(text.trim()) && text.length > 3).at(-1) ?? stringLiterals(line).filter(text => text.length > 20).at(-1);
      if (sentence) ended.push(sentence.trim());
    }
  }
  expect(ended.length).toBeGreaterThan(10);
  expect(ended.filter(text => !next.test(text))).toEqual([]);
});
