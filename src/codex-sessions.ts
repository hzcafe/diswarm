import { publishApprovalCard } from './permission-relay.js';
import type { Bridge } from './bridge.js';
import type { Config } from './config.js';
import { RpcError } from './codex.js';
import { Store, type Approval, type ApprovalState, type DiscordDecision, type SteerStatus } from './store.js';
import { approvalActions, approvalControls, enrichApproval } from './approvals.js';
import { reviewedResponse, reviewOptions } from './approval-options.js';
import { approvalDelivery, inputNotice, message } from './render.js';
import { fullTurnItems, TurnCards } from './turns.js';
import { tokenUsageSnapshot, usageCard } from './usage.js';
import { CodexPlanReviews } from './codex-plan-review.js';
import { codexGoals, Goals } from './goals.js';
import { codexModelCatalog, Models } from './models.js';
import { isSwarmWorker } from './swarm-provider.js';
import { maxUsageContinuations, UsageContinuations, type UsageContinuation } from './usage-continuations.js';
import type { AccountRateLimits, Binding, CodexPort, Delivery, Packet, Thread, Turn } from './types.js';
import type { ApprovalResponse, SessionHarness, TurnControl } from './session-harness.js';

/**
 * The same five modes a Claude session has, in Codex's terms: an approval policy, a collaboration
 * mode and, for bypass, the sandbox. `acceptEdits` is the default, because Codex already edits
 * inside its sandbox without asking.
 */
const codexModes = {
  default: { policy: 'on-request', collaboration: 'default', label: 'Default (ask when Codex requests approval)' },
  acceptEdits: { policy: 'on-request', collaboration: 'default', label: 'Default (Codex already edits inside its sandbox without asking)' },
  plan: { policy: 'on-request', collaboration: 'plan', label: 'Plan (read and plan only)' },
  dontAsk: { policy: 'never', collaboration: 'default', label: 'Do not ask (never request approval; the sandbox still applies)' },
  bypassPermissions: { policy: 'never', collaboration: 'default', label: 'Bypass permissions (no sandbox and no approval requests)' },
} as const;
/** The sandbox a session had before it was switched to bypass, restored by any other mode. */
const sandboxBeforeBypass = 'codex:sandbox-before-bypass:';
type ThreadSettings = { thread: Thread; model?: string; reasoningEffort?: string | null; sandbox?: unknown; activePermissionProfile?: { id?: string } | null };

type SessionHost = Pick<Bridge, 'serial' | 'eligible' | 'runtimes' | 'flush' | 'bindSession' | 'recoverChannel' | 'resumeWorkerBinding' | 'workerApprovalStopped'>;

export class CodexSessions implements SessionHarness {
  readonly id = 'codex';
  readonly name = 'Codex';
  readonly goals: Goals;
  readonly models: Models;
  private turns: TurnCards;
  private subscribed = new Set<string>();
  private listeners: { event: string; listener: (...args: any[]) => void }[] = [];
  private timer?: ReturnType<typeof setInterval>;
  private syncPending = false;
  private stopped = false;
  private waits: UsageContinuations;
  private plans: CodexPlanReviews;

  constructor(private config: Config, private codex: CodexPort, private store: Store,
    private host: SessionHost, private log: (message: string) => void) {
    this.goals = new Goals(store, codexGoals(codex));
    this.models = new Models(codexModelCatalog(codex, thread => host.eligible(thread)));
    this.turns = new TurnCards(store);
    this.waits = new UsageContinuations(store, wait => void this.continueAtReset(wait).catch(error => this.log('Usage continuation: ' + error)));
    this.plans = new CodexPlanReviews(store, codex, approval => this.publishApproval(approval), (token, state, decision) => this.finishApproval(token, state, decision),
      binding => this.permissionMode(binding, 'default'));
  }

