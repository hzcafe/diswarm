import { connectedAt } from './types.js';
import type { Bridge } from './bridge.js';
import type { Config } from './config.js';
import { readThread, readTurns } from './codex.js';
import type { Approval, SteerStatus, Store } from './store.js';
import { closeChatQuestions, TurnCards } from './turns.js';
import { tokenUsageSnapshot } from './usage.js';
import { codexGoals, Goals } from './goals.js';
import { codexModelCatalog, Models } from './models.js';
import { isSwarmWorker } from './swarm-provider.js';
import type { Binding, CodexEvents, CodexPort, Delivery, RpcNotification, ServerRequest, Thread, WorkerSteer } from './types.js';
import { noActiveTurn, type ApprovalResponse, type SessionHarness, type TurnControl } from './session-harness.js';
import { CodexModes } from './codex-session-modes.js';
import { CodexContinuations } from './codex-session-continuations.js';
import { CodexApprovals } from './codex-session-approvals.js';
import { reconcileSession } from './codex-session-reconcile.js';
import { CodexInputs } from './codex-session-inputs.js';
import { checkAttachable, codexUsage, discoverableSessions, workerSessionAllowed } from './codex-session-discovery.js';

type SessionHost = Pick<Bridge, 'serial' | 'eligible' | 'runtimes' | 'flush' | 'bindSession' | 'recoverChannel' | 'resumeWorkerBinding' | 'workerApprovalStopped'>;
type Params = NonNullable<RpcNotification['params']>;
type Handler = (binding: Binding, p: Params, method: string) => Promise<void> | void;

export interface CodexSessionsOptions { config: Config; codex: CodexPort; store: Store; host: SessionHost; log: (message: string) => void }

export class CodexSessions implements SessionHarness {
  readonly id = 'codex';
  readonly name = 'Codex';
  readonly goals: Goals;
  readonly models: Models;
  private readonly config: Config;
  private readonly codex: CodexPort;
  private readonly store: Store;
  private readonly host: SessionHost;
  private readonly log: (message: string) => void;
  private readonly turns: TurnCards;
  private readonly subscribed = new Set<string>();
  private readonly listeners: Array<() => void> = [];
  private timer?: ReturnType<typeof setInterval>;
  private syncPending = false;
  private stopped = false;
  private readonly modes: CodexModes;
  private readonly continuations: CodexContinuations;
  private readonly approvalDesk: CodexApprovals;
  private readonly inputs: CodexInputs;

  constructor({ config, codex, store, host, log }: CodexSessionsOptions) {
    this.config = config; this.codex = codex; this.store = store; this.host = host; this.log = log;
    this.goals = new Goals(store, codexGoals(codex));
    this.models = new Models(codexModelCatalog(codex, thread => host.eligible(thread)));
    this.turns = new TurnCards(store);
    const inProject = (binding: Binding | undefined) => this.inProject(binding);
    const owns = (binding: Binding | undefined) => this.owns(binding);
    this.modes = new CodexModes({ config, codex, store, inProject, eligible: thread => host.eligible(thread) });
    this.continuations = new CodexContinuations({ config, codex, store, serial: task => host.serial(task), flush: () => host.flush(),
      inProject, owns, stopped: () => this.stopped, log });
    this.approvalDesk = new CodexApprovals({ codex, store, turns: this.turns, inProject, owns, flush: () => host.flush(),
      workerApprovalStopped: (threadId, turnId) => host.workerApprovalStopped?.(threadId, turnId) ?? false,
      leavePlanMode: binding => this.permissionMode(binding, 'default') });
    this.inputs = new CodexInputs({ codex, store, owns, inProject, reconcile: binding => this.reconcile(binding), log });
  }

  private owns(binding?: Binding): boolean {
    return !!binding && this.host.runtimes.enabled(binding) === this;
  }
  private inProject(binding?: Binding): Binding | undefined {
    return binding && this.owns(binding) && this.host.eligible(binding) ? binding : undefined;
  }
  /** Read through a call, since a stop or a disconnect can land during any await. */
  private halted(): boolean { return this.stopped || !this.codex.connected; }
  private get codexDisabled(): boolean { return this.config.harnesses?.codex?.enabled === false; }
  status() { return this.codex.connected ? 'connected' : 'reconnecting'; }
  list() { return this.codex.connected ? this.sessions() : []; }
  link(id: string) { return this.attach(id); }
  readonly approvals = {
    current: (_binding: Binding, a: Approval) => connectedAt(this.codex, a.epoch),
    decide: (_binding: Binding, a: Approval, response: ApprovalResponse) => this.approvalDesk.decide(a, response),
  };
  currentQuestion(binding: Binding, key: string) { return this.inputs.currentQuestion(binding, key); }
  permissionMode(binding: Binding, name?: string): Promise<string> {
    return this.modes.permissionMode(binding, name);
  }

