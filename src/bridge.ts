import { shareInFlight } from './keyed-queue.js';
import { basename, relative, isAbsolute } from 'node:path';
import type { Config } from './config.js';
import { CodexSessions } from './codex-sessions.js';
import { ClaudeSdkSessions, claudeSdkPort } from './claude-sdk.js';
import { capability, sessionKey, SessionHarnesses } from './session-harness.js';
import { InactiveBoardPost, invalidDelivery, MissingMessageError, MissingThreadError } from './chat.js';
import { Artifacts } from './artifacts.js';
import { Store, type Approval, type InputState, type SteerStatus } from './store.js';
import { prepareUploads } from './uploads.js';
import { deliveryNonce, message, sessionCard } from './render.js';
import type { GoalAction, GoalInput, GoalReply } from './goals.js';
import type { ModelAction } from './models.js';
import { storedApproval, type Binding, type ChatPort, type CodexPort, type Delivery, type InputImage, type Thread, type ThreadDescriptor } from './types.js';

export class Bridge {
  resumeWorkerBinding?: (binding: Binding) => Promise<Thread | undefined>;
  workerApprovalStopped?: (threadId: string, turnId?: string) => boolean;
  private chain: Promise<unknown> = Promise.resolve();
  private activeFlush?: Promise<void>;
  private linking = new Map<string, Promise<Binding>>();
  private deliveryTimer?: ReturnType<typeof setInterval>;
  private stopped = false;
  readonly runtimes: SessionHarnesses;
  /** The Codex harness, for the worker launcher and for tests that feed it daemon events. */
  readonly codexSessions: CodexSessions;
  private artifacts: Artifacts;

