import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import type { CanUseTool, Options, PermissionResult, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { approvalControls } from './approvals.js';
import { reviewOptions } from './approval-options.js';
import type { Bridge } from './bridge.js';
import type { ClaudeSdkConfig } from './claude-sdk.js';
import type { WorkerModel } from './models.js';
import { approvalDelivery, compact } from './render.js';
import { sessionKey, type ApprovalResponse, type SessionHarness } from './session-harness.js';
import type { Approval } from './store.js';
import { WorkerSettingsMismatch, workerMarker, type WorkerSpec } from './swarm-provider.js';
import type { Binding, Item, Packet, Thread, Turn } from './types.js';
import type { WorkerLauncher, WorkerTurnRequest } from './worker-launcher.js';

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
}

export function claudeWorkerSdk(config: Pick<ClaudeSdkConfig, 'executable'>): ClaudeWorkerSdk {
  let sdk: Promise<typeof import('@anthropic-ai/claude-agent-sdk')> | undefined;
  const load = () => sdk ??= import('@anthropic-ai/claude-agent-sdk');
  const executable = config.executable ?? (import.meta.path.startsWith('/$bunfs') ? Bun.which('claude') ?? undefined : undefined);
  return {
    async query(prompt, options) {
      return (await load()).query({ prompt, options: { ...options, ...(executable ? { pathToClaudeCodeExecutable: executable } : {}) } });
    },
    async saved(sessionId, cwd) { return Boolean(await (await load()).getSessionInfo(sessionId, { dir: cwd })); },
  };
}

/** A deterministic session UUID for one swarm worker. */
export function workerSession(workerId: string): string {
  const h = createHash('sha256').update('diswarm-worker:' + workerId).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
const turnId = (clientId: string) => workerSession('turn:' + clientId);

class Inbox implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private wake?: () => void;
  private closed = false;
  push(message: SDKUserMessage): void { if (!this.closed) { this.items.push(message); this.wake?.(); } }
  close(): void { this.closed = true; this.wake?.(); }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (this.items.length) yield this.items.shift()!;
      if (this.closed) return;
      await new Promise<void>(resolve => { this.wake = resolve; });
      this.wake = undefined;
    }
  }
}

