import { shareInFlight } from './keyed-queue.js';
import { basename, relative, isAbsolute } from 'node:path';
import type { Config } from './config.js';
import { CodexSessions } from './codex-sessions.js';
import { ClaudeSdkSessions, claudeSdkPort } from './claude-sdk.js';
import { hostedPort } from './claude-host-port.js';
import { metaAnswers } from './claude-host-callbacks.js';
import { claudeHostSocket } from './claude-host-wire.js';
import { capability, sessionKey, SessionHarnesses, type ApprovalResponse } from './session-harness.js';
import { MissingThreadError } from './chat.js';
import { Artifacts } from './artifacts.js';
import type { Approval, InputState, SteerStatus, Store } from './store.js';
import { sessionCard } from './render.js';
import type { GoalAction, GoalInput, GoalReply } from './goals.js';
import type { ModelControl } from './models.js';
import { flushDeliveries } from './bridge-delivery.js';
import type { Binding, ChatPort, CodexPort, Delivery, InputImage, Thread, ThreadDescriptor } from './types.js';

export type BridgeOptions = { config: Config; codex: CodexPort; store: Store; chat: ChatPort; log?: (text: string) => void };
export type SessionHistory = { parent?: Binding; initialTurnId?: string; checkpoint?: string; channel?: string };
type Provider = ReturnType<SessionHarnesses['provider']>;
type GoalTarget = { channelId: string; userId: string; threadId: string; version: string };
export type GoalFormRequest = GoalTarget & { action: 'create' | 'budget' };
export type GoalActionRequest = GoalTarget & { action: GoalAction; input?: GoalInput; reply?: GoalReply };
export type ApprovalDecision = {
  token: string; action: string; channelId: string; userId: string;
  answers?: ApprovalResponse['answers']; interactionId?: string; privateReview?: string;
};
export type SessionInput = {
  channelId: string; id: string; userId: string; name: string; text: string;
  images?: InputImage[]; mediaNotice?: Delivery;
};
export type TurnControl = {
  channelId: string; action: 'steer' | 'stop'; text?: string; userId: string; name: string;
  interactionId: string; responseId?: string;
};

function newBinding({ key, id, thread, provider, parent, history, channelId }: {
  key: string; id: string; thread: ThreadDescriptor; provider: Provider; parent?: Binding; history: SessionHistory; channelId: string;
}): Binding {
  return { threadId: key, channelId, cwd: thread.cwd,
    label: thread.name || basename(thread.cwd) || provider.name, parentThreadId: parent?.threadId ?? null,
    initialTurnId: history.initialTurnId ?? null, checkpoint: history.checkpoint ?? null,
    harness: { id, nativeId: thread.id, name: provider.name, owner: provider.owner } };
}

export class Bridge {
  resumeWorkerBinding?: (binding: Binding) => Promise<Thread | undefined>;
  workerApprovalStopped?: (threadId: string, turnId?: string) => boolean;
  private chain: Promise<unknown> = Promise.resolve();
  private activeFlush?: Promise<void>;
  private readonly linking = new Map<string, Promise<Binding>>();
  private deliveryTimer?: ReturnType<typeof setInterval>;
  private stopped = false;
  readonly runtimes: SessionHarnesses;
  /** The Codex harness, for the worker launcher and for tests that feed it daemon events. */
  readonly codexSessions: CodexSessions;
  private readonly artifacts: Artifacts;

  readonly config: Config;
  readonly codex: CodexPort;
  readonly store: Store;
  private readonly chat: ChatPort;
  private readonly log: (text: string) => void;

  constructor({ config, codex, store, chat, log = console.error }: BridgeOptions) {
    this.config = config; this.codex = codex; this.store = store; this.chat = chat; this.log = log;
    this.runtimes = new SessionHarnesses(config.allowedUserIds, thread => this.eligible(thread), log);
    this.codexSessions = new CodexSessions({ config, codex, store, host: this, log });
    if (config.harnesses?.codex?.enabled !== false) this.runtimes.register(this.codexSessions);
    const sdk = config.harnesses?.claudeSdk;
    if (sdk) {
      const local = claudeSdkPort(sdk);
      this.runtimes.register(new ClaudeSdkSessions(this, sdk.host ? hostedPort(local, claudeHostSocket(config.stateDir), { answers: metaAnswers(store) }) : local, sdk, log));
    }
    this.artifacts = new Artifacts(store, config.artifacts);
  }

  serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.chain.then(work);
    this.chain = result.catch(error => this.log(String(error)));
    return result;
  }
  start(): void {
    if (this.stopped || this.deliveryTimer) return;
    this.runtimes.start();
    this.deliveryTimer = setInterval(() => { void this.flush(); }, 1000);
  }
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.deliveryTimer);
    try { this.runtimes.stop(); } finally {
      await this.chain;
      await Promise.allSettled(this.linking.values());
      await this.activeFlush;
      // What the sessions said on stopping goes out now, without the one-second pause between edits of a card.
      // Anything that fails stays queued for the next start.
      try {
        this.store.skipEditCooldowns();
        await this.flushBatch();
      } catch (error) { this.log(`Final delivery: ${String(error)}`); }
    }
  }
  eligible(thread: Pick<Thread, 'cwd'>): boolean {
    if (!isAbsolute(thread.cwd)) return false;
    return !this.config.projectRoots.length || this.config.projectRoots.some(root => {
      const path = relative(root, thread.cwd);
      return path === '' || (path !== '..' && !path.startsWith('../') && !isAbsolute(path));
    });
  }
  async bindSession(id: string, thread: ThreadDescriptor, history: SessionHistory = {}): Promise<Binding> {
    if (this.stopped) throw new Error('Diswarm is shutting down.');
    const provider = this.runtimes.provider(id);
    if (!this.eligible(thread)) throw new Error('This project is outside the configured projectRoots');
    const key = sessionKey(id, thread.id);
    const parent = this.parentBinding(history.parent, provider);
    const writer = this.linking.get(key);
    const existing = writer ? await writer : this.store.binding(key);
    if (existing) return this.rebind(existing, { thread, provider, parent });
    return shareInFlight(this.linking, key, async () => {
      const channelId = history.channel ?? parent?.channelId ?? await this.chat.createThread({ ...thread, id: key });
      if (this.stopped || this.runtimes.provider(id) !== provider) throw new Error('The harness changed while linking the session.');
      const binding = newBinding({ key, id, thread, provider, parent, history, channelId });
      this.store.db.transaction(() => {
        this.store.saveBinding(binding);
        this.store.enqueue('attached:' + key, channelId, sessionCard(binding, { steer: !!provider.steer, stop: !!provider.stopTurn }));
      })();
      return binding;
    });
  }
  private parentBinding(requested: Binding | undefined, provider: Provider) {
    if (!requested) return undefined;
    const parent = this.store.binding(requested.threadId);
    if (!parent || this.runtimes.enabled(parent) !== provider) throw new Error('The parent session belongs to a different harness.');
    return parent;
  }
  private async rebind(existing: Binding, { thread, provider, parent }: { thread: ThreadDescriptor; provider: Provider; parent?: Binding }) {
    if (this.runtimes.enabled(existing) !== provider || existing.cwd !== thread.cwd || existing.parentThreadId !== (parent?.threadId ?? null))
      {throw new Error('Session identity or project changed.');}
    if (!existing.parentThreadId) await this.recoverChannel(existing.channelId);
    return this.storedBinding(existing.threadId);
  }
  private storedBinding(threadId: string): Binding {
    const binding = this.store.binding(threadId);
    if (!binding) throw new Error('This session is no longer linked.');
    return binding;
  }

  private goalControls(channelId: string, userId: string, threadId?: string) {
    const binding = this.requireBinding(channelId);
    const goals = capability(this.runtimes.require(binding, userId), 'goals').goals;
    if (threadId && threadId !== binding.threadId) throw new Error('This goal control belongs to a different session');
    return { binding, goals };
  }
  async showGoal(channelId: string, userId: string, reply: GoalReply) {
    const { goals, binding } = this.goalControls(channelId, userId);
    await goals.show(binding, reply);
  }
  goalForm({ channelId, userId, threadId, version, action }: GoalFormRequest) {
    const { goals, binding } = this.goalControls(channelId, userId, threadId);
    return goals.form(binding, version, action);
  }
  async goalAction({ channelId, userId, threadId, version, action, input, reply }: GoalActionRequest) {
    const { goals, binding } = this.goalControls(channelId, userId, threadId);
    return goals.act(binding, { version, action, input, reply });
  }
  private modelControls(channelId: string, userId: string) {
    if (this.stopped) throw new Error('Diswarm is shutting down. Try again after it reconnects.');
    const binding = this.requireBinding(channelId);
    return { binding, models: capability(this.runtimes.require(binding, userId), 'models').models };
  }
  async modelPicker(channelId: string, userId: string) {
    const { models, binding } = this.modelControls(channelId, userId);
    return models.open(binding);
  }
  async modelAction(channelId: string, userId: string, control: ModelControl, value?: string) {
    const work = async () => {
      const { models, binding } = this.modelControls(channelId, userId);
      const picker = await models.act(binding, control, value);
      if (control.action === 'apply') this.store.saveBinding({ ...this.storedBinding(binding.threadId), model: picker.current.model, reasoningEffort: picker.current.effort });
      return picker;
    };
    return control.action === 'apply' ? this.serial(work) : work();
  }
  async usage(channelId: string, userId: string) {
    if (!this.config.allowedUserIds.includes(userId)) throw new Error('You are not configured to control this bot');
    if (channelId === this.config.channelId) return this.runtimes.accountUsage(userId);
    const binding = this.requireBinding(channelId);
    return capability(this.runtimes.require(binding, userId), 'usage').usage(binding);
  }

  availableSessions(actor: string) { return this.runtimes.list(actor); }
  linkSession(id: string, actor: string) { return this.runtimes.link(id, actor); }

  /** Run on the bridge's serial queue, so input, controls, and all agents move together. */
  async recoverChannel(channelId: string): Promise<void> {
    const binding = this.store.byChannel(channelId);
    if (this.stopped || !binding || !this.eligible(binding) || !this.runtimes.enabled(binding)) return;
    try { await this.chat.checkThread(channelId); return; }
    catch (error) { if (!(error instanceof MissingThreadError) || error.channelId !== channelId) throw error; }
    const replacement = await this.chat.createThread({ id: binding.threadId, name: binding.label, cwd: binding.cwd }, channelId);
    this.store.replaceChannel(channelId, replacement);
    this.log(`Recreated Discord thread ${channelId} as ${replacement} for ${binding.threadId}`);
  }
  approvalActive(binding: Binding, approval: Approval, actor: string): boolean {
    return approval.state === 'pending' && approval.channel === binding.channelId && approval.threadId === binding.threadId &&
      this.config.approverUserIds.includes(actor) && this.runtimes.canUse(binding, actor) &&
      !!this.runtimes.enabled(binding)?.approvals?.current(binding, approval);
  }
  reviewApproval(token: string, channel: string | null, actor: string): Approval {
    const approval = this.store.approval(token);
    const binding = approval && this.store.binding(approval.threadId);
    if (!binding || approval.channel !== channel || !this.approvalActive(binding, approval, actor)) throw new Error('This prompt is no longer active.');
    return approval;
  }
  /** Changing the permission mode changes what needs approval, so it takes an approver who may use the session. */
  async permissionMode(channelId: string, userId: string, mode?: string): Promise<string> {
    if (!this.config.approverUserIds.includes(userId)) throw new Error('You are not configured as an approver');
    const binding = this.requireBinding(channelId);
    return capability(this.runtimes.require(binding, userId), 'permissionMode').permissionMode(binding, mode);
  }
  async decide({ token, action, channelId, userId, answers, interactionId, privateReview }: ApprovalDecision): Promise<void> {
    if (!this.config.approverUserIds.includes(userId)) throw new Error('You are not configured as an approver');
    const a = this.store.approval(token);
    if (!a || a.channel !== channelId || a.state !== 'pending') throw new Error('This prompt is no longer active');
    this.requireBinding(channelId);
    const binding = this.store.binding(a.threadId);
    if (!binding || binding.channelId !== channelId || !this.eligible(binding)) throw new Error('This approval is outside the linked project.');
    const approvals = capability(this.runtimes.require(binding, userId), 'approvals').approvals;
    if (!approvals.current(binding, a)) throw new Error('This prompt is no longer active');
    await approvals.decide(binding, a, { actor: userId, action, answers, privateReview,
      receipt: interactionId ? { interaction: interactionId, actor: userId, action } : undefined });
  }
  async submit({ channelId, id, userId, name, text, images = [], mediaNotice }: SessionInput): Promise<InputState | 'duplicate'> {
    if (!this.config.allowedUserIds.includes(userId)) throw new Error('You are not configured to send messages to this session');
    const binding = this.requireBinding(channelId);
    const provider = this.runtimes.require(binding, userId);
    if (!text.trim() && !images.length) throw new Error('The message is empty');
    const added = this.store.db.transaction(() => {
      if (!this.store.addInput(id, binding.threadId, `[Discord: ${name.replace(/[\r\n]/g, ' ')}; user ID: ${userId}]\n${text}`, images)) return false;
      const key = `input-media-retry:${id}`;
      if (mediaNotice) this.store.enqueue(key, channelId, mediaNotice);
      this.store.revise(key, mediaNotice ?? { content: 'The message is saved for ' + provider.name + '.', card: { title: 'Message received' } });
      return true;
    })();
    if (!added) return 'duplicate';
    try { await provider.drain(binding); }
    catch (error) { this.log(`Submission saved for reconnect: ${String(error)}`); }
    const input = this.store.input(id);
    if (!input) throw new Error('The message was not saved.');
    return input.state;
  }
  async control({ channelId, action, text, userId, name, interactionId, responseId }: TurnControl): Promise<SteerStatus> {
    const binding = this.requireBinding(channelId);
    const provider = this.runtimes.require(binding, userId);
    const request = { actor: userId, name, interactionId, responseId, text };
    return action === 'steer' ? capability(provider, 'steer').steer(binding, request)
      : capability(provider, 'stopTurn').stopTurn(binding, request);
  }
  hasUserInputAfter(channel: string, cursor: string, owner: string): Promise<boolean> {
    if (!this.chat.hasUserInputAfter) throw new Error('Discord history is unavailable.');
    return this.chat.hasUserInputAfter(channel, cursor, owner);
  }
  cancelContinuation(channelId: string, userId: string, token: string): void {
    const binding = this.requireBinding(channelId);
    capability(this.runtimes.require(binding, userId), 'cancelContinuation').cancelContinuation(binding, token);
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
  private flushBatch(): Promise<void> {
    return flushDeliveries({
      store: this.store, chat: this.chat, artifacts: this.artifacts, config: this.config, log: this.log,
      // Awaiting the serial queue here would deadlock a caller that already holds it while flushing.
      recover: channel => { void this.serial(() => this.recoverChannel(channel)).catch(() => {}); },
    });
  }
}
