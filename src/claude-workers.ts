import { Inbox, restartSettledMs, seededUuid, totalResponseTokens } from './claude-query.js';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { CanUseTool, ModelInfo, PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import { denyPermission, expireLinkedApproval, PermissionRelay, toolPermissionReview } from './permission-relay.js';
import type { Bridge } from './bridge.js';
import type { WorkerModel } from './models.js';
import { sessionKey, type ApprovalResponse, type SessionHarness } from './session-harness.js';
import type { Approval, SteerStatus } from './store.js';
import { WorkerSettingsMismatch, type WorkerSpec } from './swarm-provider.js';
import type { Binding, Item, Thread, Turn, WorkerSteer } from './types.js';
import type { WorkerMeter } from './run-budgets.js';
import type { WorkerEvents, WorkerLauncher, WorkerModelOption, WorkerTurnRequest } from './worker-launcher.js';
import { accessOptions, checkWorker, claudeWorkerHarness, expectedModels, selectionOptions, workerAccess, WorkerRejected, workerSession, type ClaudeWorkerSdk } from './claude-worker-sdk.js';
import { createWorkerTables, resumesAfterRestart, turnInput, turnItems, turnRequest, turnStatus, workerBySpec, workerByThread, workerThread, type TurnRow, type WorkerRow } from './claude-worker-db.js';
import { workerMeter } from './claude-worker-meter.js';
import { deliverInputs, resultSummary, workerMessage, type CardStatus, type Running, type TurnView, type WorkerOutcome, type WorkerState } from './claude-worker-turn.js';

export { claudeWorkerHarness, claudeWorkerSdk, implementerSettings, implementerTools, reviewerTools, WorkerRejected, workerSession, type ClaudeWorkerSdk } from './claude-worker-sdk.js';

const turnIdFor = (clientId: string) => workerSession('turn:' + clientId);
const resumePrompt = 'Diswarm restarted while you were working on this task. Continue from where you left off, check what is already done, and finish with the required result.';

interface Launch { row: WorkerRow; id: string; request: WorkerTurnRequest; user: Item; prompt: string; used: { tokens: number; usdMicros: number } }

/** Swarm workers on Claude Code through the Agent SDK. Each worker is a persisted Claude session with a deterministic ID; a turn runs one `query()`. */
export class ClaudeWorkers extends EventEmitter<WorkerEvents> implements WorkerLauncher {
  readonly name = 'Claude';
  readonly kind = 'claude' as const;
  readonly meter: WorkerMeter;
  private catalog?: { at: number; models: ModelInfo[] };
  readonly connected = true;
  readonly epoch = randomUUID();
  private readonly running = new Map<string, Running>();
  private closed = false;
  readonly harness: SessionHarness;
  private readonly view: TurnView = { show: (run, status, text, error) => this.show(run, status, text, error), meterTurn: (run, usd) => this.meterTurn(run, usd) };

  /** `stopped` reports that the swarm no longer runs this worker turn, so its approvals end. */
  constructor(private readonly host: Pick<Bridge, 'store' | 'bindSession' | 'eligible' | 'flush'>, private readonly sdk: ClaudeWorkerSdk,
    private readonly stopped: (threadId: string, turnId: string) => boolean = () => false, private readonly log: (text: string) => void = console.error) {
    super();
    createWorkerTables(this.db);
    this.meter = workerMeter({ db: this.db, epoch: this.epoch, running: this.running, log });
    for (const a of this.host.store.pendingApprovals())
      {if (a.threadId.startsWith(claudeWorkerHarness.id + '/')) expireLinkedApproval(this.host.store, a.token);}
    this.harness = {
      ...claudeWorkerHarness,
      status: () => this.running.size + ' running Claude swarm workers',
      list: () => [],
      async link() { throw new Error('The swarm creates Claude worker sessions.'); },
      // A message in the worker's session post reaches the turn it is running.
      drain: async (binding: Binding) => { this.deliver(binding); },
      approvals: {
        current: (binding, approval) => this.approvalRun(binding, approval) !== undefined,
        decide: (binding, approval, response) => this.decide(binding, approval, response),
      },
    };
  }
  private get db() { return this.host.store.db; }
  /** Read through a call, since a shutdown can land during any await. */
  private isClosed() { return this.closed; }

  /** Continue the turns a bridge restart cut off. The swarm calls this once it listens for worker events. */
  async recover(): Promise<void> {
    for (const turn of this.db.query<TurnRow, []>("SELECT * FROM claude_worker_turns WHERE status='inProgress' AND request IS NOT NULL").all()) {
      if (this.isClosed() || this.running.has(turn.turn)) continue;
      const user = turnInput(turn);
      try {
        await this.resumeTurn(turn, user);
      } catch (error) {
        this.log('Claude worker resume ' + turn.turn + ': ' + String(error));
        this.finishTurn(turn.thread, turn.turn, user, { status: 'interrupted', error: 'The bridge restarted during the turn and Claude could not continue it.' });
      }
    }
  }
  private async resumeTurn(turn: TurnRow, user: Item) {
    const row = workerByThread(this.db, turn.thread);
    if (!row) throw new Error('The worker session is no longer registered.');
    const now = Date.now();
    this.db.query('UPDATE claude_worker_turns SET resumes = CASE WHEN resumedAt <= ? THEN 1 ELSE resumes+1 END, resumedAt=? WHERE turn=?').run(now - restartSettledMs, now, turn.turn);
    const request = turnRequest(turn);
    const saved = await this.sdk.saved(row.session, row.cwd);
    if (this.isClosed() || turnStatus(this.db, turn.turn) !== 'inProgress') return;
    await this.launch({ row, id: turn.turn, request, user, prompt: saved ? resumePrompt : request.text, used: { tokens: turn.tokens, usdMicros: turn.usdMicros } });
  }

  private registered(spec: WorkerSpec): WorkerRow {
    const row = workerBySpec(this.db, spec);
    if (!row) throw new WorkerSettingsMismatch('The Claude worker session differs from the registered worker.');
    return row;
  }
  private thread(spec: WorkerSpec | undefined, row: WorkerRow): Thread {
    return workerThread(spec, row, [...this.running.values()].some(r => r.thread === row.thread));
  }
  private async listed(): Promise<ModelInfo[]> {
    if (!this.catalog || Date.now() - this.catalog.at > 600_000) this.catalog = { at: Date.now(), models: await this.sdk.models() };
    return this.catalog.models;
  }
  async models(): Promise<WorkerModelOption[]> {
    return (await this.listed()).map(m => ({ model: m.value, name: m.displayName || m.value, efforts: [...(m.supportedEffortLevels ?? [])] }));
  }

  async open(spec: WorkerSpec, threadId?: string, selection?: WorkerModel): Promise<Thread> {
    checkWorker(spec, selection);
    const session = workerSession(spec.id);
    const thread = sessionKey(claudeWorkerHarness.id, session);
    if (threadId && threadId !== thread) throw new WorkerSettingsMismatch('The Claude worker session differs from the registered worker.');
    this.db.query('INSERT OR IGNORE INTO claude_workers(thread,worker,cwd,session) VALUES (?,?,?,?)').run(thread, spec.id, spec.cwd, session);
    const row = this.registered(spec);
    if (row.thread !== thread || row.cwd !== spec.cwd) throw new WorkerSettingsMismatch('The Claude worker session differs from the registered worker.');
    if (selection) {
      if (!(await this.listed()).some(m => m.value === selection.model)) throw new WorkerSettingsMismatch('Claude does not offer the run model.');
      this.db.query('UPDATE claude_workers SET model=?, effort=? WHERE thread=?').run(selection.model, selection.effort ?? null, thread);
    }
    return this.thread(spec, this.registered(spec));
  }
  async find(spec: WorkerSpec): Promise<Thread | undefined> {
    const row = workerBySpec(this.db, spec);
    return row && this.thread(spec, row);
  }
  async read(spec: WorkerSpec, threadId: string): Promise<Thread> {
    const row = workerByThread(this.db, threadId);
    if (!row) throw new WorkerRejected('Unknown Claude worker session.');
    return this.thread(spec, row);
  }
  async turns(threadId: string): Promise<{ data: Turn[]; nextCursor: null }> {
    const rows = this.db.query<TurnRow, [string]>('SELECT * FROM claude_worker_turns WHERE thread=? ORDER BY at DESC, rowid DESC').all(threadId);
    return { data: rows.map(r => ({ id: r.turn, status: r.status, items: turnItems(r), itemsView: 'full', ...(r.error ? { error: { message: r.error } } : {}) })), nextCursor: null };
  }

  async start(thread: Thread, r: WorkerTurnRequest): Promise<Turn> {
    if (this.closed) throw new WorkerRejected('Diswarm is shutting down.');
    checkWorker(r.spec, r.selection);
    const row = workerByThread(this.db, thread.id);
    if (!row || row.worker !== r.spec.id || row.cwd !== r.spec.cwd) throw new WorkerRejected('The Claude worker session differs from the registered worker.');
    if ([...this.running.values()].some(x => x.thread === thread.id)) throw new WorkerRejected('The Claude worker is already running a turn.');
    const id = turnIdFor(r.clientId);
    const user: Item = { id: id + '-input', type: 'userMessage', clientId: r.clientId };
    // Record the turn before sending input, so a crash leaves an interrupted turn, not an empty session.
    const added = this.db.query("INSERT OR IGNORE INTO claude_worker_turns(turn,thread,client,status,items,error,at,request) VALUES (?,?,?,'inProgress',?,NULL,?,?)")
      .run(id, thread.id, r.clientId, JSON.stringify([user]), Date.now(), JSON.stringify(r));
    if (!added.changes) throw new WorkerRejected('This worker input was already sent.');
    try { await this.launch({ row, id, request: r, user, prompt: r.text, used: { tokens: 0, usdMicros: 0 } }); }
    catch (error) {
      this.finishTurn(thread.id, id, user, { status: 'failed', error: 'Claude could not start: ' + (error instanceof Error ? error.message : String(error)) });
      throw new WorkerRejected('Claude could not start the worker turn.');
    }
    return { id, status: 'inProgress', items: [user] };
  }
  /** Start Claude on a turn, or on the rest of one, with the worker's tools, permissions and output contract. */
  private async launch({ row, id, request: r, user, prompt, used }: Launch): Promise<void> {
    const inbox = new Inbox();
    const state: WorkerState = { thread: row.thread, turn: id, inbox, interrupting: false, access: workerAccess(r.spec.readOnly),
      approvals: new PermissionRelay(this.host.store, this.epoch), steers: new Set(), settledTokens: used.tokens, responses: new Map(), baseUsdMicros: used.usdMicros };
    const canUseTool: CanUseTool = (tool, input, options) => this.permission(state, tool, input, options);
    const access = accessOptions(r.spec.readOnly, row.cwd, canUseTool);
    if (r.selection) state.expectedModels = expectedModels(await this.listed(), r.selection);
    const resume = await this.sdk.saved(row.session, row.cwd);
    const query = await this.sdk.query(inbox, {
      cwd: row.cwd, ...(resume ? { resume: row.session } : { sessionId: row.session }), ...access, tools: [...access.tools], allowedTools: [],
      ...selectionOptions(r.selection),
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
  /** Mirror the worker's progress in its Discord session post. */
  private show(run: WorkerState, status: CardStatus, text: string, error?: string): void {
    const binding = this.binding(run.thread);
    if (!binding) return;
    try {
      this.host.store.publishResponse(binding, { turnId: run.turn }, { status, text, ...(run.model ? { model: { name: run.model, effort: null } } : {}), ...(error ? { error } : {}) }, true);
      void this.host.flush();
    } catch (e) { this.log('Claude worker card: ' + String(e)); }
  }

  private async outcome(run: Running): Promise<WorkerOutcome> {
    try {
      for await (const message of run.query) {
        const result = workerMessage(run, message, this.view);
        if (result) return result;
      }
    } catch (error) {
      return { status: run.interrupting ? 'interrupted' : 'failed', error: 'Claude stopped: ' + (error instanceof Error ? error.message : String(error)) };
    }
    return { status: run.interrupting ? 'interrupted' : 'failed', error: 'Claude ended without a result.' };
  }
  private async pump(run: Running, user: Item): Promise<void> {
    const outcome = await this.outcome(run);
    run.inbox.close();
    try { run.query.close(); } catch { /* Already closed. */ }
    this.running.delete(run.turn);
    this.endApprovals(run, 'The worker turn ended.');
    // After shutdown, the next start reports this turn as interrupted.
    if (this.closed) return;
    this.finishTurn(run.thread, run.turn, user, outcome);
    this.show(run, outcome.status === 'completed' ? 'complete' : outcome.status, resultSummary(outcome.text) || outcome.text || '', outcome.error);
  }
  /** Save the turn's usage so far and tell the swarm, which checks run budgets on every update. */
  private meterTurn(run: Running, usdMicros?: number): void {
    const tokens = run.settledTokens + totalResponseTokens(run.responses);
    this.db.query('UPDATE claude_worker_turns SET tokens=MAX(tokens,?), usdMicros=MAX(usdMicros,COALESCE(?,0)) WHERE turn=?').run(tokens, usdMicros ?? null, run.turn);
    this.emitPacket('thread/tokenUsage/updated', { threadId: run.thread, turnId: run.turn, tokenUsage: { total: { totalTokens: tokens } } });
  }
  private finishTurn(thread: string, turn: string, user: Item, outcome: WorkerOutcome): void {
    const { status, error } = outcome; const items = [user];
    if (status === 'completed') items.push({ id: turn + '-result', type: 'agentMessage', phase: 'final_answer', text: outcome.text });
    this.db.query("UPDATE claude_worker_turns SET status=?, items=?, error=? WHERE turn=? AND status='inProgress'").run(status, JSON.stringify(items), error ?? null, turn);
    this.emitPacket('turn/completed', { threadId: thread, turn: { id: turn, status } });
    this.emitPacket('thread/status/changed', { threadId: thread, status: { type: 'idle' } });
  }

  async interrupt(_threadId: string, turn: string): Promise<void> {
    const run = this.running.get(turn);
    if (!run) {
      // A turn waiting to be picked up after a restart has no process to interrupt. Ending its record stops the pickup.
      const waiting = this.db.query<TurnRow, [string]>("SELECT * FROM claude_worker_turns WHERE turn=? AND status='inProgress'").get(turn);
      if (waiting) this.finishTurn(waiting.thread, turn, turnInput(waiting), { status: 'interrupted', error: 'The swarm stopped this task.' });
      return;
    }
    run.interrupting = true;
    this.endApprovals(run, 'The swarm stopped this task.');
    await run.query.interrupt();
  }

  private permission(run: WorkerState, tool: string, input: Record<string, unknown>, options: Parameters<CanUseTool>[2]): Promise<PermissionResult> {
    const binding = this.binding(run.thread);
    if (this.closed || run.interrupting || !binding || options.signal.aborted || this.stopped(run.thread, run.turn))
      {return Promise.resolve(denyPermission('This worker cannot request permissions now.'));}
    try {
      // Cancel turn declines and ends the worker's turn, as it does on a Codex worker's request.
      const review = toolPermissionReview(tool, input, options, { turnId: run.turn, cancelled: () => { run.interrupting = true; } });
      const verdict = run.approvals.ask(binding, review, { signal: options.signal, refused: denyPermission, cancelled: () => this.resume(run) });
      this.show(run, 'waiting', 'Waiting for approval…');
      void this.host.flush();
      return verdict;
    } catch (error) {
      this.log('Claude worker approval: ' + String(error));
      return Promise.resolve(denyPermission('Diswarm could not relay this permission request.'));
    }
  }
  private resume(run: WorkerState): void {
    if (!run.approvals.size && this.running.has(run.turn) && !run.interrupting) this.show(run, 'working', 'Working…');
  }
  private approvalRun(binding: Binding, approval: Approval): Running | undefined {
    if (approval.epoch !== this.epoch || approval.threadId !== binding.threadId || this.closed) return undefined;
    const run = [...this.running.values()].find(r => r.thread === binding.threadId && r.approvals.has(approval.token));
    return run && !this.stopped(run.thread, run.turn) ? run : undefined;
  }
  private async decide(binding: Binding, approval: Approval, response: ApprovalResponse): Promise<void> {
    const run = [...this.running.values()].find(r => r.thread === binding.threadId && r.approvals.has(approval.token));
    if (run && this.stopped(run.thread, run.turn)) {
      this.endApprovals(run, 'The swarm stopped this task.');
      throw new Error('This worker no longer holds an active task.');
    }
    if (!run || this.closed || approval.threadId !== binding.threadId) throw new Error('This permission cannot be answered from this thread.');
    await run.approvals.answer(approval, response);
    this.resume(run);
    void this.host.flush();
  }
  /** Deny and expire open approvals of a worker turn the swarm stopped. */
  expireStopped(threadId: string): void {
    for (const run of this.running.values())
      {if (run.thread === threadId && this.stopped(run.thread, run.turn)) this.endApprovals(run, 'The swarm stopped this task.');}
  }
  private endApprovals(run: Running, reason: string): void {
    run.approvals.end(reason);
    void this.host.flush();
  }
  async bindSession(thread: Thread, epoch: string): Promise<Binding> {
    if (epoch !== this.epoch || this.closed) throw new Error('Worker connection changed before session binding');
    const row = workerByThread(this.db, thread.id);
    if (!row || !this.host.eligible(thread)) throw new Error('Worker cannot open a session post in this bridge');
    return this.host.bindSession(claudeWorkerHarness.id, { id: row.session, cwd: row.cwd, name: thread.name ?? 'Claude worker' });
  }
  rejected(error: unknown): boolean { return error instanceof WorkerRejected; }
  owns(threadId: string): boolean { return threadId.startsWith(claudeWorkerHarness.id + '/'); }
  /**
   * Claude ends the running turn at its next tool boundary and answers the steer as a new turn,
   * which carries the worker's structured result.
   */
  async steer(binding: Binding, { turnId, text, actor, name, id }: WorkerSteer): Promise<SteerStatus> {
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

  private deliver(binding: Binding): void {
    if (binding.harness?.id !== claudeWorkerHarness.id) return;
    const run = this.closed ? undefined : [...this.running.values()].find(r => r.thread === binding.threadId && !r.interrupting);
    deliverInputs({ store: this.host.store, binding, run, epoch: this.epoch, endApprovals: (r, reason) => this.endApprovals(r, reason) });
    void this.host.flush();
  }

  close(): void {
    for (const run of this.running.values()) this.endApprovals(run, 'Diswarm is shutting down.');
    this.closed = true;
    for (const run of this.running.values()) {
      // The next start picks the turn up again, so its card says so instead of showing a turn at work.
      if (resumesAfterRestart(this.db, run.turn) && !run.interrupting) this.show(run, 'paused', 'Diswarm stopped during this turn. It continues when Diswarm is back.');
      run.interrupting = true;
      run.inbox.close();
      try { run.query.close(); } catch { /* Already closed. */ }
    }
  }
}
