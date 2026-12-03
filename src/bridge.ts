import { relative, isAbsolute, basename } from 'node:path';
import type { Config } from './config.js';
import { RpcError } from './codex.js';
import { InactiveBoardPost, invalidDelivery, MissingMessageError, MissingThreadError } from './chat.js';
import { Artifacts } from './artifacts.js';
import { Store, type Approval, type ApprovalState, type DiscordDecision, type InputState, type SteerStatus } from './store.js';
import { approvalActions, approvalControls, enrichApproval } from './approvals.js';
import { prepareUploads } from './uploads.js';
import { approvalDelivery, deliveryNonce, message, sessionCard } from './render.js';
import { fullTurnItems, TurnCards } from './turns.js';
import { tokenUsageSnapshot, usageCard } from './usage.js';
import { Goals, type GoalAction, type GoalInput } from './goals.js';
import { Models, type ModelAction } from './models.js';
import { isSwarmWorker } from './swarm-provider.js';
import type { AccountRateLimits, Binding, ChatPort, CodexPort, Delivery, InputImage, Packet, Thread, Turn } from './types.js';

export class Bridge {
  workerApprovalStopped?: (threadId: string, turnId?: string) => boolean;
  private chain: Promise<unknown> = Promise.resolve();
  private activeFlush?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private deliveryTimer?: ReturnType<typeof setInterval>;
  private syncPending = false;
  private subscribed = new Set<string>();
  private stopped = false;
  private listeners: { event: string; listener: (...args: any[]) => void }[] = [];
  private turns: TurnCards;
  private goals: Goals;
  private models: Models;
  private artifacts: Artifacts;

  constructor(readonly config: Config, readonly codex: CodexPort, readonly store: Store,
    private chat: ChatPort, private log: (text: string) => void = console.error) {
    this.turns = new TurnCards(store); this.goals = new Goals(store, codex);
    this.models = new Models(codex, thread => this.eligible(thread));
    this.artifacts = new Artifacts(store, config.artifacts);
  }

