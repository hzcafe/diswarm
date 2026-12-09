import { withDeadline } from './deadline.js';
import { addColumns } from './sqlite-columns.js';
import { progressText } from './render.js';
import { claudeSdkModule, Inbox, liveUsage, recordResponse, responseTokens, restartSettledMs, resultFailure, saidText, seededUuid, toolActivity, toolCalls, toolResultText, totalResponseTokens, validCost } from './claude-query.js';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import type { CanUseTool, ModelInfo, Options, PermissionResult, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { denyPermission, expireLinkedApproval, PermissionRelay, toolPermissionReview } from './permission-relay.js';
import type { Bridge } from './bridge.js';
import type { ClaudeSdkConfig } from './claude-sdk.js';
import type { WorkerModel } from './models.js';
import { sessionKey, type ApprovalResponse, type SessionHarness } from './session-harness.js';
import type { Approval, SteerStatus } from './store.js';
import { WorkerSettingsMismatch, workerMarker, type WorkerSpec } from './swarm-provider.js';
import type { Binding, Item, Thread, Turn } from './types.js';
import type { WorkerMeter } from './run-budgets.js';
import type { WorkerEvents, WorkerLauncher, WorkerModelOption, WorkerTurnRequest } from './worker-launcher.js';

/** The provider refused a worker request. The swarm fails the job instead of retrying. */
export class WorkerRejected extends Error {}

export const claudeWorkerHarness = { id: 'claude-swarm', name: 'Claude Code swarm worker' } as const;
/** Tools a read-only Review worker may use. Everything else is unavailable or denied. */
export const reviewerTools = ['Read', 'Grep', 'Glob'] as const;
/** Tools a writable worker may use. Edits stay in the checkout and other commands need a Discord approval. */
export const implementerTools = [...reviewerTools, 'Edit', 'Write', 'Bash'] as const;
// The SDK implements `outputFormat` with a tool of this name.
const outputTool = 'StructuredOutput';
const deniedTools = ['Bash', 'BashOutput', 'KillShell', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch',
  'Task', 'Agent', 'Skill', 'SlashCommand', 'TodoWrite', 'ExitPlanMode', 'EnterWorktree', 'Monitor', 'CronCreate', 'RemoteTrigger'];

/**
 * Permission settings for a writable worker, passed as flag settings that no user, project or
 * local file can loosen. File tools cannot read or write outside the checkout, including through
 * symlinks, and Git metadata cannot be edited. A shell command that names an outside path asks.
 */
export function implementerSettings(cwd: string) {
  return { permissions: { blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true,
    disableBypassPermissionsMode: 'disable' as const, disableAutoMode: 'disable' as const,
    deny: [`Edit(/${cwd}/.git)`, `Edit(/${cwd}/.git/**)`] } };
}

export interface ClaudeWorkerSdk {
  query(prompt: AsyncIterable<SDKUserMessage>, options: Options): Promise<Query>;
  /** True when Claude already saved a transcript for this session in this directory. */
  saved(sessionId: string, cwd: string): Promise<boolean>;
  /** The models this Claude Code installation offers. */
  models(): Promise<ModelInfo[]>;
}

export function claudeWorkerSdk(config: Pick<ClaudeSdkConfig, 'executable'>): ClaudeWorkerSdk {
  const { load, query } = claudeSdkModule(config.executable);
  return {
    query,
    async saved(sessionId, cwd) { return Boolean(await (await load()).getSessionInfo(sessionId, { dir: cwd })); },
    // An idle query starts Claude Code without sending a prompt, which is enough to ask for its model list.
    async models() {
      const inbox = new Inbox();
      const idle = await query(inbox, { cwd: tmpdir(), tools: [], settingSources: [], strictMcpConfig: true, mcpServers: {}, persistSession: false, permissionMode: 'dontAsk' });
      try {
        return await withDeadline(idle.supportedModels(), 20_000, 'Claude did not list its models in time.');
      } finally { inbox.close(); try { idle.close(); } catch { /* Already closed. */ } }
    },
  };
}

/** A deterministic session UUID for one swarm worker. */
export function workerSession(workerId: string): string {
  return seededUuid('diswarm-worker:' + workerId);
}
const turnId = (clientId: string) => workerSession('turn:' + clientId);

interface WorkerRow { thread: string; worker: string; cwd: string; session: string; model: string | null; effort: string | null }
interface TurnRow { turn: string; thread: string; client: string; status: Turn['status']; items: string; error: string | null;
  tokens: number; usdMicros: number; request: string | null; resumes: number; resumedAt: number | null }
/**
 * How many times in a row a turn that a bridge restart cut off is picked up again before it is reported as interrupted.
 * A turn that worked for a while after a pickup starts the count again, so a long task outlives any number of restarts.
 */
const maxResumes = 2;
/** SQL for a turn that the next start still picks up. Its parameters are `maxResumes` and the time before which a pickup counts as settled. */
const resumable = '(resumes < ? OR COALESCE(resumedAt, 9e18) <= ?)';
const resumePrompt = 'Diswarm restarted while you were working on this task. Continue from where you left off, check what is already done, and finish with the required result.';
type WorkerOutcome =
  | { status: 'completed'; text: string; error?: never }
  | { status: 'failed'; error: string; text?: never }
  | { status: 'interrupted'; error?: string; text?: never };
type Running = WorkerState & { query: Query };
interface WorkerState {
  thread: string; turn: string; inbox: Inbox; interrupting: boolean; model?: string; readOnly: boolean;
  approvals: PermissionRelay;
  /** Message uuids of steers Claude has not answered yet. */
  steers: Set<string>;
  /** Model IDs that confirm the run's selection, when it made one. */
  expectedModels?: string[];
  /** Tokens of the turns this run has finished, and of each response in the turn now running. */
  settledTokens: number;
  responses: Map<string, number>;
  cwd: string;
  /** What the turn had cost before a bridge restart, when this process picked it up again. */
  baseUsdMicros: number;
  /** Shell commands of this turn by tool call ID, recorded like Codex `commandExecution` items. */
  commands: Map<string, Item>;
  /** What the worker last said, and the step its card names, shown as on a session's card. */
  said?: string;
  step?: { id: string; name: string; input: Record<string, unknown> };
}
const efforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
/**
 * Swarm workers on Claude Code through the Agent SDK.
 *
 * Each worker is a persisted Claude session with a deterministic ID. A turn runs one `query()`
 * that loads no user, project or local settings and has no MCP servers. Claude must confirm the
 * expected tool set and permission mode in its `system/init` message, or the turn fails.
 *
 * - Read-only Review workers see only Read, Grep and Glob and every permission prompt is denied,
 *   like Codex's `approvalPolicy: never`.
 * - Writable workers also get Edit, Write and Bash in `acceptEdits` mode with `implementerSettings`.
 *   Edits inside the checkout and commands Claude treats as safe there run directly. Everything
 *   else becomes an approval in the worker's Discord session, like Codex's `on-request`. An
 *   approval expires when the swarm stops the task.
 *
 * Turn records are saved before input is sent. The SDK process ends with the bridge, so a turn
 * still marked running after a restart is reported as interrupted.
 */
export class ClaudeWorkers extends EventEmitter<WorkerEvents> implements WorkerLauncher {
  readonly name = 'Claude';
  readonly kind = 'claude' as const;
  readonly meter: WorkerMeter;
  private catalog?: { at: number; models: ModelInfo[] };
  readonly connected = true;
  readonly epoch = randomUUID();
  private running = new Map<string, Running>();
  private closed = false;
  readonly harness: SessionHarness;

  /** `stopped` reports that the swarm no longer runs this worker turn, so its approvals end. */
  constructor(private host: Pick<Bridge, 'store' | 'bindSession' | 'eligible' | 'flush'>, private sdk: ClaudeWorkerSdk,
    private stopped: (threadId: string, turnId: string) => boolean = () => false, private log: (text: string) => void = console.error) {
    super();
    this.db.exec(`CREATE TABLE IF NOT EXISTS claude_workers(thread TEXT PRIMARY KEY, worker TEXT NOT NULL UNIQUE, cwd TEXT NOT NULL, session TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS claude_worker_turns(turn TEXT PRIMARY KEY, thread TEXT NOT NULL, client TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL, items TEXT NOT NULL, error TEXT, at INTEGER NOT NULL);`);
    addColumns(this.db, 'claude_workers', { model: 'TEXT', effort: 'TEXT' });
    addColumns(this.db, 'claude_worker_turns', {
      tokens: 'INTEGER NOT NULL DEFAULT 0', usdMicros: 'INTEGER NOT NULL DEFAULT 0', request: 'TEXT', resumes: 'INTEGER NOT NULL DEFAULT 0', resumedAt: 'INTEGER',
    });
    this.meter = {
      connected: true, epoch: this.epoch,
      turns: async thread => {
        const rows = this.db.query<TurnRow, [string]>('SELECT * FROM claude_worker_turns WHERE thread=? ORDER BY at, rowid LIMIT 3').all(thread);
        return { data: rows.slice(0, 2).map(r => ({ id: r.turn, status: r.status, items: JSON.parse(r.items) as Item[] })), nextCursor: rows.length > 2 ? 'more' : null };
      },
      // Claude Code prices its own usage at list price, so the dollar figure is an estimate.
      usage: async thread => {
        const run = [...this.running.values()].find(r => r.thread === thread);
        const spent = run && await this.costSoFar(run);
        if (run && spent !== undefined) this.db.query('UPDATE claude_worker_turns SET usdMicros=MAX(usdMicros,?) WHERE turn=?').run(spent, run.turn);
        const used = this.db.query<{ tokens: number; usdMicros: number; turns: number }, [string]>(
          'SELECT TOTAL(tokens) tokens, TOTAL(usdMicros) usdMicros, COUNT(*) turns FROM claude_worker_turns WHERE thread=?').get(thread)!;
        return { threadId: thread, estimatedUsageUsdMicros: used.usdMicros, groups: used.turns ? [{ totalTokens: used.tokens }] : [] };
      },
    };
    // The Claude process of a running turn ended with the earlier bridge process. Its session and checkout remain,
    // so the turn is picked up again below. A turn that cannot be, or was already picked up twice, is interrupted.
    this.db.query("UPDATE claude_worker_turns SET status='interrupted', error='The bridge restarted during the turn.' WHERE status='inProgress' AND (request IS NULL OR NOT " + resumable + ')')
      .run(maxResumes, Date.now() - restartSettledMs);
    for (const a of this.host.store.pendingApprovals())
      if (a.threadId.startsWith(claudeWorkerHarness.id + '/')) expireLinkedApproval(this.host.store, a.token);
    const workers = this;
    this.harness = {
      ...claudeWorkerHarness,
      status: () => this.running.size + ' running Claude swarm workers',
      list: () => [],
      async link() { throw Error('The swarm creates Claude worker sessions.'); },
      // A message in the worker's session thread reaches the turn it is running.
      async drain(binding: Binding) { workers.deliver(binding); },
      approvals: {
        current: (binding, approval) => this.approvalRun(binding, approval) !== undefined,
        decide: (binding, approval, response) => this.decide(binding, approval, response),
      },
    };
  }
  private get db() { return this.host.store.db; }

  /** Continue the turns a bridge restart cut off. The swarm calls this once it listens for worker events. */
  async recover(): Promise<void> {
    for (const turn of this.db.query<TurnRow, []>("SELECT * FROM claude_worker_turns WHERE status='inProgress' AND request IS NOT NULL").all()) {
      if (this.closed || this.running.has(turn.turn)) continue;
      const row = this.db.query<WorkerRow, [string]>('SELECT * FROM claude_workers WHERE thread=?').get(turn.thread);
      const user = (JSON.parse(turn.items) as Item[])[0]!;
      try {
        if (!row) throw Error('The worker session is no longer registered.');
        const now = Date.now();
        this.db.query('UPDATE claude_worker_turns SET resumes = CASE WHEN resumedAt <= ? THEN 1 ELSE resumes+1 END, resumedAt=? WHERE turn=?').run(now - restartSettledMs, now, turn.turn);
        const request = JSON.parse(turn.request!) as WorkerTurnRequest;
        // A turn whose first message never reached Claude starts with its task. Otherwise Claude continues its own session.
        const saved = await this.sdk.saved(row.session, row.cwd);
        if (this.closed || this.db.query<{ status: string }, [string]>('SELECT status FROM claude_worker_turns WHERE turn=?').get(turn.turn)?.status !== 'inProgress') continue;
        await this.launch(row, turn.turn, request, user, saved ? resumePrompt : request.text, { tokens: turn.tokens, usdMicros: turn.usdMicros });
      } catch (error) {
        this.log('Claude worker resume ' + turn.turn + ': ' + error);
        this.finishTurn(turn.thread, turn.turn, 'interrupted', [user], 'The bridge restarted during the turn and Claude could not continue it.');
      }
    }
  }

  private row(spec: WorkerSpec): WorkerRow | undefined {
    return this.db.query<WorkerRow, [string]>('SELECT * FROM claude_workers WHERE worker=?').get(spec.id) ?? undefined;
  }
  private thread(spec: WorkerSpec | undefined, row: WorkerRow): Thread {
    const live = [...this.running.values()].some(r => r.thread === row.thread);
    // A thread that does not belong to this spec fails the swarm's ownership check.
    const owned = spec && spec.id === row.worker && spec.cwd === row.cwd;
    return { id: row.thread, sessionId: row.session, cwd: row.cwd, threadSource: owned ? workerMarker(spec) : null, ephemeral: false,
      parentThreadId: null, name: spec && !spec.readOnly ? 'Claude worker' : 'Claude Review worker', status: { type: live ? 'active' : 'idle' },
      // The requested settings. Claude confirms the model when the turn starts, and the turn fails if it differs.
      ...(row.model ? { model: row.model, reasoningEffort: row.effort } : {}) } as Thread;
  }
  private check(spec: WorkerSpec, selection?: WorkerModel): void {
    if (spec.provider !== 'claude') throw new WorkerSettingsMismatch('This worker is not configured for Claude.');
    if (selection && selection.provider !== 'claude') throw new WorkerSettingsMismatch('The run model is not a Claude model.');
    if (selection?.effort && !(efforts as readonly string[]).includes(selection.effort)) throw new WorkerSettingsMismatch('Claude does not offer this effort level.');
  }
  private async listed(): Promise<ModelInfo[]> {
    if (!this.catalog || Date.now() - this.catalog.at > 600_000) this.catalog = { at: Date.now(), models: await this.sdk.models() };
    return this.catalog.models;
  }
  async models(): Promise<WorkerModelOption[]> {
    return (await this.listed()).map(m => ({ model: m.value, name: m.displayName || m.value, efforts: [...(m.supportedEffortLevels ?? [])] }));
  }

  async open(spec: WorkerSpec, threadId?: string, selection?: WorkerModel): Promise<Thread> {
    this.check(spec, selection);
    const session = workerSession(spec.id);
    const thread = sessionKey(claudeWorkerHarness.id, session);
    if (threadId && threadId !== thread) throw new WorkerSettingsMismatch('The Claude worker session differs from the registered worker.');
    this.db.query('INSERT OR IGNORE INTO claude_workers(thread,worker,cwd,session) VALUES (?,?,?,?)').run(thread, spec.id, spec.cwd, session);
    const row = this.row(spec)!;
    if (row.thread !== thread || row.cwd !== spec.cwd) throw new WorkerSettingsMismatch('The Claude worker session differs from the registered worker.');
    if (selection) {
      if (!(await this.listed()).some(m => m.value === selection.model)) throw new WorkerSettingsMismatch('Claude does not offer the run model.');
      this.db.query('UPDATE claude_workers SET model=?, effort=? WHERE thread=?').run(selection.model, selection.effort ?? null, thread);
    }
    return this.thread(spec, this.row(spec)!);
  }
  async find(spec: WorkerSpec): Promise<Thread | undefined> {
    const row = this.row(spec);
    return row && this.thread(spec, row);
  }
  async read(spec: WorkerSpec, threadId: string): Promise<Thread> {
    const row = this.db.query<WorkerRow, [string]>('SELECT * FROM claude_workers WHERE thread=?').get(threadId);
    if (!row) throw new WorkerRejected('Unknown Claude worker session.');
    return this.thread(spec, row);
  }
  async turns(threadId: string): Promise<{ data: Turn[]; nextCursor: null }> {
    const rows = this.db.query<TurnRow, [string]>('SELECT * FROM claude_worker_turns WHERE thread=? ORDER BY at DESC, rowid DESC').all(threadId);
    return { data: rows.map(r => ({ id: r.turn, status: r.status, items: JSON.parse(r.items) as Item[], itemsView: 'full', ...(r.error ? { error: { message: r.error } } : {}) })), nextCursor: null };
  }

  async start(thread: Thread, r: WorkerTurnRequest): Promise<Turn> {
    if (this.closed) throw new WorkerRejected('Diswarm is shutting down.');
    this.check(r.spec, r.selection);
    const row = this.db.query<WorkerRow, [string]>('SELECT * FROM claude_workers WHERE thread=?').get(thread.id);
    if (!row || row.worker !== r.spec.id || row.cwd !== r.spec.cwd) throw new WorkerRejected('The Claude worker session differs from the registered worker.');
    if ([...this.running.values()].some(x => x.thread === thread.id)) throw new WorkerRejected('The Claude worker is already running a turn.');
    const id = turnId(r.clientId);
    const user: Item = { id: id + '-input', type: 'userMessage', clientId: r.clientId };
    // Record the turn before sending input, so a crash leaves an interrupted turn, not an empty session.
    const added = this.db.query("INSERT OR IGNORE INTO claude_worker_turns(turn,thread,client,status,items,error,at,request) VALUES (?,?,?,'inProgress',?,NULL,?,?)")
      .run(id, thread.id, r.clientId, JSON.stringify([user]), Date.now(), JSON.stringify(r));
    if (!added.changes) throw new WorkerRejected('This worker input was already sent.');
    try { await this.launch(row, id, r, user, r.text, { tokens: 0, usdMicros: 0 }); }
    catch (error) {
      this.finishTurn(thread.id, id, 'failed', [user], 'Claude could not start: ' + (error instanceof Error ? error.message : String(error)));
      throw new WorkerRejected('Claude could not start the worker turn.');
    }
    return { id, status: 'inProgress', items: [user] };
  }
  /** Start Claude on a turn, or on the rest of one, with the worker's tools, permissions and output contract. */
  private async launch(row: WorkerRow, id: string, r: WorkerTurnRequest, user: Item, prompt: string, used: { tokens: number; usdMicros: number }): Promise<void> {
    const inbox = new Inbox();
    const readOnly = Boolean(r.spec.readOnly);
    const state: WorkerState = { thread: row.thread, turn: id, inbox, interrupting: false, readOnly, approvals: new PermissionRelay(this.host.store, this.epoch),
      steers: new Set(), settledTokens: used.tokens, responses: new Map(), cwd: row.cwd, baseUsdMicros: used.usdMicros, commands: new Map() };
    const access: Options = readOnly
      ? { tools: [...reviewerTools], disallowedTools: deniedTools, permissionMode: 'dontAsk',
          canUseTool: async (): Promise<PermissionResult> => ({ behavior: 'deny', message: 'Review workers are read-only and cannot request permissions.' }) }
      : { tools: [...implementerTools], disallowedTools: deniedTools.filter(t => !(implementerTools as readonly string[]).includes(t)),
          permissionMode: 'acceptEdits', settings: implementerSettings(row.cwd) as Options['settings'],
          // Every shell command starts in the checkout root, so a recorded command names where it ran.
          env: { ...process.env, CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '1' },
          canUseTool: (tool, input, options) => this.permission(state, tool, input, options) };
    if (r.selection) {
      const listed = (await this.listed()).find(m => m.value === r.selection!.model);
      if (!listed) throw Error('Claude does not offer the run model.');
      state.expectedModels = listed.resolvedModel ? [listed.value, listed.resolvedModel] : [listed.value];
    }
    const resume = await this.sdk.saved(row.session, row.cwd);
    const query = await this.sdk.query(inbox, {
      cwd: row.cwd, ...(resume ? { resume: row.session } : { sessionId: row.session }), ...access, allowedTools: [],
      ...(r.selection ? { model: r.selection.model, ...(r.selection.effort ? { effort: r.selection.effort as (typeof efforts)[number] } : {}) } : {}),
      // Claude enforces what is left of the run's USD budget itself, as a cap on this query's spend.
      ...(r.usdLeftMicros !== undefined ? { maxBudgetUsd: Math.max(r.usdLeftMicros - used.usdMicros, 1) / 1e6 } : {}),
      settingSources: [], strictMcpConfig: true, mcpServers: {}, persistSession: true,
      outputFormat: { type: 'json_schema', schema: r.outputSchema },
    });
    const run = Object.assign(state, { query });
    this.running.set(id, run);
    inbox.send([{ type: 'text', text: prompt }]);
    queueMicrotask(() => this.emitPacket('turn/started', { threadId: row.thread, turn: { id, status: 'inProgress' } }));
    void this.pump(run, user);
  }

  private emitPacket(method: string, params: Record<string, unknown>): void {
    this.emit('notification', { method, params });
  }
  private binding(threadId: string): Binding | undefined {
    const b = this.host.store.binding(threadId);
    return b?.harness?.id === claudeWorkerHarness.id ? b : undefined;
  }
  /** Mirror the worker's progress in its Discord session thread. */
  private show(run: WorkerState, status: 'working' | 'waiting' | 'paused' | 'complete' | 'interrupted' | 'failed', text: string, error?: string): void {
    const binding = this.binding(run.thread);
    if (!binding) return;
    try {
      this.host.store.publishResponse(binding, { turnId: run.turn }, { status, text, ...(run.model ? { model: { name: run.model, effort: null } } : {}), ...(error ? { error } : {}) }, true);
      void this.host.flush();
    } catch (e) { this.log('Claude worker card: ' + e); }
  }

  private async pump(run: Running, user: Item): Promise<void> {
    let result: WorkerOutcome | undefined;
    let failure = 'Claude ended without a result.';
    try {
      for await (const message of run.query) {
        result = this.handle(run, message);
        if (result) break;
      }
    } catch (error) {
      failure = 'Claude stopped: ' + (error instanceof Error ? error.message : String(error));
    }
    const outcome: WorkerOutcome = result ?? { status: run.interrupting ? 'interrupted' : 'failed', error: failure };
    run.inbox.close();
    try { run.query.close(); } catch { /* Already closed. */ }
    this.running.delete(run.turn);
    this.endApprovals(run, 'The worker turn ended.');
    // After shutdown, the next start reports this turn as interrupted.
    if (this.closed) return;
    const items: Item[] = [user, ...run.commands.values(), ...(outcome.text !== undefined ? [{ id: run.turn + '-result', type: 'agentMessage', phase: 'final_answer', text: outcome.text }] : [])];
    this.finishTurn(run.thread, run.turn, outcome.status, items, outcome.error);
    let summary = '';
    try { summary = outcome.text ? String(JSON.parse(outcome.text).summary ?? '') : ''; } catch { /* Not JSON. */ }
    this.show(run, outcome.status === 'completed' ? 'complete' : outcome.status, summary || outcome.text || '', outcome.error);
  }

  /** Returns the turn outcome once Claude reports a result. */
  private handle(run: Running, message: SDKMessage): WorkerOutcome | undefined {
    if (message.type === 'system' && message.subtype === 'init') {
      run.model = message.model;
      // Confirm the tool set Claude actually loaded, like Codex's permission profile echo.
      const allowed: readonly string[] = run.readOnly ? reviewerTools : implementerTools;
      const mode = run.readOnly ? 'dontAsk' : 'acceptEdits';
      const extra = message.tools.filter(t => !allowed.includes(t) && t !== outputTool);
      if (extra.length || message.mcp_servers.length || message.permissionMode !== mode) {
        void run.query.interrupt().catch(() => {});
        return { status: 'failed', error: `Claude did not confirm the ${run.readOnly ? 'read-only Review' : 'worker'} tools and permissions: ` +
          [...extra, ...message.mcp_servers.map(s => 'mcp:' + s.name), ...(message.permissionMode !== mode ? ['mode ' + message.permissionMode] : [])].join(', ') };
      }
      if (run.expectedModels && !run.expectedModels.includes(message.model)) {
        void run.query.interrupt().catch(() => {});
        return { status: 'failed', error: 'Claude did not confirm the run’s model selection: it started ' + message.model + '.' };
      }
      this.show(run, 'working', 'Working…');
      return;
    }
    if (message.type === 'assistant' && recordResponse(run.responses, message.message)) this.meterTurn(run);
    if (message.type === 'assistant' && message.parent_tool_use_id === null) {
      const calls = toolCalls(message);
      for (const block of calls) {
        if (block.name === 'Bash' && block.id && typeof block.input.command === 'string' && !block.input.run_in_background)
          run.commands.set(block.id, { id: block.id, type: 'commandExecution', command: block.input.command, cwd: run.cwd, status: 'inProgress', exitCode: null, startedAtMs: Date.now() });
      }
      const tool = calls.findLast(b => b.name !== outputTool);
      // What the worker says between steps stays on its card above the step it is on, as on a session's card.
      run.said = saidText(message) || run.said;
      run.step = tool?.id ? { id: tool.id, name: tool.name ?? 'tool', input: tool.input } : undefined;
      if (tool || run.said) this.show(run, 'working', progressText(run.said, tool && toolActivity(tool.name ?? 'tool', tool.input)));
      return;
    }
    if (message.type === 'user' && message.parent_tool_use_id === null && Array.isArray(message.message?.content)) {
      for (const block of message.message.content) {
        if (block.type !== 'tool_result') continue;
        if (run.step?.id === block.tool_use_id && !run.approvals.size && !run.interrupting) {
          // A step a steer cut short is the steer taking over, not a failure.
          this.show(run, 'working', progressText(run.said, run.steers.size ? 'Steering…' : toolActivity(run.step.name, run.step.input, block.is_error ? 'failed' : 'finished')));
          run.step = undefined;
        }
        const command = run.commands.get(block.tool_use_id);
        if (command?.status !== 'inProgress') continue;
        const text = toolResultText(block, '');
        const interrupted = (message as { tool_use_result?: { interrupted?: unknown } }).tool_use_result?.interrupted === true;
        // Claude Code reports a failed command as "Exit code N" and a successful one without an error.
        const exit = block.is_error ? /^Exit code (\d+)\b/.exec(text)?.[1] : interrupted ? undefined : '0';
        Object.assign(command, { status: exit === '0' ? 'completed' : 'failed', exitCode: exit === undefined ? null : Number(exit), completedAtMs: Date.now() });
      }
      return;
    }
    if (message.type === 'result') {
      // The result's totals replace the running count for the turn that just ended. The cost is the query's total so far.
      run.settledTokens += responseTokens(message.usage) || totalResponseTokens(run.responses);
      run.responses.clear();
      this.meterTurn(run, validCost(message.total_cost_usd) ? run.baseUsdMicros + Math.round(message.total_cost_usd * 1e6) : undefined);
      if (run.interrupting) return { status: 'interrupted' };
      if (run.steers.size) {
        // A steer ends the turn it interrupts. The worker's answer is the result that names the last steer.
        const answered = message.user_message_uuids ?? (message.user_message_uuid ? [message.user_message_uuid] : []);
        const last = [...run.steers].at(-1)!;
        for (const uuid of answered) run.steers.delete(uuid);
        if (!answered.includes(last)) { this.show(run, 'working', 'Steering…'); return; }
      }
      if (message.subtype === 'error_max_budget_usd') return { status: 'failed', error: 'The run’s USD budget ran out during this turn.' };
      if (message.subtype !== 'success' || message.is_error)
        return { status: 'failed', error: resultFailure(message) };
      const output = message.structured_output;
      if (!output || typeof output !== 'object') return { status: 'failed', error: 'Claude returned no structured result.' };
      return { status: 'completed', text: JSON.stringify(output) };
    }
  }

  /**
   * What the running turn has cost so far, in micro-dollars. The SDK marks this request experimental,
   * so a query without it, or one that fails, leaves the cost to arrive with the turn's result.
   * The spending cap given to Claude holds the budget either way.
   */
  private async costSoFar(run: Running): Promise<number | undefined> {
    try {
      const report = await liveUsage(run.query);
      const cost = report?.session?.total_cost_usd;
      return validCost(cost) ? run.baseUsdMicros + Math.round(cost * 1e6) : undefined;
    } catch (error) {
      // A turn that ends while the request is in flight closes the query. Its result carries the cost.
      if (this.running.has(run.turn)) this.log('Claude worker cost: ' + error);
      return;
    }
  }
  /** Save the turn's usage so far and tell the swarm, which checks run budgets on every update. */
  private meterTurn(run: Running, usdMicros?: number): void {
    const tokens = run.settledTokens + totalResponseTokens(run.responses);
    this.db.query('UPDATE claude_worker_turns SET tokens=MAX(tokens,?), usdMicros=MAX(usdMicros,COALESCE(?,0)) WHERE turn=?').run(tokens, usdMicros ?? null, run.turn);
    this.emitPacket('thread/tokenUsage/updated', { threadId: run.thread, turnId: run.turn, tokenUsage: { total: { totalTokens: tokens } } });
  }
  private finishTurn(thread: string, turn: string, status: WorkerOutcome['status'], items: Item[], error?: string): void {
    this.db.query("UPDATE claude_worker_turns SET status=?, items=?, error=? WHERE turn=? AND status='inProgress'").run(status, JSON.stringify(items), error ?? null, turn);
    this.emitPacket('turn/completed', { threadId: thread, turn: { id: turn, status } });
    this.emitPacket('thread/status/changed', { threadId: thread, status: { type: 'idle' } });
  }

  async interrupt(_threadId: string, turn: string): Promise<void> {
    const run = this.running.get(turn);
    if (!run) {
      // A turn waiting to be picked up after a restart has no process to interrupt. Ending its record stops the pickup.
      const waiting = this.db.query<TurnRow, [string]>("SELECT * FROM claude_worker_turns WHERE turn=? AND status='inProgress'").get(turn);
      if (waiting) this.finishTurn(waiting.thread, turn, 'interrupted', [(JSON.parse(waiting.items) as Item[])[0]!], 'The swarm stopped this task.');
      return;
    }
    run.interrupting = true;
    this.endApprovals(run, 'The swarm stopped this task.');
    await run.query.interrupt();
  }

  private permission(run: WorkerState, tool: string, input: Record<string, unknown>, options: Parameters<CanUseTool>[2]): Promise<PermissionResult> {
    const binding = this.binding(run.thread);
    if (this.closed || run.interrupting || !binding || options.signal.aborted || this.stopped(run.thread, run.turn))
      return Promise.resolve(denyPermission('This worker cannot request permissions now.'));
    try {
      // Cancel turn declines and ends the worker's turn, as it does on a Codex worker's request.
      const review = toolPermissionReview(tool, input, options, { turnId: run.turn, cancelled: () => { run.interrupting = true; } });
      const verdict = run.approvals.ask(binding, review, options.signal, denyPermission, () => this.resume(run));
      this.show(run, 'waiting', 'Waiting for approval…');
      void this.host.flush();
      return verdict;
    } catch (error) {
      this.log('Claude worker approval: ' + error);
      return Promise.resolve(denyPermission('Diswarm could not relay this permission request.'));
    }
  }
  private resume(run: WorkerState): void {
    if (!run.approvals.size && this.running.has(run.turn) && !run.interrupting) this.show(run, 'working', 'Working…');
  }
  private approvalRun(binding: Binding, approval: Approval): Running | undefined {
    if (approval.epoch !== this.epoch || approval.threadId !== binding.threadId || this.closed) return;
    const run = [...this.running.values()].find(r => r.thread === binding.threadId && r.approvals.has(approval.token));
    return run && !this.stopped(run.thread, run.turn) ? run : undefined;
  }
  private async decide(binding: Binding, approval: Approval, response: ApprovalResponse): Promise<void> {
    const run = [...this.running.values()].find(r => r.thread === binding.threadId && r.approvals.has(approval.token));
    if (run && this.stopped(run.thread, run.turn)) {
      this.endApprovals(run, 'The swarm stopped this task.');
      throw Error('This worker no longer holds an active task.');
    }
    if (!run || this.closed || approval.threadId !== binding.threadId) throw Error('This permission cannot be answered from this thread.');
    await run.approvals.answer(approval, response);
    this.resume(run);
    void this.host.flush();
  }
  /** Deny and expire open approvals of a worker turn the swarm stopped. */
  expireStopped(threadId: string): void {
    for (const run of this.running.values())
      if (run.thread === threadId && this.stopped(run.thread, run.turn)) this.endApprovals(run, 'The swarm stopped this task.');
  }
  private endApprovals(run: Running, reason: string): void {
    run.approvals.end(reason);
    void this.host.flush();
  }
  async bindSession(thread: Thread, epoch: string): Promise<Binding> {
    if (epoch !== this.epoch || this.closed) throw new Error('Worker connection changed before session binding');
    const row = this.db.query<WorkerRow, [string]>('SELECT * FROM claude_workers WHERE thread=?').get(thread.id);
    if (!row || !this.host.eligible(thread)) throw new Error('Worker cannot open a session thread in this bridge');
    return this.host.bindSession(claudeWorkerHarness.id, { id: row.session, cwd: row.cwd, name: thread.name ?? 'Claude worker' });
  }
  rejected(error: unknown): boolean { return error instanceof WorkerRejected; }
  owns(threadId: string): boolean { return threadId.startsWith(claudeWorkerHarness.id + '/'); }
  /**
   * Claude ends the running turn at its next tool boundary and answers the steer as a new turn,
   * which carries the worker's structured result.
   */
  async steer(binding: Binding, turnId: string, text: string, actor: string, name: string, id: string): Promise<SteerStatus> {
    const run = this.running.get(turnId);
    if (!run || run.thread !== binding.threadId || run.interrupting || this.closed) throw new WorkerRejected('This worker turn is no longer active.');
    const uuid = seededUuid('diswarm-worker-steer:' + id);
    if (!run.steers.has(uuid)) {
      run.steers.add(uuid);
      // Claude reads the steer only after an open permission request is answered, so the steer declines it.
      this.endApprovals(run, 'The run steered this turn instead of answering.');
      run.inbox.send(`[Discord: ${name}; user ID: ${actor}]\n${text}`, { uuid, priority: 'now' });
    }
    this.host.store.confirmSteer(id, binding, turnId);
    return 'Accepted';
  }

  /**
   * A Discord message in a worker's session thread steers the turn the worker is running. The
   * swarm starts every worker turn itself, so a message that arrives between turns has nothing to join.
   */
  private deliver(binding: Binding): void {
    if (binding.harness?.id !== claudeWorkerHarness.id) return;
    const run = [...this.running.values()].find(r => r.thread === binding.threadId && !r.interrupting);
    for (const input of this.host.store.readyInputs(binding.threadId).filter(i => i.state === 'new')) {
      this.host.store.inputState(input.id, 'queued', this.epoch);
      let text = 'This worker is not running a turn, so the message was not delivered. Follow the work in its task post.';
      if (run && !this.closed) {
        const uuid = seededUuid('diswarm-worker-input:' + input.id);
        run.steers.add(uuid);
        // Claude reads the message only after an open permission request is answered, so the message declines it.
        this.endApprovals(run, 'A message in the worker session replaced this request.');
        run.inbox.send(input.text, { uuid, priority: 'now' });
        text = 'Sent to the running worker. It reads the message at its next tool boundary.'
          + (JSON.parse(input.images).length ? ' Attached images were not forwarded.' : '');
      }
      this.host.store.publishResponse(binding, { messageId: input.id }, { status: 'complete', text });
    }
    void this.host.flush();
  }

  close(): void {
    for (const run of this.running.values()) this.endApprovals(run, 'Diswarm is shutting down.');
    this.closed = true;
    for (const run of this.running.values()) {
      // The next start picks the turn up again, so its card says so instead of showing a turn at work.
      const continues = this.db.query<{ turn: string }, [string, number, number]>("SELECT turn FROM claude_worker_turns WHERE turn=? AND status='inProgress' AND request IS NOT NULL AND " + resumable)
        .get(run.turn, maxResumes, Date.now() - restartSettledMs);
      if (continues && !run.interrupting) this.show(run, 'paused', 'Diswarm stopped during this turn. It continues when Diswarm is back.');
      run.interrupting = true;
      run.inbox.close();
      try { run.query.close(); } catch { /* Already closed. */ }
    }
  }
}
