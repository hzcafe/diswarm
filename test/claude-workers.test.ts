import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CanUseTool, Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { Bridge } from '../src/bridge.js';
import { BoardService } from '../src/board-service.js';
import { ClaudeWorkers, implementerSettings, workerSession, type ClaudeWorkerSdk } from '../src/claude-workers.js';
import { defaultArtifacts, readConfig, swarmLaunchVersion, type Config, type SwarmConfig } from '../src/config.js';
import { interactRun } from '../src/discord-runs.js';
import { Store } from '../src/store.js';
import { Swarm } from '../src/swarm.js';
import { workerSpec } from '../src/swarm-provider.js';
import type { ChatPort, CodexPort, Delivery } from '../src/types.js';

const actor = '11111111111111111', other = '22222222222222222';

class FakeQuery {
  received: SDKUserMessage[] = [];
  calls: string[] = [];
  private queue: SDKMessage[] = [];
  private wake?: () => void;
  private ended = false;
  constructor(readonly options: Options, prompt: AsyncIterable<SDKUserMessage>) {
    void (async () => { for await (const m of prompt) this.received.push(m); })();
  }
  emit(message: Record<string, unknown>) { this.queue.push(message as unknown as SDKMessage); this.wake?.(); }
  init(extra: Record<string, unknown> = {}) {
    this.emit({ type: 'system', subtype: 'init', model: 'claude-sonnet-5-5', tools: ['Glob', 'Grep', 'Read', 'StructuredOutput'], mcp_servers: [], permissionMode: 'dontAsk', ...extra });
  }
  answer(output: object) {
    this.emit({ type: 'result', subtype: 'success', is_error: false, result: '', structured_output: output, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, total_cost_usd: 0 });
  }
  async *messages(): AsyncGenerator<SDKMessage, void> {
    for (;;) {
      while (this.queue.length) yield this.queue.shift()!;
      if (this.ended) return;
      await new Promise<void>(r => { this.wake = r; });
    }
  }
  asQuery(): Query {
    return Object.assign(this.messages(), {
      interrupt: async () => { this.calls.push('interrupt'); },
      close: () => { this.calls.push('close'); this.ended = true; this.wake?.(); },
    }) as unknown as Query;
  }
}
function fakeSdk() {
  const queries: FakeQuery[] = [];
  const saved = new Set<string>();
  const port: ClaudeWorkerSdk = {
    async query(prompt, options) { const q = new FakeQuery(options, prompt); queries.push(q); return q.asQuery(); },
    async saved(id) { return saved.has(id); },
  };
  return { port, queries, saved };
}
const offline = () => Object.assign(new EventEmitter(), { epoch: 'codex', connected: false,
  request: async () => { throw Error('Codex was contacted.'); }, respond: async () => { throw Error('Codex was contacted.'); } }) as CodexPort;
const until = async (check: () => unknown, ms = 8000) => {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw Error('Timed out'); await Bun.sleep(10); }
};