  start(): void {
    this.stopped = false;
    this.expireApprovals();
    this.invalidateGoals();
    for (const input of this.store.pendingInputs()) if (input.state === 'submitting' && this.owns(this.store.binding(input.threadId))) this.store.inputState(input.id, 'unknown');
    this.continuations.restore();
    this.listen('ready', () => { this.scheduleSync(); });
    this.listen('disconnected', () => { this.subscribed.clear(); this.expireApprovals(); this.invalidateGoals(); });
    this.listen('notification', packet => {
      const epoch = this.codex.epoch;
      void this.host.serial(() => epoch === this.codex.epoch ? this.notification(packet) : Promise.resolve());
    });
    this.listen('serverRequest', packet => {
      const epoch = this.codex.epoch;
      void this.host.serial(() => connectedAt(this.codex, epoch) ? this.serverRequest(packet) : Promise.resolve());
    });
    this.timer = setInterval(() => { this.scheduleSync(); }, 15_000);
    if (this.codex.connected) this.scheduleSync();
  }
  private scheduleSync(): void {
    if (this.stopped || this.syncPending) return;
    this.syncPending = true;
    void this.host.serial(async () => {
      try { await this.sync(); }
      finally { this.syncPending = false; }
    });
  }
  private listen<E extends keyof CodexEvents>(event: E, listener: Parameters<typeof this.codex.on<E>>[1]): void {
    this.codex.on(event, listener);
    this.listeners.push(() => this.codex.off(event, listener));
  }
  stop(): void {
    this.stopped = true;
    this.continuations.stop();
    clearInterval(this.timer);
    for (const off of this.listeners.splice(0)) off();
    this.subscribed.clear();
  }
  private expireApprovals(): void { this.approvalDesk.expireAll(); }
  private invalidateGoals(): void {
    for (const binding of this.store.bindings()) {
      if (!binding.parentThreadId && this.inProject(binding)) this.goals.unavailable(binding);
    }
  }
  usage(binding?: Binding): Promise<Delivery> {
    return codexUsage({ codex: this.codex, store: this.store, eligible: thread => this.host.eligible(thread), log: this.log }, binding);
  }
  sessions(): Promise<Thread[]> {
    return discoverableSessions({ codex: this.codex, store: this.store, eligible: thread => this.host.eligible(thread), log: this.log });
  }
  private async bindNew(thread: Thread, ancestry: Set<string>): Promise<Binding> {
    const parent = thread.parentThreadId ? await this.attach(thread.parentThreadId, ancestry) : undefined;
    const page = await readTurns(this.codex, thread.id, { limit: 1, itemsView: 'notLoaded', sortDirection: 'desc' });
    const active = page.data.find(t => t.status === 'inProgress');
    return this.host.bindSession(this.id, { ...thread, name: thread.agentNickname || thread.name },
      { parent, initialTurnId: active?.id, checkpoint: page.data.find(t => t.status !== 'inProgress')?.id });
  }
  private async recovered(binding: Binding): Promise<Binding> {
    if (binding.parentThreadId) return binding;
    await this.host.recoverChannel(binding.channelId);
    const current = this.store.binding(binding.threadId);
    if (!current) throw new Error('The session post of this session is no longer linked.');
    return current;
  }
  async attach(threadId: string, ancestry = new Set<string>()): Promise<Binding> {
    if (threadId.includes('/') || this.codexDisabled) throw new Error('This session is unavailable through the Codex harness.');
    if (ancestry.has(threadId)) throw new Error('Cyclic Codex parent relationship');
    ancestry.add(threadId);
    const thread = await readThread(this.codex, threadId);
    const existing = this.store.binding(threadId);
    checkAttachable({ thread, binding: existing, eligible: this.host.eligible(thread), owned: this.owns(existing) });
    const binding = existing ? await this.recovered(existing) : await this.bindNew(thread, ancestry);
    this.saveModelSettings(binding, thread.model, thread.reasoningEffort);
    await this.subscribe(binding);
    return binding;
  }
  async bindWorkerSession(thread: Thread, epoch: string): Promise<Binding> {
    if (this.codexDisabled || !workerSessionAllowed(thread) || !this.host.eligible(thread)) throw new Error('Worker cannot open a session post in this bridge');
    if (!connectedAt(this.codex, epoch)) throw new Error('Worker connection changed before session binding');
    const binding = this.store.binding(thread.id) ?? await this.host.bindSession(this.id, { ...thread, name: thread.agentNickname || thread.name });
    if (connectedAt(this.codex, epoch)) this.subscribed.add(thread.id);
    return binding;
  }
  private async subscribe(binding: Binding): Promise<void> {
    if (this.subscribed.has(binding.threadId)) return;
    const epoch = this.codex.epoch;
    const worker = await this.host.resumeWorkerBinding?.(binding);
    const response = worker ? { thread: worker } :
      await this.codex.request<{ thread: Thread; model?: string; reasoningEffort?: string | null }>('thread/resume', { threadId: binding.threadId, excludeTurns: true });
    if (!connectedAt(this.codex, epoch)) throw new Error('Codex reconnected while subscribing to the session.');
    this.saveModelSettings(binding, response.model ?? response.thread.model, response.reasoningEffort ?? response.thread.reasoningEffort);
    this.subscribed.add(binding.threadId);
  }
  private saveModelSettings(binding: Binding, model?: string | null, effort?: string | null): void {
    binding.model = model ?? null;
    binding.reasoningEffort = effort ?? null;
    this.store.saveBinding(binding);
  }
  private async discover(): Promise<void> {
    if (!this.config.autoDiscover) return;
    for (const thread of await this.sessions()) {
      if (this.halted()) break;
      try { await this.attach(thread.id); } catch (error) { this.log(`Attach ${thread.id}: ${String(error)}`); }
    }
  }
  private async syncBinding(binding: Binding): Promise<void> {
    try {
      // Codex refuses to resume a sub-agent whose parent is not loaded. Its history is still readable, so its cards are brought up to date.
      await this.subscribe(binding).catch((error: unknown) => { if (!binding.parentThreadId) throw error; });
      await this.reconcile(binding);
      await this.approvalDesk.plans.reoffer(binding);
      if (!binding.parentThreadId) await this.drain(binding);
    } catch (error) { this.log(`Sync ${binding.threadId}: ${String(error)}`); }
    if (binding.parentThreadId) return;
    try { await this.goals.read(binding); }
    catch (error) { this.log(`Goal sync ${binding.threadId}: ${String(error)}`); }
  }
  async sync(): Promise<void> {
    if (this.halted() || this.codexDisabled) return;
    await this.discover();
    for (const binding of this.store.bindings()) {
      // A sync cut short by a disconnect or a stop starts again from the next connection. Going on would only fail for every session.
      if (this.halted()) break;
      if (this.inProject(binding)) await this.syncBinding(binding);
    }
    void this.host.flush();
  }
  async reconcile(binding: Binding): Promise<void> {
    if (!this.owns(binding)) throw new Error('This session does not belong to the Codex harness.');
    await reconcileSession({ codex: this.codex, store: this.store, turns: this.turns,
      confirmInput: (b, id, turnId) => this.inputs.confirm(b, id, turnId),
      refreshApprovals: b => this.approvalDesk.refresh(b), resolveTurnApprovals: (b, turnId) => this.approvalDesk.resolveTurn(b, turnId) }, binding);
  }
  private readonly handlers: Record<string, Handler> = {
    'thread/reverted': binding => this.reconcile(binding),
    // A delayed notification may describe a goal another client has since replaced, so the goal is read from Codex itself.
    'thread/goal/updated': binding => this.readGoal(binding),
    'thread/goal/cleared': binding => this.readGoal(binding),
    'thread/tokenUsage/updated': (binding, p) => {
      const usage = tokenUsageSnapshot(p.tokenUsage);
      if (usage) this.store.saveTokenUsage(binding.threadId, usage);
    },
    'item/started': (binding, p, method) => this.itemEvent(binding, p, method),
    'item/completed': (binding, p, method) => this.itemEvent(binding, p, method),
    'turn/completed': (binding, p) => this.turnCompleted(binding, p),
    'turn/started': (binding, p) => this.turnStarted(binding, p),
    'thread/settings/updated': (binding, p) => { this.saveModelSettings(binding, p.threadSettings?.model, p.threadSettings?.effort); },
    'model/rerouted': (binding, p) => { if (typeof p.turnId === 'string' && typeof p.toModel === 'string') this.turns.rerouted(binding, p.turnId, p.toModel); },
    'thread/name/updated': (binding, p) => { if (typeof p.threadName === 'string') { binding.label = p.threadName; this.store.saveBinding(binding); } },
  };
  private async readGoal(binding: Binding) {
    if (!binding.parentThreadId) await this.goals.read(binding);
  }
  private itemEvent(binding: Binding, p: Params, method: string) {
    this.store.saveItem(binding.threadId, p.item);
    this.approvalDesk.refresh(binding);
    if (p.item.type === 'userMessage' && p.item.clientId) this.inputs.confirm(binding, p.item.clientId, p.turnId);
    this.turns.item(binding, p.turnId, p.item, method === 'item/completed');
  }
  private async turnCompleted(binding: Binding, p: Params) {
    // Terminal evidence takes effect immediately, even when optional history hydration fails.
    this.turns.reconcile(binding, p.turn, 'completed');
    await this.continuations.afterUsageLimit(binding, p.turn);
    this.approvalDesk.resolveTurn(binding, p.turn.id);
    try { await this.reconcile(binding); }
    catch (error) { this.log(`Completion history ${binding.threadId}: ${String(error)}`); }
    this.approvalDesk.plans.offer(binding, p.turn);
    if (binding.parentThreadId) return;
    try { await this.drain(binding); }
    catch (error) { this.log(`Completion input drain ${binding.threadId}: ${String(error)}`); }
  }
  private async turnStarted(binding: Binding, p: Params) {
    // The live read captures selected settings; it does not assert execution
    // identity. Later settings changes are only used for subsequent cards.
    try {
      const thread = await readThread(this.codex, binding.threadId);
      this.saveModelSettings(binding, thread.model, thread.reasoningEffort);
    } catch (error) {
      this.saveModelSettings(binding, null, null);
      this.log(`Cannot read model settings for ${binding.threadId}: ${String(error)}`);
    }
    this.turns.reconcile(binding, p.turn, 'started');
    if (p.turn.id !== binding.checkpoint) closeChatQuestions(this.store, binding);
    this.approvalDesk.plans.supersede(binding);
    // Someone started other work in this session, here or in another client. The continuation no longer applies.
    this.continuations.cancelWaiting(binding.threadId, 'New work in this session superseded the automatic continuation.');
  }
  private async threadStarted(p: Params) {
    if (!this.config.autoDiscover || p.thread.ephemeral || !this.host.eligible(p.thread)) return;
    if (!isSwarmWorker(p.thread) && !this.store.binding(p.thread.id)) await this.attach(p.thread.id);
  }
  async notification(packet: RpcNotification): Promise<void> {
    const p = packet.params ?? {};
    if (packet.method === 'serverRequest/resolved') {
      const approval = this.store.resolveApproval(this.codex.epoch, p.requestId);
      if (approval) this.approvalDesk.finish(approval.token, 'resolved');
      return;
    }
    if (packet.method === 'thread/started') { await this.threadStarted(p); return; }
    const binding = this.inProject(this.store.binding(p.threadId));
    const handler = Object.hasOwn(this.handlers, packet.method) ? this.handlers[packet.method] : undefined;
    if (binding && handler) await handler(binding, p, packet.method);
  }
  serverRequest(event: ServerRequest): Promise<void> { return this.approvalDesk.serverRequest(event); }
  expireStoppedWorkerApprovals(threadId: string): void { this.approvalDesk.expireStoppedWorker(threadId); }
  async drain(binding: Binding): Promise<void> {
    this.continuations.checkNewerInput(binding.threadId);
    await this.inputs.drain(binding);
  }
  cancelContinuation(binding: Binding, token: string): void { this.continuations.cancel(binding, token); }
  async stopTurn(binding: Binding): Promise<SteerStatus> {
    const turn = await this.inputs.activeTurn(binding.threadId);
    if (turn) await this.codex.request('turn/interrupt', { threadId: binding.threadId, turnId: turn.id });
    else if (!this.continuations.cancelWaiting(binding.threadId, 'Automatic continuation cancelled.')) throw new Error(noActiveTurn);
    return 'Accepted';
  }
  steer(binding: Binding, control: TurnControl): Promise<SteerStatus> { return this.inputs.steer(binding, control); }
  sendRecordedSteer(binding: Binding, steer: WorkerSteer): Promise<SteerStatus> { return this.inputs.sendRecordedSteer(binding, steer); }
}