interface WorkerRow { thread: string; worker: string; cwd: string; session: string }
interface TurnRow { turn: string; thread: string; client: string; status: Turn['status']; items: string; error: string | null }
interface Running {
  thread: string; turn: string; query: Query; inbox: Inbox; interrupting: boolean; model?: string; readOnly: boolean;
  approvals: Map<string, (result: PermissionResult) => void>;
}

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
export class ClaudeWorkers extends EventEmitter implements WorkerLauncher {
  readonly name = 'Claude';
  readonly kind = 'claude' as const;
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
    // Turns from an earlier bridge process cannot still be running.
    this.db.query("UPDATE claude_worker_turns SET status='interrupted', error='The bridge restarted during the turn.' WHERE status='inProgress'").run();
    for (const a of this.host.store.pendingApprovals())
      if (a.threadId.startsWith(claudeWorkerHarness.id + '/') && this.host.store.approvalState(a.token, 'expired')) this.publishApproval(a.token);
    const workers = this;
    this.harness = {
      ...claudeWorkerHarness,
      status: () => this.running.size + ' running Claude swarm workers',
      list: () => [],
      async link() { throw Error('The swarm creates Claude worker sessions.'); },
      // The swarm sends each worker its task. Discord messages get an answer instead of waiting forever.
      async drain(binding: Binding) { workers.decline(binding); },
      approvals: {
        current: (binding, approval) => this.approvalRun(binding, approval) !== undefined,
        decide: (binding, approval, response) => this.decide(binding, approval, response),
      },
    };
  }
  private get db() { return this.host.store.db; }

  private row(spec: WorkerSpec): WorkerRow | undefined {
    return this.db.query<WorkerRow, [string]>('SELECT * FROM claude_workers WHERE worker=?').get(spec.id) ?? undefined;
  }
  private thread(spec: WorkerSpec | undefined, row: WorkerRow): Thread {
    const live = [...this.running.values()].some(r => r.thread === row.thread);
    // A thread that does not belong to this spec fails the swarm's ownership check.
    const owned = spec && spec.id === row.worker && spec.cwd === row.cwd;
    return { id: row.thread, sessionId: row.session, cwd: row.cwd, threadSource: owned ? workerMarker(spec) : null, ephemeral: false,
      parentThreadId: null, name: spec && !spec.readOnly ? 'Claude worker' : 'Claude Review worker', status: { type: live ? 'active' : 'idle' } } as Thread;
  }
  private check(spec: WorkerSpec, selection?: WorkerModel): void {
    if (spec.provider !== 'claude') throw new WorkerSettingsMismatch('This worker is not configured for Claude.');
    if (selection) throw new WorkerSettingsMismatch('Run model selection requires Codex-managed workers.');
  }

  async open(spec: WorkerSpec, threadId?: string, selection?: WorkerModel): Promise<Thread> {
    this.check(spec, selection);
    const session = workerSession(spec.id);
    const thread = sessionKey(claudeWorkerHarness.id, session);
    if (threadId && threadId !== thread) throw new WorkerSettingsMismatch('The Claude worker session differs from the registered worker.');
    this.db.query('INSERT OR IGNORE INTO claude_workers VALUES (?,?,?,?)').run(thread, spec.id, spec.cwd, session);
    const row = this.row(spec)!;
    if (row.thread !== thread || row.cwd !== spec.cwd) throw new WorkerSettingsMismatch('The Claude worker session differs from the registered worker.');
    return this.thread(spec, row);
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
    const added = this.db.query("INSERT OR IGNORE INTO claude_worker_turns VALUES (?,?,?,'inProgress',?,NULL,?)").run(id, thread.id, r.clientId, JSON.stringify([user]), Date.now());
    if (!added.changes) throw new WorkerRejected('This worker input was already sent.');
    const inbox = new Inbox();
    const readOnly = Boolean(r.spec.readOnly);
    const run: Running = { thread: thread.id, turn: id, query: undefined as unknown as Query, inbox, interrupting: false, readOnly, approvals: new Map() };
    const access: Options = readOnly
      ? { tools: [...reviewerTools], disallowedTools: deniedTools, permissionMode: 'dontAsk',
          canUseTool: async (): Promise<PermissionResult> => ({ behavior: 'deny', message: 'Review workers are read-only and cannot request permissions.' }) }
      : { tools: [...implementerTools], disallowedTools: deniedTools.filter(t => !(implementerTools as readonly string[]).includes(t)),
          permissionMode: 'acceptEdits', settings: implementerSettings(row.cwd) as Options['settings'],
          canUseTool: (tool, input, options) => this.permission(run, tool, input, options) };
    try {
      const resume = await this.sdk.saved(row.session, row.cwd);
      run.query = await this.sdk.query(inbox, {
        cwd: row.cwd, ...(resume ? { resume: row.session } : { sessionId: row.session }), ...access, allowedTools: [],
        settingSources: [], strictMcpConfig: true, mcpServers: {}, persistSession: true,
        outputFormat: { type: 'json_schema', schema: r.outputSchema as Record<string, unknown> },
      });
    } catch (error) {
      this.finishTurn(thread.id, id, 'failed', [user], 'Claude could not start: ' + (error instanceof Error ? error.message : String(error)));
      throw new WorkerRejected('Claude could not start the worker turn.');
    }
    this.running.set(id, run);
    inbox.push({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: r.text }] } });
    queueMicrotask(() => this.emitPacket('turn/started', { threadId: thread.id, turn: { id, status: 'inProgress' } }));
    void this.pump(run, user);
    return { id, status: 'inProgress', items: [user] };
  }

  private emitPacket(method: string, params: Record<string, unknown>): void {
    this.emit('notification', { method, params } as Packet);
  }
  private binding(threadId: string): Binding | undefined {
    const b = this.host.store.binding(threadId);
    return b?.harness?.id === claudeWorkerHarness.id ? b : undefined;
  }
  /** Mirror the worker's progress in its Discord session thread. */
  private show(run: Running, status: 'working' | 'waiting' | 'complete' | 'interrupted' | 'failed', text: string, error?: string): void {
    const binding = this.binding(run.thread);
    if (!binding) return;
    try {
      this.host.store.publishResponse(binding, { turnId: run.turn }, { status, text, ...(run.model ? { model: { name: run.model, effort: null } } : {}), ...(error ? { error } : {}) }, true);
      void this.host.flush();
    } catch (e) { this.log('Claude worker card: ' + e); }
  }

  private async pump(run: Running, user: Item): Promise<void> {
    let outcome: { status: Turn['status']; text?: string; error?: string } | undefined;
    try {
      for await (const message of run.query) {
        outcome = this.handle(run, message) ?? outcome;
        if (outcome) break;
      }
      outcome ??= { status: run.interrupting ? 'interrupted' : 'failed', error: 'Claude ended without a result.' };
    } catch (error) {
      outcome = { status: run.interrupting ? 'interrupted' : 'failed', error: 'Claude stopped: ' + (error instanceof Error ? error.message : String(error)) };
    }
    run.inbox.close();
    try { run.query.close(); } catch { /* Already closed. */ }
    this.running.delete(run.turn);
    this.endApprovals(run, 'The worker turn ended.');
    // After shutdown, the next start reports this turn as interrupted.
    if (this.closed) return;
    const items: Item[] = [user, ...(outcome.text !== undefined ? [{ id: run.turn + '-result', type: 'agentMessage', phase: 'final_answer', text: outcome.text }] : [])];
    this.finishTurn(run.thread, run.turn, outcome.status, items, outcome.error);
    let summary = '';
    try { summary = outcome.text ? String(JSON.parse(outcome.text).summary ?? '') : ''; } catch { /* Not JSON. */ }
    this.show(run, outcome.status === 'completed' ? 'complete' : outcome.status === 'interrupted' ? 'interrupted' : 'failed', summary || outcome.text || '', outcome.error);
  }

  /** Returns the turn outcome once Claude reports a result. */
  private handle(run: Running, message: SDKMessage): { status: Turn['status']; text?: string; error?: string } | undefined {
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
      this.show(run, 'working', run.readOnly ? 'Reviewing…' : 'Working…');
      return;
    }
    if (message.type === 'assistant' && message.parent_tool_use_id === null) {
      const tool = (message.message.content as Array<{ type: string; name?: string; input?: Record<string, unknown> }>).filter(b => b.type === 'tool_use' && b.name !== outputTool).at(-1);
      if (tool) {
        const detail = ['file_path', 'pattern', 'path', 'command'].map(k => tool.input?.[k]).find(v => typeof v === 'string') as string | undefined;
        this.show(run, 'working', `Using \`${tool.name}\`${detail ? ' · `' + detail.replace(/`/g, "'").slice(0, 200) + '`' : ''}`);
      }
      return;
    }
    if (message.type === 'result') {
      if (run.interrupting) return { status: 'interrupted' };
      if (message.subtype !== 'success' || message.is_error)
        return { status: 'failed', error: message.subtype === 'success' ? 'Claude reported an error.' : (message.errors?.join('; ') || message.subtype) };
      const output = message.structured_output;
      if (!output || typeof output !== 'object') return { status: 'failed', error: 'Claude returned no structured result.' };
      return { status: 'completed', text: JSON.stringify(output) };
    }
  }

  private finishTurn(thread: string, turn: string, status: Turn['status'], items: Item[], error?: string): void {
    this.db.query("UPDATE claude_worker_turns SET status=?, items=?, error=? WHERE turn=? AND status='inProgress'").run(status, JSON.stringify(items), error ?? null, turn);
    this.emitPacket('turn/completed', { threadId: thread, turn: { id: turn, status } });
    this.emitPacket('thread/status/changed', { threadId: thread, status: { type: 'idle' } });
  }

  async interrupt(_threadId: string, turn: string): Promise<void> {
    const run = this.running.get(turn);
    if (!run) return;
    run.interrupting = true;
    this.endApprovals(run, 'The swarm stopped this task.');
    await run.query.interrupt();
  }

  private permission(run: Running, tool: string, input: Record<string, unknown>, options: Parameters<CanUseTool>[2]): Promise<PermissionResult> {
    const deny = (message: string): PermissionResult => ({ behavior: 'deny', message });
    const binding = this.binding(run.thread);
    if (this.closed || run.interrupting || !binding || options.signal.aborted || this.stopped(run.thread, run.turn))
      return Promise.resolve(deny('This worker cannot request permissions now.'));
    return new Promise<PermissionResult>(resolve => {
      try {
        const request = { tool: compact(tool, 256), description: compact(options.title ?? options.decisionReason ?? 'Use ' + tool, 16384),
          preview: compact(JSON.stringify(input, null, 2) ?? '', 65536) };
        const approval = this.host.store.addApproval(this.epoch, { id: options.toolUseID, method: 'harness/permission',
          params: { threadId: run.thread, turnId: run.turn, request } }, binding.channelId);
        run.approvals.set(approval.token, resolve);
        this.publishApproval(approval.token);
        this.show(run, 'waiting', 'Waiting for approval…');
        options.signal.addEventListener('abort', () => {
          if (!run.approvals.delete(approval.token)) return;
          if (this.host.store.approvalState(approval.token, 'expired')) this.publishApproval(approval.token);
          resolve(deny('The request was cancelled.'));
          this.resume(run);
        }, { once: true });
        void this.host.flush();
      } catch (error) {
        this.log('Claude worker approval: ' + error);
        resolve(deny('Diswarm could not relay this permission request.'));
      }
    });
  }
  private resume(run: Running): void {
    if (!run.approvals.size && this.running.has(run.turn) && !run.interrupting) this.show(run, 'working', 'Working…');
  }
  private publishApproval(token: string): void {
    const approval = this.host.store.approval(token);
    const binding = approval && this.host.store.binding(approval.threadId);
    if (!approval || !binding) return;
    const delivery = approvalDelivery(approval, binding);
    this.host.store.enqueue('approval:' + token, binding.channelId, delivery);
    this.host.store.revise('approval:' + token, delivery);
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
    const resolve = run && this.approvalRun(binding, approval) && run.approvals.get(approval.token);
    const offered = response.privateReview === undefined ? approvalControls(approval).some(o => o === response.action)
      : response.privateReview === approval.packet && reviewOptions(JSON.parse(approval.packet)).some(o => o.action === response.action);
    if (!run || !resolve || approval.state !== 'pending' || (response.action !== 'accept' && response.action !== 'decline') || !offered)
      throw Error('This permission cannot be answered from this thread.');
    if (!this.host.store.approvalState(approval.token, 'submitted', response.receipt)) throw Error('This permission was already handled.');
    run.approvals.delete(approval.token);
    resolve(response.action === 'accept' ? { behavior: 'allow', toolUseID: JSON.parse(approval.rpcId) }
      : { behavior: 'deny', message: 'Declined from Discord.', toolUseID: JSON.parse(approval.rpcId) });
    this.host.store.approvalState(approval.token, 'resolved');
    this.publishApproval(approval.token);
    this.resume(run);
    void this.host.flush();
  }
  /** Deny and expire open approvals of a worker turn the swarm stopped. */
  expireStopped(threadId: string): void {
    for (const run of this.running.values())
      if (run.thread === threadId && this.stopped(run.thread, run.turn)) this.endApprovals(run, 'The swarm stopped this task.');
  }
  private endApprovals(run: Running, reason: string): void {
    for (const [token, resolve] of run.approvals) {
      run.approvals.delete(token);
      if (this.host.store.approvalState(token, 'expired')) this.publishApproval(token);
      resolve({ behavior: 'deny', message: reason });
    }
    void this.host.flush();
  }
  async bindSession(thread: Thread, epoch: string): Promise<Binding> {
    if (epoch !== this.epoch || this.closed) throw new Error('Worker connection changed before session binding');
    const row = this.db.query<WorkerRow, [string]>('SELECT * FROM claude_workers WHERE thread=?').get(thread.id);
    if (!row || !this.host.eligible(thread)) throw new Error('Worker cannot open a session thread in this bridge');
    return this.host.bindSession(claudeWorkerHarness.id, { id: row.session, cwd: row.cwd, name: thread.name ?? 'Claude worker' });
  }
  rejected(error: unknown): boolean { return error instanceof WorkerRejected; }

  private decline(binding: Binding): void {
    if (binding.harness?.id !== claudeWorkerHarness.id) return;
    for (const input of this.host.store.readyInputs(binding.threadId).filter(i => i.state === 'new')) {
      this.host.store.inputState(input.id, 'queued', this.epoch);
      this.host.store.publishResponse(binding, { messageId: input.id }, { status: 'complete',
        text: 'This Claude swarm worker session does not take messages. Follow the work in its task post.' });
    }
    void this.host.flush();
  }

  close(): void {
    for (const run of this.running.values()) this.endApprovals(run, 'Diswarm is shutting down.');
    this.closed = true;
    for (const run of this.running.values()) {
      run.interrupting = true;
      run.inbox.close();
      try { run.query.close(); } catch { /* Already closed. */ }
    }
  }
}