  private owns(binding?: Binding): boolean {
    return !!binding && this.host.runtimes.enabled(binding) === this;
  }
  status() { return this.codex.connected ? 'connected' : 'reconnecting'; }
  list() { return this.codex.connected ? this.sessions() : []; }
  link(id: string) { return this.attach(id); }
  readonly approvals = {
    current: (_binding: Binding, a: Approval) => this.codex.connected && a.epoch === this.codex.epoch,
    decide: (_binding: Binding, a: Approval, response: ApprovalResponse) => this.decide(a, response),
  };
  steer(binding: Binding, request: TurnControl) { return this.control(binding, 'steer', request); }
  stopTurn(binding: Binding, request: TurnControl) { return this.control(binding, 'stop', request); }
  /** Switch the session's mode. It applies from the next turn. */
  async permissionMode(binding: Binding, name: string): Promise<string> {
    const mode = Object.hasOwn(codexModes, name) ? codexModes[name as keyof typeof codexModes] : undefined;
    if (!mode) throw Error('Choose default, acceptEdits, plan, dontAsk or bypassPermissions.');
    const bypass = name === 'bypassPermissions';
    if (bypass && !this.config.harnesses?.codex?.allowBypassPermissions) throw Error('Bypass permissions is off. Set "allowBypassPermissions": true under harnesses.codex to allow it.');
    if (!this.owns(binding) || !this.host.eligible(binding)) throw Error('This project is outside the configured projectRoots');
    if (!this.codex.connected) throw Error('Codex is reconnecting. Try again shortly.');
    const epoch = this.codex.epoch;
    let now: ThreadSettings;
    try { now = await this.codex.request<ThreadSettings>('thread/resume', { threadId: binding.threadId, excludeTurns: true }); }
    catch (error) {
      // Codex keeps no settings for a session that has not had its first message.
      if (error instanceof RpcError) throw Error('Codex could not read this session’s settings. Send it a first message, then change the mode.');
      throw error;
    }
    // The swarm sets and verifies a worker's permissions with every turn it starts.
    if (isSwarmWorker(now.thread)) throw Error('The swarm manages the permissions of worker sessions.');
    if (!this.codex.connected || this.codex.epoch !== epoch) throw Error('Codex reconnected. Try again.');
    const model = now.model ?? now.thread.model ?? binding.model;
    if (!model) throw Error('Codex did not report this session’s model. Try again after its next turn.');
    const saved = this.store.getMeta(sandboxBeforeBypass + binding.threadId);
    let sandbox: Record<string, unknown> = {};
    if (bypass) {
      // Keep what the session had, once, so leaving bypass puts it back.
      if (!saved) this.store.setMeta(sandboxBeforeBypass + binding.threadId, JSON.stringify(now.activePermissionProfile?.id ? { permissions: now.activePermissionProfile.id } : { sandboxPolicy: now.sandbox }));
      sandbox = { sandboxPolicy: { type: 'dangerFullAccess' } };
    } else if (saved) sandbox = JSON.parse(saved);
    await this.codex.request('thread/settings/update', { threadId: binding.threadId, approvalPolicy: mode.policy, ...sandbox,
      collaborationMode: { mode: mode.collaboration, settings: { model, reasoning_effort: now.reasoningEffort ?? now.thread.reasoningEffort ?? null, developer_instructions: null } } });
    if (!bypass && saved) this.store.setMeta(sandboxBeforeBypass + binding.threadId, '');
    return 'Approval mode: ' + mode.label + '. It applies from the next turn.';
  }

