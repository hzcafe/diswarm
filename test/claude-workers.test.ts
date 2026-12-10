import { toolPermissionReview } from '../src/permission-relay.js';
import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CanUseTool, Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { Bridge } from '../src/bridge.js';
import { BoardService } from '../src/board-service.js';
import { regressionReceipt } from '../src/issue-implementation.js';
import { seededUuid } from '../src/claude-query.js';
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
  /** What the experimental usage request answers, or an error to throw. Absent, the query has no such method. */
  cost?: number | Error;
  asQuery(): Query {
    const query = Object.assign(this.messages(), {
      interrupt: async () => { this.calls.push('interrupt'); },
      close: () => { this.calls.push('close'); this.ended = true; this.wake?.(); },
    });
    // Read on each access, so a test can add, change or fail the request while the turn runs.
    Object.defineProperty(query, 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET', { get: () => this.cost === undefined ? undefined
      : async () => { if (this.cost instanceof Error) throw this.cost; return { session: { total_cost_usd: this.cost } }; } });
    return query as unknown as Query;
  }
}
const models = [
  { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default', description: '', supportedEffortLevels: ['low', 'high'] },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet', description: '', supportedEffortLevels: ['low', 'high'] },
];
function fakeSdk() {
  const queries: FakeQuery[] = [];
  const saved = new Set<string>();
  const port: ClaudeWorkerSdk = {
    async query(prompt, options) { const q = new FakeQuery(options, prompt); queries.push(q); return q.asQuery(); },
    async saved(id) { return saved.has(id); },
    async models() { return models as never; },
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
  expect(workerSpec(base, 'w', true)).toEqual({ id: 'w', cwd: '/work/w', repository: '/repo', revision: 'a'.repeat(40), permissionProfile: undefined, codexExecutable: undefined, readOnly: true });
  // Each provider setting covers every worker of its kind: read-only workers follow reviewProvider, writable ones implementerProvider.
  const claude = { ...base, reviewProvider: 'claude' as const };
  expect(workerSpec(claude, 'w', true).provider).toBe('claude');
  expect(workerSpec(claude, 'w', false).provider).toBeUndefined();
  const implement = { ...base, implementerProvider: 'claude' as const };
  expect(workerSpec(implement, 'w', false).provider).toBe('claude');
  expect(workerSpec(implement, 'w', true).provider).toBeUndefined();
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
    // A swarm can run without Codex only when every worker runs on Claude.
    const claudeOnly = { codex: { enabled: false }, claudeSdk: { ownerUserId: actor } };
    write({ swarm: { ...base, repository, workspaceRoot: work, implementerProvider: 'claude' }, harnesses: claudeOnly });
    await expect(readConfig(file)).rejects.toThrow('swarm.reviewProvider');
    write({ swarm: { ...base, repository, workspaceRoot: work, implementerProvider: 'claude', reviewProvider: 'claude' }, harnesses: claudeOnly });
    expect((await readConfig(file)).harnesses?.codex?.enabled).toBe(false);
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
    // Each worker has a Discord session thread that mirrors progress. A message there has nothing to join once the turn is over.
    const binding = store.binding([...seen][0]!)!;
    expect(binding.harness).toMatchObject({ id: 'claude-swarm', nativeId: workerSession(store.db.query<{ id: string }, [string]>('SELECT id FROM board_workers WHERE thread=?').get(binding.threadId)!.id) });
    expect(sent.some(d => d.content?.includes('Claude find result'))).toBe(true);
    await bridge.serial(() => bridge.submit(binding.channelId, 'dm-1', actor, 'Alice', 'Please also check tests'));
    await until(() => store.input('dm-1')?.state === 'delivered');
    expect(sent.some(d => d.content?.includes('This worker is not running a turn, so the message was not delivered.'))).toBe(true);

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

test('reopening a partially upgraded worker keeps its model and token count and fills missing columns', () => {
  const store = new Store(':memory:');
  const host = { store, bindSession: async () => { throw Error('unused'); }, eligible: () => true, flush: async () => {} };
  const sdk = fakeSdk();
  try {
    const install = () => new ClaudeWorkers(host, sdk.port).close();
    install();
    store.db.exec(`ALTER TABLE claude_workers DROP COLUMN effort;
      ALTER TABLE claude_worker_turns DROP COLUMN usdMicros;
      ALTER TABLE claude_worker_turns DROP COLUMN resumes;
      INSERT INTO claude_workers(thread,worker,cwd,session,model) VALUES ('t','w','/work','s','chosen');
      INSERT INTO claude_worker_turns(turn,thread,client,status,items,at,tokens) VALUES ('v','t','c','completed','[]',1,17);`);
    for (let attempt = 0; attempt < 2; attempt++) {
      install();
      expect(store.db.query('SELECT model,effort FROM claude_workers').get()).toEqual({ model: 'chosen', effort: null });
      expect(store.db.query('SELECT tokens,usdMicros,resumes FROM claude_worker_turns').get()).toEqual({ tokens: 17, usdMicros: 0, resumes: 0 });
    }
  } finally { store.close(); }
});

test('a Claude worker that loads extra tools fails its turn, and a turn cut off by a restart is picked up again', async () => {
  const dir = mkdtempSync('/tmp/dx-claude-worker-');
  const store = new Store(join(dir, 'state.sqlite'));
  try {
    const sdk = fakeSdk();
    const host = { store, bindSession: async () => { throw Error('unused'); }, eligible: () => true, flush: async () => {} } as never;
    const workers = new ClaudeWorkers(host, sdk.port, undefined, () => {});
    const spec = { id: 'w1', cwd: join(dir, 'w1'), repository: '/r', revision: 'x', readOnly: true as const, provider: 'claude' as const };
    await expect(workers.open({ ...spec, provider: undefined })).rejects.toThrow('not configured for Claude');
    // A Codex model, an unlisted Claude model and an unknown effort are refused before a session exists.
    await expect(workers.open(spec, undefined, { model: 'gpt-5' })).rejects.toThrow('not a Claude model');
    await expect(workers.open(spec, undefined, { model: 'opus-9', provider: 'claude' })).rejects.toThrow('does not offer the run model');
    await expect(workers.open(spec, undefined, { model: 'sonnet', effort: 'extreme', provider: 'claude' })).rejects.toThrow('effort');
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
    sdk.queries[1]!.init();
    sdk.queries[1]!.emit({ type: 'assistant', parent_tool_use_id: null, message: { id: 'before', usage: { input_tokens: 400, output_tokens: 100 }, content: [{ type: 'text', text: 'Reading' }] } });
    await until(() => store.db.query<{ tokens: number }, [string]>('SELECT tokens FROM claude_worker_turns WHERE turn=?').get(second.id)?.tokens === 500);
    workers.close();

    // A restarted bridge picks the turn up again in the same Claude session, as a Codex turn carries on in the daemon.
    const restarted = new ClaudeWorkers(host, sdk.port, undefined, () => {});
    const later: string[] = [];
    restarted.on('notification', p => later.push(p.method + ':' + (p.params?.turn?.status ?? p.params?.status?.type ?? p.params?.tokenUsage?.total?.totalTokens)));
    expect((await restarted.turns(thread.id)).data[0]).toMatchObject({ id: second.id, status: 'inProgress' });
    await restarted.recover();
    const resumed = sdk.queries[2]!;
    expect(resumed.options).toMatchObject({ resume: workerSession('w1'), tools: ['Read', 'Grep', 'Glob'], permissionMode: 'dontAsk', outputFormat: { type: 'json_schema', schema: { type: 'object' } } });
    await until(() => resumed.received.length === 1);
    expect((resumed.received[0]!.message.content as Array<{ text: string }>)[0]!.text).toContain('Diswarm restarted while you were working on this task');
    await expect(restarted.start(thread, { ...request, clientId: 'job-4' })).rejects.toThrow('already running');
    resumed.init();
    // Usage carries on from what the turn had used before the restart.
    resumed.emit({ type: 'assistant', parent_tool_use_id: null, message: { id: 'after', usage: { input_tokens: 150, output_tokens: 50 }, content: [{ type: 'text', text: 'Continuing' }] } });
    await until(() => later.includes('thread/tokenUsage/updated:700'));
    resumed.answer({ status: 'completed', summary: 'Finished after the restart' });
    await until(() => later.includes('turn/completed:completed'));
    expect((await restarted.turns(thread.id)).data[0]).toMatchObject({ id: second.id, status: 'completed' });
    restarted.close();

    // A turn whose first message did not reach Claude starts with its task. One the swarm stopped meanwhile is not picked up.
    sdk.saved.clear();
    const fresh = new ClaudeWorkers(host, sdk.port, undefined, () => {});
    const third = await fresh.start(thread, { ...request, clientId: 'job-5', text: 'Review the parser' });
    const waiting = await fresh.start(await fresh.open({ ...spec, id: 'w1b', cwd: join(dir, 'w1b') }), { ...request, spec: { ...spec, id: 'w1b', cwd: join(dir, 'w1b') }, clientId: 'job-6' });
    fresh.close();
    const again = new ClaudeWorkers(host, sdk.port, undefined, () => {});
    await again.interrupt('', waiting.id);
    const before = sdk.queries.length;
    await again.recover();
    expect(sdk.queries).toHaveLength(before + 1);
    await until(() => sdk.queries.at(-1)!.received.length === 1);
    expect((sdk.queries.at(-1)!.received[0]!.message.content as Array<{ text: string }>)[0]!.text).toBe('Review the parser');
    expect(store.db.query<{ status: string }, [string]>('SELECT status FROM claude_worker_turns WHERE turn=?').get(waiting.id)?.status).toBe('interrupted');
    again.close();
    // A turn that worked for ten minutes after a pickup starts the count again, so a long task outlives any number of restarts.
    const twice = new ClaudeWorkers(host, sdk.port, undefined, () => {});
    await twice.recover();
    twice.close();
    const row = () => store.db.query<{ status: string; error: string | null; resumes: number }, [string]>('SELECT status,error,resumes FROM claude_worker_turns WHERE turn=?').get(third.id)!;
    expect(row()).toMatchObject({ status: 'inProgress', resumes: 2 });
    store.db.query('UPDATE claude_worker_turns SET resumedAt=? WHERE turn=?').run(Date.now() - 11 * 60_000, third.id);
    const settled = new ClaudeWorkers(host, sdk.port, undefined, () => {});
    expect(row()).toMatchObject({ status: 'inProgress', resumes: 2 });
    await settled.recover();
    expect(row()).toMatchObject({ status: 'inProgress', resumes: 1 });
    settled.close();
    // Two pickups in a row without that is the limit: the turn is reported as interrupted instead of being tried forever.
    const next = new ClaudeWorkers(host, sdk.port, undefined, () => {});
    await next.recover();
    next.close();
    expect(row()).toMatchObject({ status: 'inProgress', resumes: 2 });
    const last = new ClaudeWorkers(host, sdk.port, undefined, () => {});
    expect(row()).toMatchObject({ status: 'interrupted', error: 'The bridge restarted during the turn.' });
    last.close();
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
    // The same choices as on a Codex worker's request.
    expect((JSON.parse(store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key=?').get('approval:' + card.token)!.payload) as Delivery).buttons?.map(b => b.label))
      .toEqual(['Approve once', 'Decline', 'Cancel turn']);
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
    // What the worker says between steps shows on its card, as a session's commentary does.
    q.emit({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'The fix is in; running the tests.' }] } });
    await until(() => turnCard()?.includes('The fix is in; running the tests.'));

    q.emit({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'python3 -m pytest' } }] } });
    q.answer({ status: 'completed', summary: 'Fixed add() to return a + b.' });
    await until(() => job()?.stage === 'ended');
    expect(board.tasks.get(task.id).state).toBe('completed');
    await until(() => sent.some(s => s.channel === binding.channelId && s.delivery.content?.includes('Fixed add()')));
    expect(sent.some(s => s.channel === post && s.delivery.content?.includes('Fixed add()'))).toBe(true);
    expect(sent.some(s => s.channel === post && s.delivery.content?.includes('Claude worker session <#' + binding.channelId + '>. Approvals and steering are available there.'))).toBe(true);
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
    const cut = await workers.start(thread, { ...request, clientId: 'job-3' });
    sdk.queries[2]!.init(implementerInit);
    void ask(sdk.queries[2]!, 'make release');
    await until(() => store.pendingApprovals().length === 1);
    const left = store.pendingApprovals()[0]!;
    const restarted = new ClaudeWorkers(host, sdk.port, () => false, () => {});
    expect(store.approval(left.token)?.state).toBe('expired');
    // A stop says the turn is paused, since the next start picks it up, as a session's card does.
    workers.close(); restarted.close();
    const card = JSON.parse(store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key=?').get(`turn:${thread.id}:${cut.id}`)!.payload);
    expect(card).toMatchObject({ content: 'Diswarm stopped during this turn. It continues when Diswarm is back.', card: { footer: expect.stringContaining('Paused') } });
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a steer reaches a running Claude worker, declines its open approval, and the steered turn supplies the result', async () => {
  const dir = mkdtempSync('/tmp/dx-claude-steer-');
  const store = new Store(join(dir, 'state.sqlite'));
  try {
    const sdk = fakeSdk();
    const host = { store, eligible: () => true, flush: async () => {},
      bindSession: async (harness: string, s: { id: string; cwd: string; name: string }) => {
        const binding = { threadId: harness + '/' + s.id, channelId: 'session-1', cwd: s.cwd, label: s.name, harness: { id: harness, nativeId: s.id } } as never;
        store.saveBinding(binding); return binding;
      } } as never;
    const workers = new ClaudeWorkers(host, sdk.port, () => false, () => {});
    const spec = { id: 'w3', cwd: join(dir, 'w3'), repository: '/r', revision: 'x', provider: 'claude' as const };
    const thread = await workers.open(spec);
    expect(workers.owns(thread.id)).toBe(true);
    expect(workers.owns('0b4f3c2a-9d1e-4f6a-8b7c-5d4e3f2a1b0c')).toBe(false);
    const binding = await workers.bindSession(thread, workers.epoch);
    const events: string[] = [];
    workers.on('notification', p => events.push(p.method + ':' + (p.params?.turn?.status ?? p.params?.status?.type)));
    const turn = await workers.start(thread, { clientId: 'job-1', spec, outputSchema: { type: 'object' }, text: 'Implement' });
    const q = sdk.queries[0]!;
    q.init(implementerInit);
    const pending = ask(q, 'make deploy');
    await until(() => store.pendingApprovals().length === 1);

    // A Discord message in the worker's session thread reaches the running turn, like a steer.
    store.addInput('901', thread.id, '[Discord: Bob; user ID: 2]\nUse port 8080');
    await workers.harness.drain(binding);
    await until(() => q.received.length === 2);
    expect(q.received[1]).toMatchObject({ priority: 'now', message: { content: '[Discord: Bob; user ID: 2]\nUse port 8080' } });
    expect(store.input('901')?.state).toBe('delivered');
    expect(await pending).toMatchObject({ behavior: 'deny' });
    q.received.splice(1, 1);
    // The same tool call asking again after it was closed is refused at once instead of waiting on a card nobody can answer.
    expect(await ask(q, 'make deploy')).toMatchObject({ behavior: 'deny', message: 'This request was already closed.' });
    const again = ask(q, 'make release');
    await until(() => store.pendingApprovals().length === 1);
    await expect(workers.steer(binding, 'another-turn', 'x', actor, 'Alice', 's0')).rejects.toThrow('no longer active');
    expect(workers.rejected(await workers.steer(binding, 'another-turn', 'x', actor, 'Alice', 's0').catch(e => e))).toBe(true);
    expect(await workers.steer(binding, turn.id, 'Use the staging target', actor, 'Alice', 's1')).toBe('Accepted');
    // A retry of the same steer is not sent twice.
    expect(await workers.steer(binding, turn.id, 'Use the staging target', actor, 'Alice', 's1')).toBe('Accepted');
    expect(await again).toMatchObject({ behavior: 'deny' });
    expect(store.pendingApprovals()).toHaveLength(0);
    await until(() => q.received.length === 2);
    const steer = q.received[1]!;
    expect(steer).toMatchObject({ priority: 'now', message: { content: '[Discord: Alice; user ID: ' + actor + ']\nUse the staging target' } });

    // The interrupted turn ends first. Its result is not the worker's answer.
    q.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, total_cost_usd: 0 });
    await Bun.sleep(30);
    expect(events).not.toContain('turn/completed:failed');
    q.init(implementerInit);
    q.emit({ type: 'result', subtype: 'success', is_error: false, result: '', structured_output: { status: 'completed', summary: 'Deployed to staging' },
      user_message_uuids: [seededUuid('diswarm-worker-input:901'), steer.uuid], usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, total_cost_usd: 0 });
    await until(() => events.includes('turn/completed:completed'));
    expect((await workers.turns(thread.id)).data[0]?.items?.at(-1)?.text).toContain('Deployed to staging');
    await expect(workers.steer(binding, turn.id, 'Too late', actor, 'Alice', 's2')).rejects.toThrow('no longer active');
    workers.close();
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}, 30000);