  // Codex notifications and human submissions share one ordering boundary.
  serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.chain.then(work);
    this.chain = result.catch(error => this.log(String(error)));
    return result;
  }
  start(): void {
    this.expireApprovals();
    this.invalidateGoals();
    for (const input of this.store.pendingInputs()) if (input.state === 'submitting') this.store.inputState(input.id, 'unknown');
    this.listen('ready', () => { this.scheduleSync(); });
    this.listen('disconnected', () => { this.subscribed.clear(); this.expireApprovals(); this.invalidateGoals(); });
    this.listen('notification', (packet: Packet) => {
      const epoch = this.codex.epoch;
      void this.serial(() => epoch === this.codex.epoch ? this.notification(packet) : Promise.resolve());
    });
    this.listen('serverRequest', (packet: Packet) => {
      const epoch = this.codex.epoch;
      void this.serial(() => epoch === this.codex.epoch && this.codex.connected ? this.serverRequest(packet) : Promise.resolve());
    });
    this.timer = setInterval(() => { this.scheduleSync(); }, 15_000);
    this.deliveryTimer = setInterval(() => { void this.flush(); }, 1000);
    if (this.codex.connected) this.scheduleSync();
  }
  private scheduleSync(): void {
    if (this.stopped || this.syncPending) return;
    this.syncPending = true;
    void this.serial(async () => {
      try { await this.sync(); }
      finally { this.syncPending = false; }
    });
  }
  private listen(event: string, listener: (...args: any[]) => void): void {
    this.listeners.push({ event, listener }); this.codex.on(event, listener);
  }
  async stop(): Promise<void> {
    this.stopped = true; clearInterval(this.timer); clearInterval(this.deliveryTimer);
    for (const { event, listener } of this.listeners) this.codex.off(event, listener);
    this.listeners = [];
    await this.chain;
    await this.activeFlush;
  }
  eligible(thread: Pick<Thread, 'cwd'>): boolean {
    return !this.config.projectRoots.length || this.config.projectRoots.some(root => {
      const path = relative(root, thread.cwd);
      return path === '' || (path !== '..' && !path.startsWith('../') && !isAbsolute(path));
    });
  }
  private invalidateGoals(): void {
    for (const binding of this.store.bindings()) {
      if (!binding.parentThreadId && this.eligible(binding)) this.goals.unavailable(binding);
    }
  }
  private goalBinding(channelId: string, userId: string, threadId?: string): Binding {
    if (!this.config.allowedUserIds.includes(userId)) throw new Error('You are not configured to control Codex');
    const binding = this.requireBinding(channelId);
    if (threadId && threadId !== binding.threadId) throw new Error('This goal control belongs to a different session');
    return binding;
  }
  async showGoal(channelId: string, userId: string, isRecent?: (id: string) => Promise<boolean>): Promise<void> {
    const binding = this.goalBinding(channelId, userId);
    const state = await this.goals.read(binding, true);
    if (!isRecent || !state?.deliveryKey || !state.goal || state.goal.status === 'complete' || state.move) return;
    const messageId = this.store.messageId(state.deliveryKey);
    if (!messageId) return;
    try {
      if (await isRecent(messageId)) return;
    } catch (error) {
      this.log(`Could not check recent goal messages in ${channelId}: ${error}`);
      return;
    }
    this.goals.bringForward(binding, state.deliveryKey);
  }
  goalForm(channelId: string, userId: string, threadId: string, version: string, action: 'create' | 'budget') {
    return this.goals.form(this.goalBinding(channelId, userId, threadId), version, action);
  }
  async goalAction(channelId: string, userId: string, threadId: string, version: string, action: GoalAction, input?: GoalInput): Promise<string> {
    return this.goals.act(this.goalBinding(channelId, userId, threadId), version, action, input);
  }
  private modelBinding(channelId: string, userId: string): Binding {
    if (this.stopped) throw new Error('Diswarm is shutting down. Try again after it reconnects.');
    if (!this.config.allowedUserIds.includes(userId)) throw new Error('You are not configured to control Codex');
    return this.requireBinding(channelId);
  }
  async modelPicker(channelId: string, userId: string) {
    return this.models.open(this.modelBinding(channelId, userId), userId);
  }
  async modelAction(channelId: string, userId: string, token: string, revision: number, action: ModelAction, value?: string) {
    const work = async () => {
      const binding = this.modelBinding(channelId, userId);
      const picker = await this.models.act(binding, userId, token, revision, action, value);
      if (action === 'apply') {
        this.saveModelSettings(this.store.binding(binding.threadId)!, picker.current.model, picker.current.effort);
      }
      return picker;
    };
    return action === 'apply' ? this.serial(work) : work();
  }
  async usage(channelId: string, userId: string): Promise<Delivery> {
    if (!this.config.allowedUserIds.includes(userId)) throw new Error('You are not configured to control this bot');
    const binding = this.store.byChannel(channelId);
    if (channelId !== this.config.channelId && !binding) throw new Error('Use the configured Codex channel or a linked thread');
    if (binding && !this.eligible(binding)) throw new Error('This project is outside the configured projectRoots');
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
    return usageCard(limits, session, unavailable);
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
      if (thread.ephemeral || !this.eligible(thread)) continue;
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
    if (ancestry.has(threadId)) throw new Error('Cyclic Codex parent relationship');
    ancestry.add(threadId);
    const { thread } = await this.codex.request<{ thread: Thread }>('thread/read', { threadId });
    if (!this.eligible(thread)) throw new Error('This project is outside the configured projectRoots');
    if (thread.ephemeral) throw new Error('This Codex session is ephemeral. Linking requires a session with persistent turn history.');
    let binding = this.store.binding(threadId);
    if (!binding && isSwarmWorker(thread)) throw new Error('The launching board links this worker to its session thread');
    if (binding && !binding.parentThreadId) {
      await this.recoverChannel(binding.channelId);
      binding = this.store.binding(threadId)!;
    }
    if (!binding) {
      const parent = thread.parentThreadId ? await this.attach(thread.parentThreadId, ancestry) : undefined;
      const page = await this.codex.request<{ data: Turn[] }>('thread/turns/list', { threadId, limit: 1, itemsView: 'notLoaded', sortDirection: 'desc' });
      const active = page.data.find(t => t.status === 'inProgress');
      binding = await this.createBinding(thread, parent?.channelId, active?.id, page.data.find(t => t.status !== 'inProgress')?.id);
    }
    this.saveModelSettings(binding, thread.model, thread.reasoningEffort);
    await this.subscribe(binding);
    return binding;
  }
  private async createBinding(thread: Thread, parentChannel?: string, active?: string, checkpoint?: string): Promise<Binding> {
    const channelId = parentChannel ?? await this.chat.createThread(thread);
    const binding = { threadId: thread.id, channelId, parentThreadId: thread.parentThreadId ?? null,
      label: thread.agentNickname || thread.name || basename(thread.cwd) || 'Codex', cwd: thread.cwd,
      initialTurnId: active ?? null, checkpoint: checkpoint ?? null };
    this.store.saveBinding(binding);
    this.store.enqueue(`attached:${thread.id}`, channelId, sessionCard(binding));
    return binding;
  }
  async bindWorkerSession(thread: Thread, epoch: string): Promise<Binding> {
    if (!isSwarmWorker(thread) || thread.ephemeral || thread.parentThreadId || !this.eligible(thread)) throw new Error('Worker cannot open a session thread in this bridge');
    if (!this.codex.connected || this.codex.epoch !== epoch) throw new Error('Worker connection changed before session binding');
    const binding = this.store.binding(thread.id) ?? await this.createBinding(thread);
    if (this.codex.connected && this.codex.epoch === epoch) this.subscribed.add(thread.id);
    return binding;
  }
  /** Run on the bridge's serial queue, so input, controls, and all agents move together. */
  async recoverChannel(channelId: string): Promise<void> {
    const binding = this.store.byChannel(channelId);
    if (this.stopped || !binding || !this.eligible(binding)) return;
    try { await this.chat.checkThread(channelId); return; }
    catch (error) { if (!(error instanceof MissingThreadError) || error.channelId !== channelId) throw error; }
    const replacement = await this.chat.createThread({ id: binding.threadId, name: binding.label, cwd: binding.cwd }, channelId);
    this.store.replaceChannel(channelId, replacement);
    this.log(`Recreated Discord thread ${channelId} as ${replacement} for ${binding.threadId}`);
  }
  private async subscribe(binding: Binding): Promise<void> {
    if (this.subscribed.has(binding.threadId)) return;
    const response = await this.codex.request<{ thread: Thread; model?: string; reasoningEffort?: string | null }>('thread/resume', { threadId: binding.threadId, excludeTurns: true });
    this.saveModelSettings(binding, response.model ?? response.thread.model, response.reasoningEffort ?? response.thread.reasoningEffort);
    this.subscribed.add(binding.threadId);
  }
  private saveModelSettings(binding: Binding, model?: string | null, effort?: string | null): void {
    binding.model = model ?? null;
    binding.reasoningEffort = effort ?? null;
    this.store.saveBinding(binding);
  }
  async sync(): Promise<void> {
    if (this.stopped || !this.codex.connected) return;
    if (this.config.autoDiscover) for (const thread of await this.sessions()) {
      try { await this.attach(thread.id); } catch (error) { this.log(`Attach ${thread.id}: ${error}`); }
    }
    for (const binding of this.store.bindings()) {
      if (!this.eligible(binding)) continue;
      try {
        await this.subscribe(binding);
        await this.reconcile(binding);
        if (!binding.parentThreadId) await this.drainInputs(binding);
      } catch (error) { this.log(`Sync ${binding.threadId}: ${error}`); }
      if (!binding.parentThreadId) {
        try { await this.goals.read(binding); }
        catch (error) { this.log(`Goal sync ${binding.threadId}: ${error}`); }
      }
    }
    void this.flush();
  }
  async reconcile(binding: Binding): Promise<void> {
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
    if (packet.method === 'thread/started' && this.config.autoDiscover && !p.thread.ephemeral && this.eligible(p.thread)) {
      if (!isSwarmWorker(p.thread) && !this.store.binding(p.thread.id)) await this.attach(p.thread.id);
      return;
    }
    const binding = this.store.binding(p.threadId);
    if (!binding || !this.eligible(binding)) return;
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
      this.resolveTurnApprovals(binding, p.turn.id);
      try { await this.reconcile(binding); }
      catch (error) { this.log(`Completion history ${binding.threadId}: ${error}`); }
      if (!binding.parentThreadId) {
        try { await this.drainInputs(binding); }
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
    } else if (packet.method === 'thread/settings/updated') {
      this.saveModelSettings(binding, p.threadSettings?.model, p.threadSettings?.effort);
    } else if (packet.method === 'model/rerouted' && typeof p.turnId === 'string' && typeof p.toModel === 'string') {
      this.turns.rerouted(binding, p.turnId, p.toModel);
    } else if (packet.method === 'thread/name/updated' && typeof p.threadName === 'string') {
      binding.label = p.threadName; this.store.saveBinding(binding);
    }
  }
  async serverRequest(packet: Packet): Promise<void> {
    const binding = this.store.binding(packet.params?.threadId);
    if (!binding || !this.eligible(binding)) return;
    if (this.workerApprovalStopped?.(binding.threadId, packet.params?.turnId)) return;
    packet = enrichApproval(packet, this.store.item(binding.threadId, packet.params!.itemId));
    const approval = this.store.addApproval(this.codex.epoch, packet, binding.channelId);
    this.publishApproval(approval);
    if (packet.params?.turnId) this.turns.refresh(binding, packet.params.turnId, true);
    void this.flush();
  }
  private publishApproval(approval: Approval): void {
    const delivery = approvalDelivery(approval, this.store.binding(approval.threadId));
    this.store.enqueue(`approval:${approval.token}`, approval.channel, delivery);
    this.store.revise(`approval:${approval.token}`, delivery);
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
  private expireApprovals(): void { for (const a of this.store.pendingApprovals()) this.finishApproval(a.token, 'expired'); }
  expireStoppedWorkerApprovals(threadId: string): void {
    for (const a of this.store.pendingApprovals()) {
      if (a.threadId === threadId && a.state === 'pending' && this.workerApprovalStopped?.(threadId, JSON.parse(a.packet).params?.turnId))
        this.finishApproval(a.token, 'expired');
    }
  }
  async decide(token: string, action: string, channelId: string, userId: string, answers?: Record<string, string>, interactionId?: string): Promise<void> {
    if (!this.config.approverUserIds.includes(userId)) throw new Error('You are not configured as an approver');
    const a = this.store.approval(token);
    if (!a || a.channel !== channelId || a.state !== 'pending' || a.epoch !== this.codex.epoch || !this.codex.connected) throw new Error('This prompt is no longer active');
    this.requireBinding(channelId);
    const p: Packet = JSON.parse(a.packet);
    if (this.workerApprovalStopped?.(a.threadId, p.params?.turnId)) {
      this.finishApproval(token, 'expired');
      throw new Error('This worker no longer holds an active task');
    }
    if (!approvalActions(p).some(offered => offered === action)) throw new Error('This decision is not offered for this request');
    if (!approvalControls(a).some(offered => offered === action)) throw new Error('The full review has not been delivered here. The prompt card explains the delivery status; approval will be available when the details arrive.');
    let result: unknown;
    if (action === 'answer') {
      const values: Record<string, { answers: string[] }> = {};
      for (const q of p.params!.questions) {
        if (!answers?.[q.id]?.trim()) throw new Error('Every question needs an answer');
        values[q.id] = { answers: [answers[q.id]!] };
      }
      result = { answers: values };
    } else if (p.method === 'item/permissions/requestApproval') {
      const permissions = action === 'accept' ? Object.fromEntries(Object.entries(p.params!.permissions).filter(([, v]) => v !== null)) : {};
      result = { permissions, scope: 'turn' };
    } else result = { decision: action };
    const decision = interactionId ? { interaction: interactionId, actor: userId, action } : undefined;
    if (!this.finishApproval(token, 'submitted', decision)) throw new Error('This approval interaction was already handled');
    try { await this.codex.respond(p.id!, result); }
    catch (error) {
      this.finishApproval(token, a.epoch === this.codex.epoch && this.codex.connected ? 'uncertain' : 'expired');
      throw error;
    }
  }
  async submit(channelId: string, id: string, userId: string, name: string, text: string, images: InputImage[] = [], mediaNotice?: Delivery): Promise<InputState | 'duplicate'> {
    if (!this.config.allowedUserIds.includes(userId)) throw new Error('You are not configured to send messages to Codex');
    const binding = this.requireBinding(channelId);
    if (!text.trim() && !images.length) throw new Error('The message is empty');
    const added = this.store.db.transaction(() => {
      if (!this.store.addInput(id, binding.threadId, `[Discord: ${name.replace(/[\r\n]/g, ' ')}; user ID: ${userId}]\n${text}`, images)) return false;
      const key = `input-media-retry:${id}`;
      if (mediaNotice) this.store.enqueue(key, channelId, mediaNotice);
      this.store.revise(key, mediaNotice ?? { content: 'The message is saved for Codex.', card: { title: 'Message received' } });
      return true;
    })();
    if (!added) return 'duplicate';
    try { await this.drainInputs(binding); }
    catch (error) { this.log(`Submission saved for reconnect: ${error}`); }
    return this.store.input(id)!.state;
  }
  private confirmInput(binding: Binding, id: string, turnId: string): void {
    if (!this.store.hasInput(id, binding.threadId)) {
      this.store.confirmSteer(id, binding, turnId);
      return;
    }
    this.store.db.transaction(() => {
      this.store.inputState(id, 'delivered');
      this.store.bindInputMediaTurn(id, turnId);
      this.store.revise(`uncertain:${id}`, message(`Delivery confirmed for Discord message ${id}. No need to resend it.`));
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
  private async drainInputs(binding: Binding): Promise<void> {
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
        this.store.enqueue(`uncertain:${input.id}`, binding.channelId, message(`Could not confirm delivery of Discord message ${input.id}. Check Codex history before resending it.`));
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
  async control(channelId: string, action: 'steer' | 'stop', text: string | undefined, userId: string, name: string, interactionId: string, responseId?: string): Promise<SteerStatus> {
    if (!userId || !this.config.allowedUserIds.includes(userId)) throw new Error('You are not configured to control Codex');
    const binding = this.requireBinding(channelId);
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
  private requireBinding(channelId: string): Binding {
    const binding = this.store.byChannel(channelId);
    if (!binding) throw new Error('Use this command inside a linked Discord thread');
    if (!this.eligible(binding)) throw new Error('This project is outside the configured projectRoots');
    return binding;
  }
  flush(): Promise<void> {
    if (this.activeFlush) return this.activeFlush;
    if (this.stopped) return Promise.resolve();
    this.activeFlush = this.flushBatch().finally(() => { this.activeFlush = undefined; });
    return this.activeFlush;
  }
  private async flushBatch(): Promise<void> {
    const failedChannels = new Set<string>();
    for (const row of this.store.outgoing()) {
      if (failedChannels.has(row.channel) || !this.store.currentDelivery(row)) continue;
      try {
        const source: Delivery = JSON.parse(row.payload);
        let delivery: Delivery;
        try { delivery = source.artifactRequest ? await this.artifacts.prepare(row.key, source) : source; }
        catch (error) {
          this.log(`Attachment preparation failed: ${error}`);
          delivery = { ...source, artifactNotes: ['Referenced files could not be prepared.'] };
        }
        if (delivery.approvalReview) delivery = prepareUploads(delivery, [], this.config.artifacts).delivery;
        if (!this.store.currentDelivery(row)) continue;
        if (row.message) {
          const receipt = await this.chat.edit(row.channel, row.message, delivery);
          this.store.delivered(row, row.message, receipt?.approvalReview ?? delivery.approvalReview, receipt?.retryAttachments);
        }
        else {
          const nonceKey = delivery.boardTask?.scopedNonce ? JSON.stringify([row.key,row.channel,delivery.boardTask.id,row.generation]) :
            row.generation ? `${row.key}:${row.channel}:${row.generation}` : row.key;
          const nonce = deliveryNonce(nonceKey);
          const firstSendRevision = this.store.beginSend(row);
          if (firstSendRevision === undefined) continue;
          const sent = await this.chat.send(row.channel, delivery, nonce, firstSendRevision !== row.revision, row.firstSendRevision != null);
          if (typeof sent !== 'string' && sent.needsEdit) {
            this.store.rememberMessage(row, sent.id);
            if (delivery.boardTask) this.chat.boardMessageDelivered?.(row.channel,sent.id);
            continue;
          }
          this.store.delivered(row, typeof sent === 'string' ? sent : sent.id,
            typeof sent === 'string' ? delivery.approvalReview : sent.approvalReview ?? delivery.approvalReview,
            typeof sent === 'string' ? false : sent.retryAttachments);
          if (delivery.boardTask) this.chat.boardMessageDelivered?.(row.channel,typeof sent==='string' ? sent : sent.id);
        }
      } catch (error) {
        if (error instanceof InactiveBoardPost) {
          this.store.blockDelivery(row, InactiveBoardPost.code);
          continue;
        }
        if (invalidDelivery(error)) {
          if (this.store.blockDelivery(row, String(error)) && !row.key.startsWith('delivery-warning:')) {
            const { boardTask,swarmRun } = JSON.parse(row.payload) as Delivery;
            if (swarmRun || boardTask?.decision || boardTask?.plan || boardTask?.assigned || boardTask?.publication || boardTask?.contributor?.correction) { this.log(`Discord board receipt delivery blocked (${row.key}): ${error}`); continue; }
            const warning = boardTask
              ? { content: `Discord rejected the card for task ${boardTask.id}. Its current state is available in /diswarm task list.`, boardTask }
              : message(row.key.startsWith('approval:')
                ? 'Discord could not display an approval request because it rejected the message format. The request is still waiting. Open this session in Codex on the host to review and respond. Other messages can still arrive here.'
                : 'Discord could not display a message because it rejected the message format. The full content is available in this session in Codex on the host. Other messages can still arrive here.');
            this.store.enqueue(`delivery-warning:${row.key}:${row.generation}:${row.revision}`, row.channel, warning);
          }
          this.log(`Discord delivery blocked (${row.key}): ${error}`);
          continue;
        }
        if (!row.partial) failedChannels.add(row.channel);
        if (error instanceof MissingMessageError && error.channelId === row.channel && error.messageId === row.message) {
          const delivery: Delivery=JSON.parse(row.payload);
          if (delivery.boardTask?.publication || delivery.boardTask?.contributor?.correction) this.store.blockDelivery(row,'The published Discord message was removed.');
          else this.store.recreateMessage(row);
        } else {
          this.store.retry(row);
          // Do not await the serial queue: callers may already hold it while flushing.
          if (error instanceof MissingThreadError && error.channelId === row.channel) {
            void this.serial(() => this.recoverChannel(row.channel)).catch(() => {});
          }
        }
        this.log(`Discord delivery failed: ${error}`);
      }
    }
  }
}