  constructor(readonly config: Config, readonly codex: CodexPort, readonly store: Store,
    private chat: ChatPort, private log: (text: string) => void = console.error) {
    this.runtimes = new SessionHarnesses(config.allowedUserIds, thread => this.eligible(thread), log);
    this.codexSessions = new CodexSessions(config, codex, store, this, log);
    if (config.harnesses?.codex?.enabled !== false) this.runtimes.register(this.codexSessions);
    const sdk = config.harnesses?.claudeSdk;
    if (sdk) this.runtimes.register(new ClaudeSdkSessions(this, claudeSdkPort(sdk), sdk, log));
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
      } catch (error) { this.log(`Final delivery: ${error}`); }
    }
  }
  eligible(thread: Pick<Thread, 'cwd'>): boolean {
    if (!isAbsolute(thread.cwd)) return false;
    return !this.config.projectRoots.length || this.config.projectRoots.some(root => {
      const path = relative(root, thread.cwd);
      return path === '' || (path !== '..' && !path.startsWith('../') && !isAbsolute(path));
    });
  }
  async bindSession(id: string, thread: ThreadDescriptor, history: { parent?: Binding; initialTurnId?: string; checkpoint?: string } = {}): Promise<Binding> {
    if (this.stopped) throw Error('Diswarm is shutting down.');
    const provider = this.runtimes.provider(id);
    if (!this.eligible(thread)) throw Error('This project is outside the configured projectRoots');
    const key = sessionKey(id, thread.id);
    const parent = history.parent && this.store.binding(history.parent.threadId);
    if (history.parent && (!parent || this.runtimes.enabled(parent) !== provider)) throw Error('The parent session belongs to a different harness.');
    const writer = this.linking.get(key);
    const existing = writer ? await writer : this.store.binding(key);
    if (existing) {
      if (this.runtimes.enabled(existing) !== provider || existing.cwd !== thread.cwd || existing.parentThreadId !== (parent?.threadId ?? null))
        throw Error('Session identity or project changed.');
      if (!existing.parentThreadId) await this.recoverChannel(existing.channelId);
      return this.store.binding(key)!;
    }
    return shareInFlight(this.linking, key, async () => {
      const channelId = parent?.channelId ?? await this.chat.createThread({ ...thread, id: key });
      if (this.stopped || this.runtimes.provider(id) !== provider) throw Error('The harness changed while linking the session.');
      const binding: Binding = { threadId: key, channelId, cwd: thread.cwd,
        label: thread.name || basename(thread.cwd) || provider.name, parentThreadId: parent?.threadId ?? null,
        initialTurnId: history.initialTurnId ?? null, checkpoint: history.checkpoint ?? null,
        harness: { id, nativeId: thread.id, name: provider.name, owner: provider.owner } };
      this.store.db.transaction(() => {
        this.store.saveBinding(binding);
        this.store.enqueue('attached:' + key, channelId, sessionCard(binding, { steer: !!provider.steer, stop: !!provider.stopTurn }));
      })();
      return binding;
    });
  }

  private goalControls(channelId: string, userId: string, threadId?: string) {
    const binding = this.requireBinding(channelId);
    const goals = capability(this.runtimes.require(binding, userId), 'goals').goals;
    if (threadId && threadId !== binding.threadId) throw Error('This goal control belongs to a different session');
    return { binding, goals };
  }
  async showGoal(channelId: string, userId: string, reply: GoalReply) {
    const { goals, binding } = this.goalControls(channelId, userId);
    await goals.show(binding, reply);
  }
  goalForm(channelId: string, userId: string, threadId: string, version: string, action: 'create' | 'budget') {
    const { goals, binding } = this.goalControls(channelId, userId, threadId);
    return goals.form(binding, version, action);
  }
  async goalAction(channelId: string, userId: string, threadId: string, version: string, action: GoalAction, input?: GoalInput, reply?: GoalReply) {
    const { goals, binding } = this.goalControls(channelId, userId, threadId);
    return goals.act(binding, version, action, input, reply);
  }
  private modelControls(channelId: string, userId: string) {
    if (this.stopped) throw Error('Diswarm is shutting down. Try again after it reconnects.');
    const binding = this.requireBinding(channelId);
    return { binding, models: capability(this.runtimes.require(binding, userId), 'models').models };
  }
  async modelPicker(channelId: string, userId: string) {
    const { models, binding } = this.modelControls(channelId, userId);
    return models.open(binding, userId);
  }
  async modelAction(channelId: string, userId: string, token: string, revision: number, action: ModelAction, value?: string) {
    const work = async () => {
      const { models, binding } = this.modelControls(channelId, userId);
      const picker = await models.act(binding, userId, token, revision, action, value);
      if (action === 'apply') this.store.saveBinding({ ...this.store.binding(binding.threadId)!, model: picker.current.model, reasoningEffort: picker.current.effort });
      return picker;
    };
    return action === 'apply' ? this.serial(work) : work();
  }
  async usage(channelId: string, userId: string) {
    if (!this.config.allowedUserIds.includes(userId)) throw Error('You are not configured to control this bot');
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
    if (!binding || approval.channel !== channel || !this.approvalActive(binding, approval, actor)) throw Error('This prompt is no longer active.');
    return approval;
  }
  /** Changing the permission mode changes what needs approval, so it takes an approver who may use the session. */
  async permissionMode(channelId: string, userId: string, mode: string): Promise<string> {
    if (!this.config.approverUserIds.includes(userId)) throw new Error('You are not configured as an approver');
    const binding = this.requireBinding(channelId);
    return capability(this.runtimes.require(binding, userId), 'permissionMode').permissionMode(binding, mode);
  }
  async decide(token: string, action: string, channelId: string, userId: string, answers?: Record<string, string>, interactionId?: string, privateReview?: string): Promise<void> {
    if (!this.config.approverUserIds.includes(userId)) throw new Error('You are not configured as an approver');
    const a = this.store.approval(token);
    if (!a || a.channel !== channelId || a.state !== 'pending') throw new Error('This prompt is no longer active');
    this.requireBinding(channelId);
    const binding = this.store.binding(a.threadId);
    if (!binding || binding.channelId !== channelId || !this.eligible(binding)) throw Error('This approval is outside the linked project.');
    const approvals = capability(this.runtimes.require(binding, userId), 'approvals').approvals;
    if (!approvals.current(binding, a)) throw Error('This prompt is no longer active');
    await approvals.decide(binding, a, { actor: userId, action, answers, privateReview,
      receipt: interactionId ? { interaction: interactionId, actor: userId, action } : undefined });
  }
  async submit(channelId: string, id: string, userId: string, name: string, text: string, images: InputImage[] = [], mediaNotice?: Delivery): Promise<InputState | 'duplicate'> {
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
    catch (error) { this.log(`Submission saved for reconnect: ${error}`); }
    return this.store.input(id)!.state;
  }
  async control(channelId: string, action: 'steer' | 'stop', text: string | undefined, userId: string, name: string, interactionId: string, responseId?: string): Promise<SteerStatus> {
    const binding = this.requireBinding(channelId);
    const provider = this.runtimes.require(binding, userId);
    const request = { actor: userId, name, interactionId, responseId, text };
    return action === 'steer' ? capability(provider, 'steer').steer(binding, request)
      : capability(provider, 'stopTurn').stopTurn(binding, request);
  }
  hasUserInputAfter(channel: string, cursor: string, owner: string): Promise<boolean> {
    if (!this.chat.hasUserInputAfter) throw Error('Discord history is unavailable.');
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
            const { boardTask, swarmRun, approvalReview, card, buttons } = JSON.parse(row.payload) as Delivery;
            if (card && approvalReview && row.key === 'approval:' + approvalReview.token) {
              const approval = this.store.approval(approvalReview.token);
              if (approval?.state === 'pending' && storedApproval(approval).method === 'harness/permission') {
                const review = { id: 'dx:review:' + approval.token, label: 'Review privately' };
                const controls = [...(buttons ?? []).filter(b => b.id !== review.id), review];
                this.store.revise(row.key, {
                  ...message('The tool preview could not be displayed. Approve once allows the entire tool call.', undefined, controls),
                  approvalReview: { token: approval.token, state: 'unavailable' },
                });
                continue;
              }
            }
            if (swarmRun || boardTask?.decision || boardTask?.plan || boardTask?.assigned || boardTask?.publication || boardTask?.contributor?.correction) { this.log(`Discord board receipt delivery blocked (${row.key}): ${error}`); continue; }
            const warning = boardTask
              ? { content: `Discord rejected the card for task ${boardTask.id}. Its current state is available in /diswarm task list.`, boardTask }
              : row.key.startsWith('approval:')
                ? message('Discord rejected the card format. Open the private review to inspect the approval.', undefined,
                  [{ id: 'dx:review:' + row.key.slice(9), label: 'Review privately' }])
                : message('Discord could not display a message because it rejected the message format. Other messages can still arrive here.');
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
          // Awaiting the serial queue here would deadlock a caller that already holds it while flushing.
          if (error instanceof MissingThreadError && error.channelId === row.channel) {
            void this.serial(() => this.recoverChannel(row.channel)).catch(() => {});
          }
        }
        this.log(`Discord delivery failed: ${error}`);
      }
    }
  }
}