test('a run model reaches a Claude worker, Claude must confirm it, and usage is metered for run budgets', async () => {
  const dir = mkdtempSync('/tmp/dx-claude-model-');
  const store = new Store(join(dir, 'state.sqlite'));
  try {
    const sdk = fakeSdk();
    const host = { store, eligible: () => true, flush: async () => {},
      bindSession: async (harness: string, s: { id: string; cwd: string; name: string }) => {
        const binding = { threadId: harness + '/' + s.id, channelId: 'session-1', cwd: s.cwd, label: s.name, harness: { id: harness, nativeId: s.id } } as never;
        store.saveBinding(binding); return binding;
      } } as never;
    const workers = new ClaudeWorkers(host, sdk.port, () => false, () => {});
    expect(await workers.models()).toEqual([{ model: 'default', name: 'Default', efforts: ['low', 'high'] }, { model: 'sonnet', name: 'Sonnet', efforts: ['low', 'high'] }]);
    const selection = { model: 'sonnet', effort: 'high', provider: 'claude' as const };
    const spec = { id: 'w4', cwd: join(dir, 'w4'), repository: '/r', revision: 'x', provider: 'claude' as const };
    const thread = await workers.open(spec, undefined, selection);
    // The swarm compares these with the selection before it sends the turn.
    expect(thread).toMatchObject({ model: 'sonnet', reasoningEffort: 'high' });
    expect(await workers.read(spec, thread.id)).toMatchObject({ model: 'sonnet', reasoningEffort: 'high' });
    const events: Array<{ method: string; tokens?: number; status?: string }> = [];
    workers.on('notification', p => events.push({ method: p.method!, tokens: p.params?.tokenUsage?.total?.totalTokens, status: p.params?.turn?.status }));

    // An empty session meters as no turns and no usage, with a dollar meter to take a baseline from.
    expect(await workers.meter.turns(thread.id)).toEqual({ data: [], nextCursor: null });
    expect(await workers.meter.usage(thread.id)).toEqual({ threadId: thread.id, estimatedUsageUsdMicros: 0, groups: [] });

    // Claude starting another model than the run chose fails the turn before any work.
    await workers.start(thread, { clientId: 'w4-a', spec, selection, outputSchema: { type: 'object' }, text: 'Implement' });
    expect(sdk.queries[0]!.options).toMatchObject({ model: 'sonnet', effort: 'high' });
    sdk.queries[0]!.init({ ...implementerInit, model: 'claude-opus-5-5' });
    await until(() => events.some(e => e.status === 'failed'));
    expect((await workers.turns(thread.id)).data[0]?.error?.message).toContain('did not confirm the run’s model selection');

    const turn = await workers.start(thread, { clientId: 'w4', spec, selection, outputSchema: { type: 'object' }, text: 'Implement' });
    const q = sdk.queries[1]!;
    q.init({ ...implementerInit, model: 'claude-sonnet-5-5' });
    const usage = { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 40, output_tokens: 50 };
    // One response arrives as two messages that repeat its usage. It is counted once.
    for (const type of ['thinking', 'text']) q.emit({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg-1', usage, content: [{ type }] } });
    q.emit({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg-2', usage: { ...usage, output_tokens: 150 }, content: [{ type: 'text' }] } });
    await until(() => events.some(e => e.method === 'thread/tokenUsage/updated' && e.tokens === 500));
    expect(events.filter(e => e.method === 'thread/tokenUsage/updated').map(e => e.tokens)).toEqual([200, 200, 500]);
    // Without the SDK's running-cost request, or when it fails, the cost stays at what earlier turns reported.
    expect(await workers.meter.usage(thread.id)).toMatchObject({ estimatedUsageUsdMicros: 0, groups: [{ totalTokens: 500 }] });
    q.cost = Error('not available');
    expect(await workers.meter.usage(thread.id)).toMatchObject({ estimatedUsageUsdMicros: 0 });
    // With it, the meter reads what the running turn has cost so far; a lower later reading leaves it where it was.
    q.cost = 0.004;
    expect(await workers.meter.usage(thread.id)).toMatchObject({ estimatedUsageUsdMicros: 4000, groups: [{ totalTokens: 500 }] });
    q.cost = 0.003;
    expect(await workers.meter.usage(thread.id)).toMatchObject({ estimatedUsageUsdMicros: 4000 });
    // The result's totals and cost settle the turn.
    q.emit({ type: 'result', subtype: 'success', is_error: false, result: '', structured_output: { status: 'completed', summary: 'Done' },
      usage: { input_tokens: 20, cache_read_input_tokens: 200, cache_creation_input_tokens: 80, output_tokens: 230 }, modelUsage: {}, total_cost_usd: 0.0125 });
    await until(() => events.some(e => e.status === 'completed'));
    expect(await workers.meter.usage(thread.id)).toEqual({ threadId: thread.id, estimatedUsageUsdMicros: 12_500, groups: [{ totalTokens: 530 }] });
    const history = await workers.meter.turns(thread.id);
    expect(history.data.map(t => t.status)).toEqual(['failed', 'completed']);
    expect(history.data[1]!.items).toContainEqual(expect.objectContaining({ type: 'userMessage', clientId: 'w4' }));
    expect(turn.id).toBe(history.data[1]!.id);

    // Under a USD budget Claude gets what is left as its own spending cap, and a turn it stops there fails with that reason.
    const capped = { ...spec, id: 'w4-capped', cwd: join(dir, 'w4-capped') };
    const cappedThread = await workers.open(capped);
    await workers.start(cappedThread, { clientId: 'w4-capped', spec: capped, outputSchema: { type: 'object' }, text: 'Implement', usdLeftMicros: 250_000 });
    const cq = sdk.queries[2]!;
    expect(cq.options.maxBudgetUsd).toBe(0.25);
    expect(q.options.maxBudgetUsd).toBeUndefined();
    cq.init(implementerInit);
    cq.emit({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, usage: { input_tokens: 5, output_tokens: 5 }, modelUsage: {}, total_cost_usd: 0.26 });
    await until(() => events.filter(e => e.status === 'failed').length === 2);
    expect((await workers.turns(cappedThread.id)).data[0]?.error?.message).toBe('The run’s USD budget ran out during this turn.');
    expect(await workers.meter.usage(cappedThread.id)).toEqual({ threadId: cappedThread.id, estimatedUsageUsdMicros: 260_000, groups: [{ totalTokens: 10 }] });
    workers.close();
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}, 30000);

test('a Claude worker records its shell commands, so a regression receipt reads the failing and passing runs', async () => {
  const dir = mkdtempSync('/tmp/dx-claude-commands-');
  const store = new Store(join(dir, 'state.sqlite'));
  try {
    const sdk = fakeSdk();
    const host = { store, eligible: () => true, flush: async () => {},
      bindSession: async (harness: string, s: { id: string; cwd: string; name: string }) => {
        const binding = { threadId: harness + '/' + s.id, channelId: 'session-1', cwd: s.cwd, label: s.name, harness: { id: harness, nativeId: s.id } } as never;
        store.saveBinding(binding); return binding;
      } } as never;
    const workers = new ClaudeWorkers(host, sdk.port, () => false, () => {});
    const spec = { id: 'w5', cwd: join(dir, 'w5'), repository: '/r', revision: 'x', provider: 'claude' as const };
    const thread = await workers.open(spec);
    const done: string[] = [];
    workers.on('notification', p => { if (p.method === 'turn/completed') done.push(p.params?.turn?.status); });
    await workers.start(thread, { clientId: 'w5', spec, outputSchema: { type: 'object' }, text: 'Fix the bug' });
    const q = sdk.queries[0]!;
    // Every command starts in the checkout root, which is what lets a record name where it ran.
    expect((q.options.env as Record<string, string>).CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR).toBe('1');
    q.init(implementerInit);
    const command = 'bun test tests/totals.test.ts';
    const bash = (id: string, input: Record<string, unknown>) => q.emit({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg-' + id, content: [{ type: 'tool_use', id, name: 'Bash', input }] } });
    const result = (id: string, content: unknown, is_error = false, tool_use_result: unknown = { stdout: '', stderr: '', interrupted: false }) =>
      q.emit({ type: 'user', parent_tool_use_id: null, tool_use_result, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } });
    bash('t1', { command }); result('t1', 'Exit code 1\n1 fail', true, 'Error: Exit code 1\n1 fail');
    bash('t2', { command: 'cd tests && ' + command }); result('t2', '1 pass');
    bash('t3', { command, run_in_background: true }); result('t3', 'Command running in background');
    bash('t4', { command }); result('t4', [{ type: 'text', text: 'stopped' }], true, { stdout: '', stderr: '', interrupted: true });
    bash('t5', { command }); result('t5', [{ type: 'text', text: '1 pass' }]);
    q.answer({ status: 'completed', summary: 'Fixed' });
    await until(() => done.includes('completed'));
    const turn = (await workers.turns(thread.id)).data[0]!;
    const commands = turn.items!.filter(i => i.type === 'commandExecution');
    expect(commands.map(c => [c.id, c.command, c.cwd, c.status, c.exitCode])).toEqual([
      ['t1', command, spec.cwd, 'failed', 1],
      ['t2', 'cd tests && ' + command, spec.cwd, 'completed', 0],
      ['t4', command, spec.cwd, 'failed', null],
      ['t5', command, spec.cwd, 'completed', 0],
    ]);
    expect(regressionReceipt({ kind: 'bug', command }, turn, spec.cwd)).toEqual({ command, turn: turn.id, red: { item: 't1', exit: 1 }, green: { item: 't5', exit: 0 } });
    // A different command, or the same one from another directory, is no receipt.
    expect(() => regressionReceipt({ kind: 'bug', command: 'bun test' }, turn, spec.cwd)).toThrow('did not finish the approved regression command');
    expect(() => regressionReceipt({ kind: 'bug', command }, turn, spec.cwd + '/tests')).toThrow();
    workers.close();
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}, 30000);

test('a Claude worker’s card reads like a Codex worker’s: the remark stays above the step, and the step is marked finished or failed', async () => {
  const dir = mkdtempSync('/tmp/dx-claude-card-');
  const store = new Store(join(dir, 'state.sqlite'));
  try {
    const sdk = fakeSdk();
    const host = { store, eligible: () => true, flush: async () => {},
      bindSession: async (harness: string, s: { id: string; cwd: string; name: string }) => {
        const binding = { threadId: harness + '/' + s.id, channelId: 'session-1', cwd: s.cwd, label: s.name, harness: { id: harness, nativeId: s.id } } as never;
        store.saveBinding(binding); return binding;
      } } as never;
    const workers = new ClaudeWorkers(host, sdk.port, () => false, () => {});
    const spec = { id: 'w6', cwd: join(dir, 'w6'), repository: '/r', revision: 'x', provider: 'claude' as const };
    const thread = await workers.open(spec);
    await workers.bindSession(thread, workers.epoch);
    await workers.start(thread, { clientId: 'w6', spec, outputSchema: { type: 'object' }, text: 'Fix the bug' });
    const q = sdk.queries[0]!;
    const card = () => {
      const row = store.db.query<{ payload: string }, []>("SELECT payload FROM outbox WHERE key LIKE 'turn:%' ORDER BY rowid DESC LIMIT 1").get();
      const d = row && JSON.parse(row.payload) as { content: string; card?: { footer?: string } };
      return d ? [d.content, d.card?.footer?.split(' · ').at(-1)] : undefined;
    };
    const says = (id: string, content: unknown[]) => q.emit({ type: 'assistant', parent_tool_use_id: null, message: { id, content } });
    const result = (id: string, is_error = false) => q.emit({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: is_error ? 'Exit code 2' : 'ok', is_error }] } });
    const steps: unknown[] = [];
    // Each step changes the card; wait for that change instead of a fixed time.
    const step = async (act: () => void) => {
      const before = JSON.stringify(card());
      act();
      for (let i = 0; i < 400 && JSON.stringify(card()) === before; i++) await Bun.sleep(5);
      steps.push(card());
    };
    // The same steps, and the same words, as the session cards in the harness parity test.
    await step(() => q.init(implementerInit));
    await step(() => says('m1', [{ type: 'text', text: 'Looking at the tests first.' }]));
    await step(() => says('m2', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'bun test' } }]));
    await step(() => result('t1'));
    await step(() => says('m3', [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'make' } }]));
    await step(() => result('t2', true));
    expect(steps).toEqual([
      ['Working…', 'Working'],
      ['Looking at the tests first.', 'Working'],
      ['Looking at the tests first.\n\n-# Running `bun test`', 'Working'],
      ['Looking at the tests first.\n\n-# Finished `bun test`', 'Working'],
      ['Looking at the tests first.\n\n-# Running `make`', 'Working'],
      ['Looking at the tests first.\n\n-# Command failed: `make`', 'Working'],
    ]);
    workers.close();
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}, 30000);

test('Cancel turn on a Claude worker’s request declines it and ends the turn, as on a Codex worker’s request', () => {
  let cancelled = 0, verdict: unknown;
  const review = toolPermissionReview('Bash', { command: 'curl https://example.com' }, { signal: new AbortController().signal, toolUseID: 't1' } as never,
    { turnId: 'turn-1', cancelled: () => { cancelled++; } });
  expect(review.params).toMatchObject({ turnId: 'turn-1', cancellable: true });
  if (review.method !== 'harness/permission') throw Error('unexpected request kind');
  void review.actions.cancel(v => { verdict = v; }, undefined);
  // The worker marks its turn as interrupting, so the result that follows ends the turn as interrupted.
  expect(cancelled).toBe(1);
  expect(verdict).toEqual({ behavior: 'deny', message: 'The user cancelled this turn from Discord.', interrupt: true, toolUseID: 't1' });
});