test('the Review provider is opt-in, needs the SDK harness, and leaves Codex specs and launch versions unchanged', async () => {
  const base: SwarmConfig = { launcherUserIds: [actor], repository: '/repo', revision: 'a'.repeat(40), workspaceRoot: '/work', maxWorkers: 1, timeoutMinutes: 5 };
  expect(workerSpec(base, 'w', true, true)).toEqual({ id: 'w', cwd: '/work/w', repository: '/repo', revision: 'a'.repeat(40), permissionProfile: undefined, codexExecutable: undefined, readOnly: true });
  const claude = { ...base, reviewProvider: 'claude' as const };
  expect(workerSpec(claude, 'w', true, true).provider).toBe('claude');
  // Read-only triage and writable workers stay on Codex.
  expect(workerSpec(claude, 'w', true, false).provider).toBeUndefined();
  expect(workerSpec(claude, 'w', false, false).provider).toBeUndefined();
  // Implementers opt in separately, and issue or revision work stays on Codex.
  const implement = { ...base, implementerProvider: 'claude' as const };
  expect(workerSpec(implement, 'w', false, false).provider).toBe('claude');
  expect(workerSpec(implement, 'w', false, false, true).provider).toBeUndefined();
  expect(workerSpec(implement, 'w', true, true).provider).toBeUndefined();
  expect(workerSpec(implement, 'w', true, false).provider).toBeUndefined();
  expect(swarmLaunchVersion(implement)).not.toBe(swarmLaunchVersion(base));
  expect(swarmLaunchVersion(implement)).not.toBe(swarmLaunchVersion(claude));
  // The pre-change formula, so existing launch versions stay valid.
  const before = new Bun.CryptoHasher('sha256').update(JSON.stringify(['recorded-discussion-v1', base.repository, base.revision, base.workspaceRoot,
    base.permissionProfile, base.maxWorkers, base.timeoutMinutes])).digest('hex').slice(0, 20);
  expect(swarmLaunchVersion(base)).toBe(before);
  expect(swarmLaunchVersion(claude)).not.toBe(swarmLaunchVersion(base));

  const dir = mkdtempSync('/tmp/dx-claude-config-');
  try {
    const repository = join(dir, 'repo'), work = join(dir, 'work');
    mkdirSync(repository); mkdirSync(work);
    const file = join(dir, 'config.json');
    const write = (extra: object) => writeFileSync(file, JSON.stringify({ guildId: '100000000000000071', channelId: '100000000000000073', allowedUserIds: [actor], approverUserIds: [actor], boardForumId: '100000000000000072', stateDir: join(dir, 's'), socketPath: join(dir, 'b.sock'),
      swarm: { ...base, repository, workspaceRoot: work }, ...extra }));
    write({ swarm: { ...base, repository, workspaceRoot: work, reviewProvider: 'claude' } });
    await expect(readConfig(file)).rejects.toThrow('harnesses.claudeSdk');
    write({ swarm: { ...base, repository, workspaceRoot: work, reviewProvider: 'claude' }, harnesses: { claudeSdk: { ownerUserId: actor } } });
    expect((await readConfig(file)).swarm?.reviewProvider).toBe('claude');
    write({ swarm: { ...base, repository, workspaceRoot: work, reviewProvider: 'codex' }, harnesses: { claudeSdk: { ownerUserId: actor } } });
    await expect(readConfig(file)).rejects.toThrow('reviewProvider');
    write({ swarm: { ...base, repository, workspaceRoot: work, implementerProvider: 'claude' } });
    await expect(readConfig(file)).rejects.toThrow('implementerProvider "claude" requires harnesses.claudeSdk');
    write({ swarm: { ...base, repository, workspaceRoot: work, implementerProvider: 'claude' }, harnesses: { claudeSdk: { ownerUserId: actor } } });
    expect((await readConfig(file)).swarm?.implementerProvider).toBe('claude');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a Review run on Claude uses only read-only tools, confirms them, and completes from structured results', async () => {
  const dir = mkdtempSync('/tmp/dx-claude-review-'), repository = join(dir, 'seed'), state = join(dir, 'state');
  mkdirSync(repository); mkdirSync(state);
  const git = (...args: string[]) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '--template=');
  writeFileSync(join(repository, 'calculator.ts'), '// Exclusive end minus start.\nexport const length = (start, end) => end - start + 1;\n');
  git('add', '--all');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@localhost', 'commit', '-qm', 'seed');
  const revision = git('rev-parse', 'HEAD'), forum = '72', post = '81';
  const config: Config = { guildId: '71', channelId: '73', boardForumId: forum, stateDir: state, socketPath: '', projectRoots: [dir], autoDiscover: false,
    allowedUserIds: [actor, other], artifacts: { ...defaultArtifacts, enabled: false }, approverUserIds: [actor],
    harnesses: { claudeSdk: { ownerUserId: actor } },
    swarm: { repository, revision, workspaceRoot: join(dir, 'work'), launcherUserIds: [actor], maxWorkers: 1, timeoutMinutes: 5, permissionProfile: 'pilot', reviewProvider: 'claude' } };
  const sdk = fakeSdk(), posts = new Map<string, string>();
  const sent: Delivery[] = [];
  const chat: ChatPort = { createThread: async t => 'session-' + t.id, checkThread: async () => {},
    send: async (_c, d) => { sent.push(d); return crypto.randomUUID(); }, edit: async (_c, _id, d) => { sent.push(d); } };
  const store = new Store(join(state, 'discordex.sqlite')), bridge = new Bridge(config, offline(), store, chat, () => {});
  const board = new BoardService(store, forum, () => {}, config, async () => true);
  board.listen(state);
  const swarm = new Swarm(bridge, board, { check: async () => {}, publish: async (step, begin, authorize) => {
    await authorize(); if (begin()) posts.set(step.marker, String(1000 + posts.size)); return posts.get(step.marker)!;
  } }, undefined, Date.now, sdk.port);
  bridge.start();
  const phone = async (command: string, args: Record<string, string>, channel = post) => {
    let response: any;
    const input: any = { id: crypto.randomUUID(), user: { id: actor }, guildId: '71', channelId: channel, channel: { isThread: () => true, parentId: forum },
      options: { getSubcommand: () => command, getInteger: () => null, getString: (k: string) => args[k] ?? null },
      isChatInputCommand: () => true, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false,
      deferReply: async () => { input.deferred = true; }, editReply: async (r: any) => { response = r; } };
    await interactRun(input, swarm.runs, config, async () => false);
    return response;
  };
  type Live = { id: string; task: string; thread: string; turn: string; cwd: string; role: string };
  const live = () => store.db.query<Live, []>("SELECT id,task,thread,turn,json_extract(spec,'$.cwd') cwd,json_extract(spec,'$.reviewRole') role FROM board_workers WHERE stage='sent' AND turn IS NOT NULL").get();
  try {
    await board.createTask('discord:' + actor, post, { action: 'create', channel: post, recordAfter: post, text: 'Review range lengths.', needs: [] }, false);
    const started = await phone('review', {});
    expect(started.content).toContain('**Review run**');
    const run = started.components[0].components.find((b: any) => b.data.label === 'Refresh').data.custom_id.split(':')[3];
    const seen = new Set<string>();
    for (let i = 0; i < 3; i++) {
      await until(() => live() && !seen.has(live()!.thread) && sdk.queries[i]?.received.length);
      const j = live()!, q = sdk.queries[i]!;
      seen.add(j.thread);
      expect(j.thread).toBe('claude-swarm/' + workerSession(j.id));
      // The worker sees only read-only tools, no settings or MCP servers, and every prompt is denied.
      expect(q.options).toMatchObject({ cwd: j.cwd, sessionId: workerSession(j.id), tools: ['Read', 'Grep', 'Glob'], allowedTools: [], settingSources: [],
        strictMcpConfig: true, mcpServers: {}, permissionMode: 'dontAsk', outputFormat: { type: 'json_schema' } });
      expect(q.options.disallowedTools).toEqual(expect.arrayContaining(['Bash', 'Edit', 'Write', 'WebFetch', 'Task']));
      expect(await (q.options.canUseTool as CanUseTool)('Read', { file_path: '/etc/passwd' }, { signal: new AbortController().signal, toolUseID: 't' } as never))
        .toMatchObject({ behavior: 'deny' });
      expect(JSON.stringify(q.received[0]!.message.content)).toContain('.git/discordex-review.json');
      const packet = JSON.parse(readFileSync(join(j.cwd, '.git/discordex-review.json'), 'utf8'));
      expect(packet).toMatchObject({ revision, role: j.role, run });
      const finding = { file: packet.files?.find((p: any) => p.path === 'calculator.ts')?.id ?? 1, line: 2, severity: 'high',
        observation: 'Exclusive range counts an extra unit.', evidence: 'Returns end - start + 1.' };
      q.init();
      q.emit({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: join(j.cwd, 'calculator.ts') } }] } });
      const output = j.role === 'find' ? { findings: [finding] }
        : j.role === 'verify' ? { verdicts: packet.findings.map((_: unknown, n: number) => ({ finding: n + 1, disposition: 'confirmed', severity: 'medium', reason: 'Checked' })) }
        : { issues: [{ findings: ['1.1'], fix: 'Remove the extra unit.' }] };
      q.answer({ status: 'completed', summary: 'Claude ' + j.role + ' result', ...output });
      await until(() => !live() || live()!.thread !== j.thread);
      expect(q.calls).toContain('close');
    }
    await until(() => store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='completed'").get(run));
    const report = (await phone('report', { id: run })).files[0].attachment.toString();
    expect(report).toContain('[confirmed] 1.1');
    for (const thread of seen) expect(report).toContain('session ' + thread + ' · turn');
    // Each worker has a read-only Discord session thread that mirrors progress and declines messages.
    const binding = store.binding([...seen][0]!)!;
    expect(binding.harness).toMatchObject({ id: 'claude-swarm', nativeId: workerSession(store.db.query<{ id: string }, [string]>('SELECT id FROM board_workers WHERE thread=?').get(binding.threadId)!.id) });
    expect(sent.some(d => d.content?.includes('Claude find result'))).toBe(true);
    await bridge.serial(() => bridge.submit(binding.channelId, 'dm-1', actor, 'Alice', 'Please also check tests'));
    await until(() => store.input('dm-1')?.state === 'delivered');
    expect(sent.some(d => d.content?.includes('worker session does not take messages'))).toBe(true);

    // Stopping a run interrupts its running Claude reviewer.
    const stopPost = '83';
    await board.createTask('discord:' + actor, stopPost, { action: 'create', channel: stopPost, recordAfter: stopPost, text: 'Review to stop', needs: [] }, false);
    const second = await phone('review', {}, stopPost);
    const stopId = second.components[0].components.find((b: any) => b.data.label === 'Refresh').data.custom_id.split(':')[3];
    await until(() => sdk.queries[3]?.received.length && live());
    const finder = live()!, q = sdk.queries[3]!;
    q.init();
    await swarm.runs.stop(actor, stopPost, stopId);
    await until(() => q.calls.includes('interrupt'));
    q.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['aborted'], usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, total_cost_usd: 0 });
    await until(() => store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='stopped'").get(stopId));
    expect(store.db.query<{ status: string }, [string]>('SELECT status FROM claude_worker_turns WHERE turn=?').get(finder.turn)?.status).toBe('interrupted');
    expect(store.db.query('SELECT 1 FROM board_review_results WHERE run=?').get(stopId)).toBeNull();
  } finally {
    await swarm.close(); await bridge.stop(); await board.close(); store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test('a Claude worker that loads extra tools fails its turn, and a restart reports an unfinished turn as interrupted', async () => {
  const dir = mkdtempSync('/tmp/dx-claude-worker-');
  const store = new Store(join(dir, 'state.sqlite'));
  try {
    const sdk = fakeSdk();
    const host = { store, bindSession: async () => { throw Error('unused'); }, eligible: () => true, flush: async () => {} } as never;
    const workers = new ClaudeWorkers(host, sdk.port, undefined, () => {});
    const spec = { id: 'w1', cwd: join(dir, 'w1'), repository: '/r', revision: 'x', readOnly: true as const, provider: 'claude' as const };
    await expect(workers.open({ ...spec, provider: undefined })).rejects.toThrow('not configured for Claude');
    await expect(workers.open(spec, undefined, { model: 'opus', effort: null } as never)).rejects.toThrow('Codex-managed');
    const thread = await workers.open(spec);
    expect(await workers.find(spec)).toMatchObject({ id: thread.id, threadSource: 'discordex-swarm/w1', cwd: spec.cwd });
    expect((await workers.read({ ...spec, id: 'other' }, thread.id)).threadSource).toBeNull();
    const events: string[] = [];
    workers.on('notification', p => events.push(p.method + ':' + (p.params?.turn?.status ?? p.params?.status?.type)));
    const request = { clientId: 'job-1', spec, outputSchema: { type: 'object' }, text: 'Review' };
    const turn = await workers.start(thread, request);
    await expect(workers.start(thread, { ...request, clientId: 'job-2' })).rejects.toThrow('already running');
    sdk.queries[0]!.init({ tools: ['Glob', 'Grep', 'Read', 'StructuredOutput', 'Bash'], mcp_servers: [{ name: 'files', status: 'connected' }] });
    await until(() => events.includes('turn/completed:failed'));
    expect(sdk.queries[0]!.calls).toContain('interrupt');
    const [failed] = (await workers.turns(thread.id)).data;
    expect(failed).toMatchObject({ id: turn.id, status: 'failed', error: { message: expect.stringContaining('Bash, mcp:files') } });
    expect(events[0]).toBe('turn/started:inProgress');
    await expect(workers.start(thread, request)).rejects.toThrow('already sent');

    // The next turn resumes the saved transcript, then the bridge stops mid-turn.
    sdk.saved.add(workerSession('w1'));
    const second = await workers.start(thread, { ...request, clientId: 'job-3' });
    expect(sdk.queries[1]!.options).toMatchObject({ resume: workerSession('w1') });
    expect(sdk.queries[1]!.options.sessionId).toBeUndefined();
    const restarted = new ClaudeWorkers(host, sdk.port, undefined, () => {});
    expect((await restarted.turns(thread.id)).data[0]).toMatchObject({ id: second.id, status: 'interrupted' });
    workers.close();
    restarted.close();
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

const implementerInit = { tools: ['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'StructuredOutput', 'Write'], permissionMode: 'acceptEdits' };
const ask = (q: FakeQuery, command: string, signal = new AbortController().signal) =>
  (q.options.canUseTool as CanUseTool)('Bash', { command }, { signal, toolUseID: 'tool-' + command.length, title: 'Run ' + command } as never);

test('a Claude implementer edits its checkout, asks Discord for other commands, and hands in its result', async () => {
  const dir = mkdtempSync('/tmp/dx-claude-implement-'), repository = join(dir, 'seed'), state = join(dir, 'state');
  mkdirSync(repository); mkdirSync(state);
  const git = (...args: string[]) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '--template=');
  writeFileSync(join(repository, 'calc.py'), 'def add(a, b):\n    return a - b\n');
  git('add', '--all');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@localhost', 'commit', '-qm', 'seed');
  const revision = git('rev-parse', 'HEAD'), forum = '72', post = '81';
  const config: Config = { guildId: '71', channelId: '73', boardForumId: forum, stateDir: state, socketPath: '', projectRoots: [dir], autoDiscover: false,
    allowedUserIds: [actor, other], artifacts: { ...defaultArtifacts, enabled: false }, approverUserIds: [actor],
    harnesses: { claudeSdk: { ownerUserId: actor } },
    swarm: { repository, revision, workspaceRoot: join(dir, 'work'), launcherUserIds: [actor], maxWorkers: 1, timeoutMinutes: 5, implementerProvider: 'claude' } };
  const sdk = fakeSdk(), sent: { channel: string; delivery: Delivery }[] = [];
  const chat: ChatPort = { createThread: async t => 'session-' + t.id, checkThread: async () => {},
    send: async (channel, delivery) => { sent.push({ channel, delivery }); return crypto.randomUUID(); },
    edit: async (channel, _id, delivery) => { sent.push({ channel, delivery }); } };
  const store = new Store(join(state, 'discordex.sqlite')), bridge = new Bridge(config, offline(), store, chat, () => {});
  const board = new BoardService(store, forum, () => {}, config, async () => true);
  board.listen(state);
  const swarm = new Swarm(bridge, board, undefined, undefined, Date.now, sdk.port);
  bridge.start();
  type Live = { id: string; thread: string; turn: string; cwd: string; stage: string; outcome: string | null };
  const job = () => store.db.query<Live, []>("SELECT id,thread,turn,stage,json_extract(spec,'$.cwd') cwd FROM board_workers ORDER BY rowid DESC").get();
  const approvals = () => store.pendingApprovals();
  try {
    await board.createTask('discord:' + actor, post, { action: 'create', channel: post, recordAfter: post, text: 'Fix add() in calc.py.', needs: [] }, false);
    const task = board.inThread(post)!;
    await swarm.launch(actor, 'launch-1', post, task.id, task.epoch, swarmLaunchVersion(config.swarm!), 'launch');
    await until(() => sdk.queries[0]?.received.length && job()?.turn);
    const j = job()!, q = sdk.queries[0]!;
    expect(j.thread).toBe('claude-swarm/' + workerSession(j.id));
    // Writable tools, edits accepted in the checkout, and flag settings that keep file tools inside it.
    expect(q.options).toMatchObject({ cwd: j.cwd, tools: ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'], permissionMode: 'acceptEdits', allowedTools: [],
      settingSources: [], strictMcpConfig: true, mcpServers: {}, settings: implementerSettings(j.cwd) });
    expect(q.options.disallowedTools).toEqual(expect.arrayContaining(['WebFetch', 'WebSearch', 'Task', 'NotebookEdit']));
    expect(q.options.disallowedTools).not.toEqual(expect.arrayContaining(['Bash']));
    expect(implementerSettings(j.cwd).permissions).toMatchObject({ blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true,
      deny: [`Edit(/${j.cwd}/.git)`, `Edit(/${j.cwd}/.git/**)`] });
    q.init(implementerInit);
    const turnCard = () => store.db.query<{ payload: string }, [string]>("SELECT payload FROM outbox WHERE key=?").get(`turn:${j.thread}:${j.turn}`)?.payload;
    await until(() => turnCard()?.includes('Working'));

    // A command outside the safe set becomes a Discord approval in the worker's session thread.
    const binding = store.binding(j.thread)!;
    expect(binding.harness?.id).toBe('claude-swarm');
    const curl = ask(q, 'curl https://example.com');
    await until(() => approvals().length === 1);
    const card = approvals()[0]!;
    expect(card).toMatchObject({ threadId: j.thread, channel: binding.channelId });
    await until(() => turnCard()?.includes('Waiting for approval'));
    await expect(bridge.decide(card.token, 'accept', binding.channelId, other)).rejects.toThrow('approver');
    await bridge.decide(card.token, 'decline', binding.channelId, actor);
    expect(await curl).toMatchObject({ behavior: 'deny', message: 'Declined from Discord.' });
    const tests = ask(q, 'python3 -m pytest');
    await until(() => approvals().length === 1);
    await bridge.decide(approvals()[0]!.token, 'accept', binding.channelId, actor);
    expect(await tests).toMatchObject({ behavior: 'allow' });
    await expect(bridge.decide(card.token, 'accept', binding.channelId, actor)).rejects.toThrow();
    await until(() => turnCard()?.includes('Working'));

    q.emit({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'python3 -m pytest' } }] } });
    q.answer({ status: 'completed', summary: 'Fixed add() to return a + b.' });
    await until(() => job()?.stage === 'ended');
    expect(board.tasks.get(task.id).state).toBe('completed');
    await until(() => sent.some(s => s.channel === binding.channelId && s.delivery.content?.includes('Fixed add()')));
    expect(sent.some(s => s.channel === post && s.delivery.content?.includes('Fixed add()'))).toBe(true);
    expect(sent.some(s => s.channel === post && s.delivery.content?.includes('Claude worker session <#' + binding.channelId + '>. Approvals are available there.'))).toBe(true);
  } finally {
    await swarm.close(); await bridge.stop(); await board.close(); store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test('a stopped Claude implementer task ends its open approvals, and init must confirm acceptEdits', async () => {
  const dir = mkdtempSync('/tmp/dx-claude-implement-stop-');
  const store = new Store(join(dir, 'state.sqlite'));
  let stopped = false;
  try {
    const sdk = fakeSdk(), bound: string[] = [];
    const host = { store, eligible: () => true, flush: async () => {},
      bindSession: async (harness: string, s: { id: string; cwd: string; name: string }) => {
        const binding = { threadId: harness + '/' + s.id, channelId: 'session-1', cwd: s.cwd, label: s.name, harness: { id: harness, nativeId: s.id } } as never;
        store.saveBinding(binding); bound.push(s.id); return binding;
      } } as never;
    const workers = new ClaudeWorkers(host, sdk.port, () => stopped, () => {});
    const spec = { id: 'w2', cwd: join(dir, 'w2'), repository: '/r', revision: 'x', provider: 'claude' as const };
    const thread = await workers.open(spec);
    expect(thread.name).toBe('Claude worker');
    await workers.bindSession(thread, workers.epoch);
    const request = { clientId: 'job-1', spec, outputSchema: { type: 'object' }, text: 'Implement' };
    const events: string[] = [];
    workers.on('notification', p => events.push(p.method + ':' + (p.params?.turn?.status ?? p.params?.status?.type)));

    // A writable worker that reports dontAsk instead of acceptEdits fails closed.
    await workers.start(thread, request);
    sdk.queries[0]!.init({ ...implementerInit, permissionMode: 'default' });
    await until(() => events.includes('turn/completed:failed'));
    expect((await workers.turns(thread.id)).data[0]?.error?.message).toContain('mode default');

    const turn = await workers.start(thread, { ...request, clientId: 'job-2' });
    const q = sdk.queries[1]!;
    q.init(implementerInit);
    const pending = ask(q, 'make deploy');
    await until(() => store.pendingApprovals().length === 1);
    const approval = store.pendingApprovals()[0]!;
    expect(workers.harness.approvals!.current(store.binding(thread.id)!, approval)).toBe(true);
    // Once the swarm stops the task, the approval is no longer current and is denied.
    stopped = true;
    expect(workers.harness.approvals!.current(store.binding(thread.id)!, approval)).toBe(false);
    await expect(workers.harness.approvals!.decide(store.binding(thread.id)!, approval, { actor, action: 'accept' } as never)).rejects.toThrow('no longer holds');
    expect(await pending).toMatchObject({ behavior: 'deny' });
    expect(store.approval(approval.token)?.state).toBe('expired');
    // New requests are refused while stopped, and an interrupt ends the turn.
    expect(await ask(q, 'ls -la /')).toMatchObject({ behavior: 'deny' });
    stopped = false;
    const again = ask(q, 'make test');
    await until(() => store.pendingApprovals().length === 1);
    await workers.interrupt(thread.id, turn.id);
    expect(await again).toMatchObject({ behavior: 'deny', message: 'The swarm stopped this task.' });
    expect(q.calls).toContain('interrupt');
    // A cancelled request expires its card.
    q.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['aborted'], usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, total_cost_usd: 0 });
    await until(() => events.filter(e => e.startsWith('turn/completed')).length === 2);
    expect((await workers.turns(thread.id)).data[0]).toMatchObject({ id: turn.id, status: 'interrupted' });

    // A restart expires approvals left open by the previous process.
    await workers.start(thread, { ...request, clientId: 'job-3' });
    sdk.queries[2]!.init(implementerInit);
    void ask(sdk.queries[2]!, 'make release');
    await until(() => store.pendingApprovals().length === 1);
    const left = store.pendingApprovals()[0]!;
    const restarted = new ClaudeWorkers(host, sdk.port, () => false, () => {});
    expect(store.approval(left.token)?.state).toBe('expired');
    workers.close(); restarted.close();
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