  start(): void {
    this.stopped = false;
    this.expireApprovals();
    this.invalidateGoals();
    for (const input of this.store.pendingInputs()) if (input.state === 'submitting' && this.owns(this.store.binding(input.threadId))) this.store.inputState(input.id, 'unknown');
    for (const binding of this.store.bindings()) {
      const wait = this.owns(binding) ? this.waits.get(binding.threadId) : null;
      if (!wait) continue;
      if (wait.phase === 'dispatched') this.endWait(wait, 'Diswarm lost contact after dispatching the continuation. Codex may already have acted. Check the session before continuing.');
      else if (!this.continues) this.endWait(wait, 'Automatic continuation was turned off.');
      // Discord messages sent while the bridge was down may not be read yet, so a reset this close is not trusted.
      else if (wait.resetsAt - Date.now() < 60_000) this.endWait(wait, 'Diswarm restarted too close to the reset to continue safely. Send a message to continue.');
      else this.waits.arm(wait);
    }
    this.listen('ready', () => { this.scheduleSync(); });
    this.listen('disconnected', () => { this.subscribed.clear(); this.expireApprovals(); this.invalidateGoals(); });
    this.listen('notification', (packet: Packet) => {
      const epoch = this.codex.epoch;
      void this.host.serial(() => epoch === this.codex.epoch ? this.notification(packet) : Promise.resolve());
    });
    this.listen('serverRequest', (packet: Packet) => {
      const epoch = this.codex.epoch;
      void this.host.serial(() => epoch === this.codex.epoch && this.codex.connected ? this.serverRequest(packet) : Promise.resolve());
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
  private listen(event: string, listener: (...args: any[]) => void): void {
    this.listeners.push({ event, listener }); this.codex.on(event, listener);
  }
  stop(): void {
    this.stopped = true;
    this.waits.stop();
    clearInterval(this.timer);
    for (const { event, listener } of this.listeners) this.codex.off(event, listener);
    this.listeners = [];
    this.subscribed.clear();
  }
  private invalidateGoals(): void {
    for (const binding of this.store.bindings()) {
      if (this.owns(binding) && !binding.parentThreadId && this.host.eligible(binding)) this.goals.unavailable(binding);
    }
  }
  async usage(binding?: Binding): Promise<Delivery> {
    const session = binding ? this.store.tokenUsage(binding.threadId) : undefined;
    let limits: AccountRateLimits | null = null;
    let unavailable: string | undefined;
    if (!this.codex.connected) unavailable = 'Codex is reconnecting. Run `/diswarm usage` again shortly.';
    else {
      const epoch = this.codex.epoch;
      try {
        const response = await this.codex.request<AccountRateLimits>('account/rateLimits/read', { excludeResetCreditDetails: true });
        if (epoch !== this.codex.epoch || !this.codex.connected) throw new Error('Codex reconnected during the usage read');
        limits = response;
      } catch (error) {
        this.log(`Cannot read account limits: ${error}`);
        unavailable = error instanceof RpcError && error.code === -32601
          ? 'Account limits are not available from this Codex daemon.'
          : 'Account limits are unavailable for this connection. Try `/diswarm usage` again shortly.';
      }
    }
    return usageCard(limits, session, unavailable, undefined, binding && limits ? await this.sessionCost(binding) : undefined);
  }
  /** What Codex says this session cost. It reports nothing for accounts without a billing route, and older daemons lack the request. */
  private async sessionCost(binding: Binding) {
    try {
      const { threadUsage } = await this.codex.request<{ threadUsage?: { nativeUsageUsdMicros?: number | null; estimatedUsageUsdMicros?: number | null } | null }>(
        'account/usage/read', { threadId: binding.threadId });
      const billed = threadUsage?.nativeUsageUsdMicros, estimated = threadUsage?.estimatedUsageUsdMicros;
      if (typeof billed === 'number') return { usd: billed / 1e6, estimate: false };
      if (typeof estimated === 'number') return { usd: estimated / 1e6, estimate: true, note: 'Estimated by Codex, not a bill' };
    } catch (error) { this.log(`Cannot read session cost: ${error}`); }
    return undefined;
  }
  async sessions(): Promise<Thread[]> {
    const loaded = new Map<string, Thread>();
    let cursor: string | null = null;
    do {
      const page: { data: string[]; nextCursor?: string | null } = await this.codex.request('thread/loaded/list', { cursor, limit: 100 });
      for (const threadId of page.data) {
        try {
          const { thread } = await this.codex.request<{ thread: Thread }>('thread/read', { threadId });
          loaded.set(thread.id, thread);
        } catch (error) { this.log(`Cannot inspect ${threadId}: ${error}`); }
      }
      cursor = page.nextCursor ?? null;
    } while (cursor);
    const result: Thread[] = [];
    for (const thread of [...loaded.values()]) {
      if (thread.ephemeral || !this.host.eligible(thread)) continue;
      try { if (await this.canDiscover(thread, loaded)) result.push(thread); }
      catch (error) { this.log(`Cannot inspect ancestry for ${thread.id}: ${error}`); }
    }
    return result;
  }
  private async canDiscover(thread: Thread, loaded: Map<string, Thread>): Promise<boolean> {
    const seen = new Set<string>();
    while (thread.parentThreadId && !isSwarmWorker(thread)) {
      if (seen.has(thread.id)) return false;
      seen.add(thread.id);
      const parentId = thread.parentThreadId;
      thread = loaded.get(parentId) ?? (await this.codex.request<{ thread: Thread }>('thread/read', { threadId: parentId })).thread;
      loaded.set(parentId, thread);
    }
    return !isSwarmWorker(thread) || Boolean(this.store.binding(thread.id));
  }
  async attach(threadId: string, ancestry = new Set<string>()): Promise<Binding> {
    if (threadId.includes('/') || this.config.harnesses?.codex?.enabled === false) throw Error('This session is unavailable through the Codex harness.');
    if (ancestry.has(threadId)) throw new Error('Cyclic Codex parent relationship');
    ancestry.add(threadId);
    const { thread } = await this.codex.request<{ thread: Thread }>('thread/read', { threadId });
    if (!this.host.eligible(thread)) throw new Error('This project is outside the configured projectRoots');
    if (thread.ephemeral) throw new Error('This Codex session is ephemeral. Linking requires a session with persistent turn history.');
    let binding = this.store.binding(threadId);
    if (!binding && isSwarmWorker(thread)) throw new Error('The launching board links this worker to its session thread');
    if (binding && !this.owns(binding)) throw Error('This session belongs to a different harness.');
    if (binding && !binding.parentThreadId) {
      await this.host.recoverChannel(binding.channelId);
      binding = this.store.binding(threadId)!;
    }
    if (!binding) {
      const parent = thread.parentThreadId ? await this.attach(thread.parentThreadId, ancestry) : undefined;
      const page = await this.codex.request<{ data: Turn[] }>('thread/turns/list', { threadId, limit: 1, itemsView: 'notLoaded', sortDirection: 'desc' });
      const active = page.data.find(t => t.status === 'inProgress');
      binding = await this.host.bindSession(this.id, { ...thread, name: thread.agentNickname || thread.name },
        { parent, initialTurnId: active?.id, checkpoint: page.data.find(t => t.status !== 'inProgress')?.id });
    }
    this.saveModelSettings(binding, thread.model, thread.reasoningEffort);
    await this.subscribe(binding);
    return binding;
  }
  async bindWorkerSession(thread: Thread, epoch: string): Promise<Binding> {
    if (this.config.harnesses?.codex?.enabled === false || thread.id.includes('/') || !isSwarmWorker(thread) || thread.ephemeral || thread.parentThreadId || !this.host.eligible(thread)) throw new Error('Worker cannot open a session thread in this bridge');
    if (!this.codex.connected || this.codex.epoch !== epoch) throw new Error('Worker connection changed before session binding');
    const binding = this.store.binding(thread.id) ?? await this.host.bindSession(this.id, { ...thread, name: thread.agentNickname || thread.name });
    if (this.codex.connected && this.codex.epoch === epoch) this.subscribed.add(thread.id);
    return binding;
  }
  private async subscribe(binding: Binding): Promise<void> {
    if (this.subscribed.has(binding.threadId)) return;
    const epoch = this.codex.epoch;
    const worker = await this.host.resumeWorkerBinding?.(binding);
    const response = worker ? { thread: worker } :
      await this.codex.request<{ thread: Thread; model?: string; reasoningEffort?: string | null }>('thread/resume', { threadId: binding.threadId, excludeTurns: true });
    if (!this.codex.connected || this.codex.epoch !== epoch) throw Error('Codex reconnected while subscribing to the session.');
    this.saveModelSettings(binding, response.model ?? response.thread.model, response.reasoningEffort ?? response.thread.reasoningEffort);
    this.subscribed.add(binding.threadId);
  }
  private saveModelSettings(binding: Binding, model?: string | null, effort?: string | null): void {
    binding.model = model ?? null;
    binding.reasoningEffort = effort ?? null;
    this.store.saveBinding(binding);
  }
  async sync(): Promise<void> {
    if (this.stopped || !this.codex.connected || this.config.harnesses?.codex?.enabled === false) return;
    if (this.config.autoDiscover) for (const thread of await this.sessions()) {
      if (this.stopped || !this.codex.connected) break;
      try { await this.attach(thread.id); } catch (error) { this.log(`Attach ${thread.id}: ${error}`); }
    }
    for (const binding of this.store.bindings()) {
      // A sync cut short by a disconnect or a stop starts again from the next connection. Going on would only fail for every session.
      if (this.stopped || !this.codex.connected) break;
      if (!this.owns(binding) || !this.host.eligible(binding)) continue;
      try {
        // Codex refuses to resume a sub-agent whose parent is not loaded. Its history is still readable, so its cards are brought up to date.
        await this.subscribe(binding).catch(error => { if (!binding.parentThreadId) throw error; });
        await this.reconcile(binding);
        await this.plans.reoffer(binding);
        if (!binding.parentThreadId) await this.drain(binding);
      } catch (error) { this.log(`Sync ${binding.threadId}: ${error}`); }
      if (!binding.parentThreadId) {
        try { await this.goals.read(binding); }
        catch (error) { this.log(`Goal sync ${binding.threadId}: ${error}`); }
      }
    }
    void this.host.flush();
  }
  async reconcile(binding: Binding): Promise<void> {
    if (!this.owns(binding)) throw Error('This session does not belong to the Codex harness.');
    let turns: Turn[] = [];
    let cursor: string | null = null;
    let done = false;
    do {
      const page: { data: Turn[]; nextCursor?: string | null } = await this.codex.request('thread/turns/list', {
        threadId: binding.threadId, cursor, limit: 50, itemsView: 'full', sortDirection: 'desc' });
      for (const turn of page.data) {
        if (turn.id === binding.checkpoint) { done = true; break; }
        turns.push(turn);
        if (turn.id === binding.initialTurnId) { done = true; break; }
      }
      cursor = page.nextCursor ?? null;
    } while (cursor && !done);
    const reanchored = !done && Boolean(binding.checkpoint || binding.initialTurnId);
    if (reanchored) {
      // thread/revert can remove both anchors while retaining pre-attachment history.
      // Live turns, existing cards, and turns containing a known Discord input can be identified.
      binding.checkpoint = turns.find(turn => turn.status !== 'inProgress')?.id ?? null;
      binding.initialTurnId = turns.find(turn => turn.status === 'inProgress')?.id ?? null;
      turns = turns.filter(turn => turn.status === 'inProgress' || this.store.turnState(binding.threadId, turn.id) ||
        fullTurnItems(turn)?.some(item => item.type === 'userMessage' && item.clientId &&
          (this.store.hasInput(item.clientId, binding.threadId) || this.store.pendingSteer(item.clientId, binding.threadId, turn.id))));
    }
    let canAdvanceCheckpoint = !reanchored;
    for (const turn of turns.reverse()) {
      const snapshot = fullTurnItems(turn);
      for (const item of snapshot ?? []) {
        this.store.saveItem(binding.threadId, item);
        if (item.type === 'userMessage' && item.clientId) this.confirmInput(binding, item.clientId, turn.id);
      }
      this.refreshApprovals(binding);
      this.turns.reconcile(binding, turn);
      if (turn.status !== 'inProgress') {
        this.resolveTurnApprovals(binding, turn.id);
        if (!snapshot) canAdvanceCheckpoint = false;
        if (canAdvanceCheckpoint) binding.checkpoint = turn.id;
      }
    }
    this.store.saveBinding(binding);
  }
  private resolveTurnApprovals(binding: Binding, turnId: string): void {
    for (const approval of this.store.pendingApprovals()) {
      const packet: Packet = JSON.parse(approval.packet);
      if (approval.threadId === binding.threadId && packet.params?.turnId === turnId) this.finishApproval(approval.token, 'resolved');
    }
  }
  async notification(packet: Packet): Promise<void> {
    const p = packet.params ?? {};
    if (packet.method === 'serverRequest/resolved') {
      const approval = this.store.resolveApproval(this.codex.epoch, p.requestId);
      if (approval) this.finishApproval(approval.token, 'resolved');
      return;
    }
    if (packet.method === 'thread/started' && this.config.autoDiscover && !p.thread.ephemeral && this.host.eligible(p.thread)) {
      if (!isSwarmWorker(p.thread) && !this.store.binding(p.thread.id)) await this.attach(p.thread.id);
      return;
    }
    const binding = this.store.binding(p.threadId);
    if (!binding || !this.owns(binding) || !this.host.eligible(binding)) return;
    if (packet.method === 'thread/reverted') {
      await this.reconcile(binding);
    } else if (packet.method === 'thread/goal/updated' || packet.method === 'thread/goal/cleared') {
      // Read the authoritative snapshot: delayed notifications must not restore
      // a replaced goal or clear a newer one created in another client.
      if (!binding.parentThreadId) await this.goals.read(binding);
    } else if (packet.method === 'thread/tokenUsage/updated') {
      const usage = tokenUsageSnapshot(p.tokenUsage);
      if (usage) this.store.saveTokenUsage(binding.threadId, usage);
    } else if (packet.method === 'item/started' || packet.method === 'item/completed') {
      this.store.saveItem(binding.threadId, p.item);
      this.refreshApprovals(binding);
      if (p.item.type === 'userMessage' && p.item.clientId) this.confirmInput(binding, p.item.clientId, p.turnId);
      this.turns.item(binding, p.turnId, p.item, packet.method === 'item/completed');
    } else if (packet.method === 'turn/completed') {
      // Terminal evidence takes effect immediately, even when optional history hydration fails.
      this.turns.complete(binding, p.turn);
      await this.afterUsageLimit(binding, p.turn);
      this.resolveTurnApprovals(binding, p.turn.id);
      try { await this.reconcile(binding); }
      catch (error) { this.log(`Completion history ${binding.threadId}: ${error}`); }
      this.plans.offer(binding, p.turn);
      if (!binding.parentThreadId) {
        try { await this.drain(binding); }
        catch (error) { this.log(`Completion input drain ${binding.threadId}: ${error}`); }
      }
    } else if (packet.method === 'turn/started') {
      // The live read captures selected settings; it does not assert execution
      // identity. Later settings changes are only used for subsequent cards.
      try {
        const { thread } = await this.codex.request<{ thread: Thread }>('thread/read', { threadId: binding.threadId });
        this.saveModelSettings(binding, thread.model, thread.reasoningEffort);
      } catch (error) {
        this.saveModelSettings(binding, null, null);
        this.log(`Cannot read model settings for ${binding.threadId}: ${error}`);
      }
      this.turns.start(binding, p.turn);
      this.plans.supersede(binding);
      // Someone started other work in this session, here or in another client. The continuation no longer applies.
      const wait = this.waits.get(binding.threadId);
      if (wait?.phase === 'waiting') this.endWait(wait, 'New work in this session superseded the automatic continuation.');
    } else if (packet.method === 'thread/settings/updated') {
      this.saveModelSettings(binding, p.threadSettings?.model, p.threadSettings?.effort);
    } else if (packet.method === 'model/rerouted' && typeof p.turnId === 'string' && typeof p.toModel === 'string') {
      this.turns.rerouted(binding, p.turnId, p.toModel);
    } else if (packet.method === 'thread/name/updated' && typeof p.threadName === 'string') {
      binding.label = p.threadName; this.store.saveBinding(binding);
    }
  }
  async serverRequest(packet: Packet): Promise<void> {
    if (packet.method === 'execCommandApproval' || packet.method === 'applyPatchApproval')
      packet = { ...packet, params: { ...packet.params, threadId: packet.params?.conversationId } };
    // These callbacks belong to the client that provides the tool or account credentials.
    if (['account/chatgptAuthTokens/refresh', 'attestation/generate', 'item/tool/call'].includes(packet.method!)) return;
    const binding = this.store.binding(packet.params?.threadId);
    if (!binding || !this.owns(binding) || !this.host.eligible(binding)) return;
    if (this.host.workerApprovalStopped?.(binding.threadId, packet.params?.turnId)) return;
    packet = enrichApproval(packet, this.store.item(binding.threadId, packet.params!.itemId));
    const previous = this.store.resolveApproval(this.codex.epoch, packet.id);
    const approval = this.store.addApproval(this.codex.epoch, packet, binding.channelId);
    if (previous && previous.token !== approval.token) this.publishApproval(this.store.approval(previous.token)!);
    this.publishApproval(approval);
    if (packet.params?.turnId) this.turns.refresh(binding, packet.params.turnId, true);
    void this.host.flush();
  }
  private publishApproval(approval: Approval): void {
    publishApprovalCard(this.store, approval, this.store.binding(approval.threadId), approval.channel);
  }
  private refreshApprovals(binding: Binding): void {
    for (const a of this.store.pendingApprovals()) {
      if (a.state !== 'pending' || a.epoch !== this.codex.epoch || a.threadId !== binding.threadId) continue;
      const packet: Packet = JSON.parse(a.packet);
      const enriched = enrichApproval(packet, this.store.item(binding.threadId, packet.params!.itemId));
      if (this.store.updateApprovalPacket(a.token, enriched)) this.publishApproval(this.store.approval(a.token)!);
    }
  }
  private finishApproval(token: string, state: Exclude<ApprovalState, 'pending'>, decision?: DiscordDecision): boolean {
    if (!this.store.approvalState(token, state, decision)) return false;
    const approval = this.store.approval(token)!;
    const binding = this.store.binding(approval.threadId);
    this.store.revise(`approval:${token}`, approvalDelivery(approval, binding));
    const packet: Packet = JSON.parse(approval.packet);
    if (binding && packet.params?.turnId) this.turns.refresh(binding, packet.params.turnId);
    return true;
  }
  private expireApprovals(): void {
    for (const a of this.store.pendingApprovals()) if (this.owns(this.store.binding(a.threadId))) this.finishApproval(a.token, 'expired');
  }
  expireStoppedWorkerApprovals(threadId: string): void {
    for (const a of this.store.pendingApprovals()) {
      if (a.threadId === threadId && a.state === 'pending' && this.host.workerApprovalStopped?.(threadId, JSON.parse(a.packet).params?.turnId))
        this.finishApproval(a.token, 'expired');
    }
  }
  private async decide(a: Approval, response: ApprovalResponse): Promise<void> {
    const { action, answers, receipt: decision, privateReview } = response;
    const token = a.token;
    if (a.epoch !== this.codex.epoch || !this.codex.connected) throw new Error('This prompt is no longer active');
    const p: Packet = JSON.parse(a.packet);
    if (this.plans.owns(p)) return this.plans.decide(a, p, response);
    if (this.host.workerApprovalStopped?.(a.threadId, p.params?.turnId)) {
      this.finishApproval(token, 'expired');
      throw new Error('This worker no longer holds an active task');
    }
    if (privateReview === undefined) {
      if (!approvalActions(p).some(offered => offered === action)) throw new Error('This decision is not offered for this request');
      if (!approvalControls(a).some(offered => offered === action)) throw new Error('The full review has not been delivered here. Open the private review on the prompt card.');
    } else if (privateReview !== a.packet) throw Error('Codex updated this request. Open a fresh review.');
    const fallback = ['interrupt', 'unsupported'].includes(action) && privateReview !== undefined && reviewOptions(p).some(o => o.action === action);
    const result = fallback ? undefined : await reviewedResponse(p, action, answers);
    if (a.epoch !== this.codex.epoch || !this.codex.connected || this.store.approval(token)?.packet !== a.packet) throw Error('This prompt changed. Open a fresh review.');
    if (!this.finishApproval(token, 'submitted', decision)) throw new Error('This approval interaction was already handled');
    try {
      if (fallback && action === 'interrupt') await this.codex.request('turn/interrupt', { threadId: a.threadId, turnId: p.params!.turnId });
      else if (fallback) await this.codex.respond(p.id!, undefined, { code: -32601, message: 'Discord approver rejected an unsupported request.' });
      else await this.codex.respond(p.id!, result);
    }
    catch (error) {
      this.finishApproval(token, a.epoch === this.codex.epoch && this.codex.connected ? 'uncertain' : 'expired');
      throw error;
    }
  }
  private confirmInput(binding: Binding, id: string, turnId: string): void {
    if (!this.store.hasInput(id, binding.threadId)) {
      this.store.confirmSteer(id, binding, turnId);
      return;
    }
    this.store.db.transaction(() => {
      this.store.inputState(id, 'delivered');
      this.store.bindInputMediaTurn(id, turnId);
      this.store.revise(`uncertain:${id}`, inputNotice(id, 'Delivery of this message is confirmed. No need to resend it.'));
    })();
  }
  private async queuedInputs(threadId: string): Promise<{ id: string; clientUserMessageId: string }[]> {
    const queuedItems: { id: string; clientUserMessageId: string }[] = [];
    let cursor: string | null = null;
    do {
      const page: { data: typeof queuedItems; nextCursor?: string | null } = await this.codex.request('thread/queue/list', { threadId, cursor, limit: 100 });
      queuedItems.push(...page.data); cursor = page.nextCursor ?? null;
    } while (cursor);
    return queuedItems;
  }
  async drain(binding: Binding): Promise<void> {
    const wait = this.waits.get(binding.threadId);
    if (wait?.phase === 'waiting' && this.waits.hasNewerInput(wait)) this.endWait(wait, 'A newer message superseded the automatic continuation.');
    if (!this.codex.connected) return;
    const pending = this.store.readyInputs(binding.threadId);
    if (!pending.length) return;
    const { thread } = await this.codex.request<{ thread: Thread }>('thread/read', { threadId: binding.threadId });
    if (thread.canAcceptDirectInput === false) return;
    const queuedItems = await this.queuedInputs(binding.threadId);
    for (const input of pending) {
      const queued = queuedItems.find(q => q.clientUserMessageId === input.id);
      if (queued) this.store.inputState(input.id, 'queued', queued.id);
      else if (input.state === 'submitting' || input.state === 'unknown') {
        this.store.inputState(input.id, 'unknown');
        this.store.enqueue(`uncertain:${input.id}`, binding.channelId, inputNotice(input.id, 'Could not confirm delivery of this message. Check Codex history before resending it.'));
      } else if (input.state === 'new') {
        this.store.inputState(input.id, 'submitting');
        try {
          const response = await this.codex.request<{ queuedSubmission: { id: string } }>('thread/queue/add', {
            threadId: binding.threadId, clientUserMessageId: input.id,
            input: [{ type: 'text', text: input.text, text_elements: [] }, ...JSON.parse(input.images)] });
          this.store.inputState(input.id, 'queued', response.queuedSubmission.id);
        } catch (error) { this.store.inputState(input.id, 'unknown'); this.log(`Input ${input.id}: ${error}`); }
      }
      // An acknowledged queue entry can disappear before its userMessage arrives.
      // Keep that acceptance; only history or an item event confirms consumption.
    }
    // queue/add can immediately wake another client. Refresh both snapshots before
    // starting a remaining entry; never start an ID from the pre-submission snapshot.
    const remaining = await this.queuedInputs(binding.threadId);
    const { thread: current } = await this.codex.request<{ thread: Thread }>('thread/read', { threadId: binding.threadId });
    if (current.status.type === 'idle') {
      const first = this.store.readyInputs(binding.threadId).find(i => i.state === 'queued' && remaining.some(q => q.id === i.queueId));
      if (first) {
        try {
          const response = await this.codex.request<{ turn: { id: string } }>('thread/queue/start', { threadId: binding.threadId, queuedSubmissionId: first.queueId });
          this.confirmInput(binding, first.id, response.turn.id);
        }
        catch (error) {
          // Another client may still win between the fresh snapshots and this RPC.
          if (this.codex.connected) await this.reconcile(binding);
          if (this.store.input(first.id)?.state !== 'delivered') this.log(`Queue start ${first.id}: ${error}`);
        }
      }
    }
  }
  private get continues(): boolean { return this.config.harnesses?.codex?.autoContinueAtUsageLimit === true; }
  private continuationKey(wait: UsageContinuation): string { return 'usage-continuation:' + wait.token; }
  private endWait(wait: UsageContinuation, text: string): void {
    this.store.db.transaction(() => {
      this.waits.forget(wait);
      this.store.revise(this.continuationKey(wait), message(text));
    })();
    void this.host.flush();
  }
  cancelContinuation(binding: Binding, token: string): void {
    const wait = this.waits.get(binding.threadId);
    if (!wait || wait.phase !== 'waiting' || wait.token !== token || !this.owns(binding)) throw Error('This automatic continuation is no longer pending.');
    this.endWait(wait, 'Automatic continuation cancelled.');
  }
  /**
   * A turn that failed on the usage limit is continued when the exhausted allowance resets, up to
   * three times in a row. The wait ends instead when anything else happens in the session first.
   */
  private async afterUsageLimit(binding: Binding, turn: Turn): Promise<void> {
    const prior = this.waits.get(binding.threadId);
    // The turn that follows a dispatched continuation settles it, whatever its outcome.
    if (prior?.phase === 'dispatched') this.endWait(prior, turn.status === 'completed' ? 'Continued after the usage limit reset.' : 'The continued turn ended as ' + turn.status + '.');
    if (!this.continues || binding.parentThreadId || turn.status !== 'failed' || turn.error?.codexErrorInfo !== 'usageLimitExceeded') return;
    const attempt = prior?.phase === 'dispatched' ? prior.attempt + 1 : 1;
    const notice = (text: string) => this.store.enqueue('usage-limit:' + binding.threadId + ':' + turn.id, binding.channelId, message(text));
    if (attempt > maxUsageContinuations) return void notice('Usage limit reached after three automatic continuations. Send a message to continue.');
    const epoch = this.codex.epoch;
    let resetsAt: number | undefined;
    try {
      const { thread } = await this.codex.request<{ thread: Thread }>('thread/read', { threadId: binding.threadId });
      // The swarm decides what happens to a worker whose turn failed.
      if (isSwarmWorker(thread)) return;
      const { rateLimits } = await this.codex.request<AccountRateLimits>('account/rateLimits/read', { excludeResetCreditDetails: true });
      // Every exhausted window has to reset before the turn can run again.
      const resets = [rateLimits?.primary, rateLimits?.secondary].flatMap(w => w && w.usedPercent >= 100 && typeof w.resetsAt === 'number' ? [w.resetsAt * 1000] : []);
      if (resets.length) resetsAt = Math.max(...resets);
    } catch (error) { this.log(`Usage limit reset for ${binding.threadId}: ${error}`); }
    if (!this.codex.connected || this.codex.epoch !== epoch) return;
    // Discord messages newer than this one supersede the continuation.
    const cursor = this.store.db.query<{ id: string }, [string]>('SELECT id FROM inputs WHERE threadId = ? ORDER BY length(id) DESC, id DESC LIMIT 1').get(binding.threadId)?.id ?? '0';
    const wait = resetsAt === undefined ? undefined : this.waits.schedule(binding, turn.id, cursor, resetsAt, attempt);
    if (!wait) return void notice('Usage limit reached. No automatic continuation is scheduled. Send a message to continue.');
    this.store.enqueue(this.continuationKey(wait), binding.channelId, message(
      `Usage limit reached. Continuing automatically <t:${Math.ceil(wait.resetsAt / 1000)}:R> (attempt ${wait.attempt} of ${maxUsageContinuations}).`,
      undefined, [{ id: 'dx:cancel-continue:' + wait.token, label: 'Cancel', style: 'secondary' }]));
    void this.host.flush();
  }
  private async continueAtReset(wait: UsageContinuation): Promise<void> {
    if (this.stopped) return;
    await this.host.serial(async () => {
      const current = this.waits.get(wait.threadId);
      if (this.stopped || current?.token !== wait.token || current.phase !== 'waiting') return;
      const binding = this.store.binding(wait.threadId);
      if (!binding || !this.owns(binding) || !this.host.eligible(binding) || binding.channelId !== wait.channelId || binding.cwd !== wait.cwd) return this.waits.forget(wait);
      if (!this.continues) return this.endWait(wait, 'Automatic continuation was turned off.');
      if (!this.codex.connected) return this.endWait(wait, 'Codex was not connected at the reset time. Send a message to continue.');
      if (this.waits.hasNewerInput(wait)) return this.endWait(wait, 'A newer message superseded the automatic continuation.');
      const epoch = this.codex.epoch;
      let dispatched = false;
      try {
        // Continue only the turn that hit the limit, and only if nothing has run since, in any client.
        const page = await this.codex.request<{ data: Turn[] }>('thread/turns/list', { threadId: wait.threadId, limit: 1, itemsView: 'notLoaded', sortDirection: 'desc' });
        const { thread } = await this.codex.request<{ thread: Thread }>('thread/read', { threadId: wait.threadId });
        if (!this.codex.connected || this.codex.epoch !== epoch) return this.endWait(wait, 'Codex reconnected at the reset time. Send a message to continue.');
        if (page.data[0]?.id !== wait.inputId || thread.status.type !== 'idle' || thread.canAcceptDirectInput === false || this.waits.hasNewerInput(wait))
          return this.endWait(wait, 'New work in this session superseded the automatic continuation.');
        if (!this.waits.claim(wait)) return;
        dispatched = true;
        const id = 'continue-' + wait.token;
        const queued = await this.codex.request<{ queuedSubmission: { id: string } }>('thread/queue/add', { threadId: wait.threadId, clientUserMessageId: id,
          input: [{ type: 'text', text: 'Continue the interrupted task from where you left off.', text_elements: [] }] });
        // Codex starts a queued submission itself when the session is idle. Start it only if it is still waiting.
        if ((await this.queuedInputs(wait.threadId)).some(q => q.id === queued.queuedSubmission.id)) {
          try { await this.codex.request('thread/queue/start', { threadId: wait.threadId, queuedSubmissionId: queued.queuedSubmission.id }); }
          // Accepted into the queue, so it runs either way: Codex or another client started it first.
          catch (error) { if (!(error instanceof RpcError)) throw error; }
        }
        this.store.revise(this.continuationKey(wait), message('Reset reached. Continuing the interrupted task.'));
        void this.host.flush();
      } catch (error) {
        this.log(`Usage continuation ${wait.threadId}: ${error}`);
        // A refusal is certain. Anything else after dispatch may have reached Codex, so it is never sent again.
        if (!dispatched || error instanceof RpcError) this.endWait(wait, 'Codex could not continue the interrupted task. Send a message to continue.');
        else this.endWait(wait, 'Diswarm lost contact after dispatching the continuation. Codex may already have acted. Check the session before continuing.');
      }
    });
  }
  private async control(binding: Binding, action: 'steer' | 'stop', request: TurnControl): Promise<SteerStatus> {
    const { actor: userId, text, name, interactionId, responseId } = request;
    if (action === 'steer') {
      const prior = this.store.steerStatus(interactionId);
      if (prior) return prior;
    }
    const page = await this.codex.request<{ data: Turn[] }>('thread/turns/list', { threadId: binding.threadId, limit: 1, itemsView: 'notLoaded', sortDirection: 'desc' });
    const turn = page.data.find(t => t.status === 'inProgress');
    if (!turn) throw new Error('This session has no active turn');
    if (action === 'stop') {
      await this.codex.request('turn/interrupt', { threadId: binding.threadId, turnId: turn.id });
      return 'Accepted';
    }
    if (!text?.trim()) throw new Error('Steering needs a message');
    if (!responseId) throw new Error('Missing Discord interaction response');
    if (!this.store.beginSteer(interactionId, binding, turn.id, responseId)) {
      return this.store.steerStatus(interactionId)!;
    }
    try {
      return await this.sendRecordedSteer(binding, turn.id, text, userId, name, interactionId);
    } catch (error) {
      if (error instanceof RpcError) this.store.rejectSteer(interactionId);
      throw error;
    }
  }
  // Both entry points persist the intended turn before dispatch. A transport error leaves the request open for echo recovery.
  async sendRecordedSteer(binding: Binding, turnId: string, text: string, userId: string, name: string, interactionId: string): Promise<SteerStatus> {
    if (!this.owns(binding)) throw Error('This session does not belong to the Codex harness.');
    try {
      const receipt = await this.codex.request<{ turnId: string }>('turn/steer', { threadId: binding.threadId, expectedTurnId: turnId, clientUserMessageId: interactionId,
        input: [{ type: 'text', text: `[Discord: ${name}; user ID: ${userId}]\n${text}`, text_elements: [] }] });
      if (receipt?.turnId !== turnId) throw new Error('Unexpected steering receipt');
    } catch (error) {
      if (error instanceof RpcError) throw error;
      // A matching userMessage can still confirm acceptance after a lost RPC response.
      this.log(`Steering confirmation ${interactionId}: ${error}`);
      return 'Unconfirmed';
    }
    this.store.confirmSteer(interactionId, binding, turnId);
    return 'Accepted';
  }
}
