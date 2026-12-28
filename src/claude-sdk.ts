import { withDeadline } from './deadline.js';
import { shareInFlight } from './keyed-queue.js';
import { Inbox } from './claude-query.js';
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk';
import { expireLinkedApproval, PermissionRelay } from './permission-relay.js';
import type { Goals } from './goals.js';
import { Models } from './models.js';
import { noActiveTurn, type ApprovalResponse, type SessionHarness, type TurnControl } from './session-harness.js';
import type { Approval, SteerStatus, Store } from './store.js';
import type { Binding, Delivery } from './types.js';
import type { ClaudeSdkConfig } from './harness-config.js';
import { claudeSdkHarness, type ClaudeSdkPort } from './claude-sdk-port.js';
import { agentCard, bridgeTurn, ClaudeCore, currentInput, messageUuid, runningTurnMeta, type ClaudeHost, type Live, type SessionState } from './claude-sdk-state.js';
import { ClaudeGoals, type BridgePrompt } from './claude-sdk-goals.js';
import { ClaudeContinuations } from './claude-sdk-continuations.js';
import { ClaudePermissions } from './claude-sdk-permissions.js';
import { bindingEffort, ClaudeStatuses } from './claude-sdk-status.js';
import { handleMessage, type HandlerContext } from './claude-sdk-messages.js';
import { ClaudeSessionLinks, inputImages } from './claude-sdk-discovery.js';
import { openedSession } from './claude-sdk-hosted.js';

export type { ClaudeSdkConfig };
export { claudeSdkHarness, claudeSdkPort, openInClaudeProcess, type ClaudeSdkPort } from './claude-sdk-port.js';
export { agentReport, messageUuid } from './claude-sdk-state.js';

const discordHeader = /^\[Discord: [^\n]*\]\n/;
/**
 * Claude Code sessions owned by the bridge through the Agent SDK in streaming-input mode.
 * Each linked native session runs in one `query()` that starts with the first Discord input.
 */
export class ClaudeSdkSessions implements SessionHarness {
  readonly id = claudeSdkHarness.id;
  readonly name = claudeSdkHarness.name;
  readonly owner: string;
  readonly models: Models;
  readonly goals: Goals;
  private readonly core: ClaudeCore;
  private readonly lives: Map<string, Live>;
  private readonly starting = new Map<string, Promise<Live>>();
  /** With a Claude host, sessions open once the bridge knows which queries the host kept running. */
  private ready?: Promise<void>;
  private generation = crypto.randomUUID();
  private readonly steered = new Set<string>();
  private readonly store: Store;
  private readonly tracker: ClaudeGoals;
  private readonly continuations: ClaudeContinuations;
  private readonly permissions: ClaudePermissions;
  private readonly statuses: ClaudeStatuses;
  private readonly context: HandlerContext;
  private readonly links: ClaudeSessionLinks;

  constructor(private readonly host: ClaudeHost, private readonly sdk: ClaudeSdkPort, private readonly settings: ClaudeSdkConfig,
    private readonly log: (text: string) => void = console.error) {
    this.owner = settings.ownerUserId;
    this.store = host.store;
    this.core = new ClaudeCore({ id: this.id, host, sdk, settings, log, ensure: binding => this.ensure(binding), close: (live, reason) => this.close(live, reason) });
    this.lives = this.core.lives;
    this.tracker = new ClaudeGoals(this.core, (binding, prompt) => this.command(binding, prompt));
    this.continuations = new ClaudeContinuations(this.core, this.tracker);
    this.permissions = new ClaudePermissions(this.core);
    this.statuses = new ClaudeStatuses(this.core, () => this.generation);
    this.models = new Models(this.statuses.modelCatalog(this.name));
    this.goals = this.tracker.goals;
    this.links = new ClaudeSessionLinks(this.core);
    this.context = { core: this.core, goals: this.tracker, statuses: this.statuses, continuations: this.continuations, permissions: this.permissions };
  }

  tracksInput(threadId: string, inputId: string): boolean {
    const pending = this.lives.get(threadId)?.pending;
    return !!(pending && [...pending.values()].some(p => p.inputId === inputId)) || this.continuations.tracks(threadId, inputId);
  }

  status(): string { return 'ready · ' + this.lives.size + (this.lives.size === 1 ? ' session' : ' sessions') + ' running'; }
  start(): void {
    this.core.stopped = false;
    const { host } = this.sdk;
    if (host) {
      host.start();
      // Without an answer from the host, every session picks up as it does without one.
      this.ready = host.running().catch(() => new Set<string>()).then(keys => this.resume(keys))
        .catch((error: unknown) => this.log('Claude host sessions: ' + String(error)));
    } else this.resume(new Set());
    this.links.start();
  }
  /** A query the host still runs is followed again from the start of its turn. Any other session picks up as after a restart. */
  private resume(running: Set<string>): void {
    for (const b of this.store.bindings()) {
      if (!this.core.owns(b)) continue;
      this.statuses.restore(b.threadId);
      if (running.has(b.threadId) && this.host.eligible(b)) {
        this.continuations.restoreHosted(b);
        shareInFlight(this.starting, b.threadId, () => this.open(b)).catch((error: unknown) => this.log('Claude host session ' + b.threadId + ': ' + String(error)));
        continue;
      }
      this.continuations.restore(b);
      this.retire(b);
    }
  }
  stop(): void {
    this.core.stopped = true;
    this.continuations.waits.stop();
    this.links.stop();
    const { host } = this.sdk;
    for (const live of this.lives.values()) {
      if (!host) { this.close(live, 'Diswarm stopped.'); continue; }
      // The turn carries on in the host, and the next bridge takes it up again with its cards and approvals.
      this.lives.delete(live.key);
      live.inbox.close();
      host.detach(live.query);
    }
    host?.stop();
  }

  /**
   * With `autoDiscover`, link Claude sessions created since discovery was first enabled, once no
   * terminal has them open. Older saved sessions stay in `/diswarm sessions`; linking all of them would flood Discord.
   */
  discover(): Promise<void> { return this.links.discover(); }
  list() { return this.links.list(); }
  link(nativeId: string): Promise<Binding> { return this.links.link(nativeId); }

  /** A new session forked from a linked one, bound to an existing Discord post. */
  async forkInto(base: Binding, channel: string, title: string): Promise<Binding> {
    if (!this.core.owns(base)) throw new Error('The pickup session is not a Claude Code SDK session.');
    const nativeId = await this.sdk.fork(this.core.nativeIn(base), base.cwd, title);
    const forked = await this.host.bindSession(this.id, { id: nativeId, cwd: base.cwd, name: title }, { channel });
    // The fork answers on the model and effort chosen for the pickup session.
    const binding = { ...forked, model: base.model ?? null, reasoningEffort: base.reasoningEffort ?? null };
    this.store.saveBinding(binding);
    return binding;
  }

  private async open(binding: Binding): Promise<Live> {
    const nativeId = this.core.nativeIn(binding);
    const { epoch, pending, latest } = await openedSession(this.core, binding, this.continuations.waits.get(binding.threadId));
    const inbox = new Inbox();
    const state: SessionState = { key: binding.threadId, nativeId, epoch, inbox, pending, latest, turn: [], background: 0, interrupting: false,
      responses: new Map(), agents: new Map(), agentTasks: new Map(), backgroundAgents: new Set(), said: '', commentary: '',
      approvals: new PermissionRelay(this.store, epoch, work => void this.host.serial(async () => work())) };
    const canUseTool: CanUseTool = (tool, input, options) => this.permissions.permission(state, tool, input, options);
    // Restore the settings this thread last ran with or chose from Discord.
    const effort = bindingEffort(binding);
    const grants = this.permissions.grants(binding.threadId);
    const allowedTools = [...new Set([...(this.settings.allowedTools ?? []), ...grants.tools])];
    // Without the preset the SDK sends only a minimal system prompt, not Claude Code's own.
    const query = await this.sdk.query(inbox, { cwd: binding.cwd, resume: nativeId, canUseTool,
      onElicitation: (request, options) => this.permissions.elicitation(state, request, options),
      // Claude then repeats each message when it reads it, which is how a message sent during a turn is known to have arrived.
      extraArgs: { 'replay-user-messages': null },
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      permissionMode: this.permissions.savedMode(binding.threadId), settingSources: ['user', 'project', 'local'],
      ...(this.settings.allowBypassPermissions ? { allowDangerouslySkipPermissions: true } : {}),
      ...(allowedTools.length ? { allowedTools } : {}), ...(grants.directories.length ? { additionalDirectories: grants.directories } : {}),
      ...(binding.model ? { model: binding.model } : {}), ...(effort ? { effort } : {}) }, binding.threadId);
    const session = Object.assign(state, { query });
    this.lives.set(binding.threadId, session);
    void this.pump(session);
    return session;
  }
  private ensure(binding: Binding): Promise<Live> {
    return this.ready ? this.ready.then(() => this.ensureNow(binding)) : this.ensureNow(binding);
  }
  private ensureNow(binding: Binding): Promise<Live> {
    if (!this.core.owns(binding) || !this.host.eligible(binding)) throw new Error('This project is outside the configured projectRoots');
    const live = this.lives.get(binding.threadId);
    if (live) return Promise.resolve(live);
    return shareInFlight(this.starting, binding.threadId, () => this.open(binding));
  }

  private async pump(live: Live): Promise<void> {
    let reason = 'The Claude session ended. Send a message to continue.';
    try {
      for await (const message of live.query) {
        if (live.inbox.closed) break;
        await this.host.serial(async () => { if (!live.inbox.closed) handleMessage(this.context, live, message); });
      }
    } catch (error) {
      reason = 'The Claude session stopped: ' + (error instanceof Error ? error.message : String(error)).replace(/\.$/, '') + '. Send a message to continue.';
      this.log(reason);
    }
    await this.host.serial(async () => this.close(live, reason)).catch(() => {});
  }

  cancelContinuation(binding: Binding, token: string): void { this.continuations.cancel(binding, token); }

  readonly approvals = {
    current: (binding: Binding, approval: Approval) => this.lives.get(binding.threadId)?.epoch === approval.epoch,
    decide: async (binding: Binding, approval: Approval, response: ApprovalResponse) => {
      const live = this.lives.get(binding.threadId);
      if (!live || approval.threadId !== binding.threadId || this.owner !== response.actor)
        {throw new Error('This permission cannot be answered from this thread.');}
      await live.approvals.answer(approval, response);
      this.core.resumeWorking(live, binding);
      void this.host.flush();
    },
  };

  async drain(binding: Binding): Promise<void> {
    if (!this.core.owns(binding) || !this.host.eligible(binding)) return;
    const ready = this.store.readyInputs(binding.threadId).filter(i => i.state === 'new');
    if (!ready.length) return;
    if (this.continuations.supersededByInput(binding)) this.continuations.cancelWaiting(binding, 'A newer message superseded the automatic continuation.');
    const live = await this.ensure(binding);
    for (const input of ready) {
      const images = inputImages(input.images);
      const id = messageUuid(input.id);
      live.latest = { uuid: id, cursor: input.id };
      this.store.inputState(input.id, 'submitting', live.epoch);
      live.pending.set(id, { kind: 'input', inputId: input.id });
      // Claude runs a slash command only when it starts the message, so a known command goes without the sender header.
      const body = input.text.replace(discordHeader, '');
      const command = await this.isCommand(live, body);
      const text = command ? body : input.text;
      if (command && /^\/goal(\s|$)/.test(body)) this.tracker.noteCommand(binding, body.slice(5).trim(), id);
      live.inbox.send([{ type: 'text', text }, ...images], { uuid: id });
      this.store.inputState(input.id, 'queued', live.epoch);
    }
  }

  /** True when the text starts with a slash command this Claude process lists, such as `/goal` or a skill. */
  private async isCommand(live: Live, text: string): Promise<boolean> {
    const name = /^\/([A-Za-z0-9][\w:.-]*)(?:\s|$)/.exec(text)?.[1];
    if (!name) return false;
    live.commands ??= (async () => {
      try {
        const commands = await withDeadline(live.query.supportedCommands(), 5000);
        return new Set(commands.map(c => c.name));
      } catch (error) {
        this.log('Claude slash commands: ' + String(error));
        live.commands = undefined;
        return new Set<string>();
      }
    })();
    return (await live.commands).has(name);
  }

  private async confirmFromHistory(binding: Binding, ids: string[]): Promise<void> {
    try {
      const received = await this.sdk.received(this.core.nativeIn(binding), binding.cwd);
      const confirmed = ids.filter(id => received.has(messageUuid(id)));
      if (!confirmed.length) return;
      await this.host.serial(async () => {
        if (this.core.stopped) return;
        for (const id of confirmed) if (this.store.input(id)?.state === 'unknown') this.store.confirmInput(id);
        void this.host.flush();
      });
    } catch (error) { this.log('Claude history for ' + binding.threadId + ': ' + String(error)); }
  }
  private retire(binding: Binding, epoch?: string): void {
    const ids = this.store.pendingInputs(binding.threadId)
      .filter(i => (i.state === 'submitting' || i.state === 'queued') && (!epoch || i.queueId === epoch))
      .map(i => i.id);
    for (const id of ids) this.store.uncertainInput(id, binding.channelId, 'Claude');
    if (ids.length) void this.confirmFromHistory(binding, ids);
    for (const a of this.store.pendingApprovals(binding.threadId)) {
      if (!epoch || a.epoch === epoch) expireLinkedApproval(this.store, a.token);
    }
  }
  /** Inputs Claude already acknowledged end with the reason; unacknowledged ones become uncertain. */
  private endCards(live: Live, binding: Binding, reason: string): void {
    // A session that ended while the bridge keeps running has nothing to pick up later.
    if (!this.core.stopped) this.store.setMeta(runningTurnMeta + live.key, '');
    const resumes = this.continuations.closing(live, binding);
    for (const inputId of new Set([...live.pending.values()].map(p => p.inputId))) {
      const acknowledged = inputId.startsWith(bridgeTurn) || this.store.input(inputId)?.state === 'delivered';
      if (acknowledged && inputId === resumes) this.core.publish(binding, inputId, { status: 'paused', text: 'Diswarm stopped during this turn. It continues when Diswarm is back.' });
      else if (acknowledged) this.core.publish(binding, inputId, { status: 'failed', text: '', error: reason });
    }
    for (const [id, agent] of live.agents) this.core.publish(binding, agentCard(id), { status: 'failed', text: '', error: reason, agent });
    live.agents.clear();
    live.agentTasks.clear();
    live.backgroundAgents.clear();
    live.pending.clear();
    live.turn = [];
    this.retire(binding, live.epoch);
  }
  private close(live: Live, reason: string): void {
    if (live.inbox.closed) return;
    if (this.lives.get(live.key) === live) this.lives.delete(live.key);
    this.generation = crypto.randomUUID();
    live.inbox.close();
    live.approvals.end(reason);
    try { live.query.close(); } catch { /* Already closed. */ }
    const binding = this.store.binding(live.key);
    if (binding) this.endCards(live, binding, reason);
    void this.host.flush();
  }

  async stopTurn(binding: Binding): Promise<SteerStatus> {
    if (this.continuations.cancelWaiting(binding, 'Automatic continuation cancelled.')) return 'Accepted';
    const live = this.lives.get(binding.threadId);
    if (!live?.pending.size) throw new Error(noActiveTurn);
    live.interrupting = true;
    try { await live.query.interrupt(); return 'Accepted'; }
    catch { return 'Unconfirmed'; }
  }
  private remember(interactionId: string): void {
    this.steered.add(interactionId);
    const oldest = this.steered.values().next().value;
    if (this.steered.size > 500 && oldest !== undefined) this.steered.delete(oldest);
  }
  async steer(binding: Binding, request: TurnControl): Promise<SteerStatus> {
    const live = this.lives.get(binding.threadId);
    if (!request.text?.trim()) throw new Error('Steering needs a message.');
    if (this.steered.has(request.interactionId)) return 'Accepted';
    // The steer answers on the card of the message being worked on, else the latest one waiting.
    const current = live ? currentInput(live) : undefined;
    if (!live || !current) throw new Error(noActiveTurn + ' Send a message instead.');
    this.remember(request.interactionId);
    const id = messageUuid('steer:' + request.interactionId);
    live.latest = { uuid: id, cursor: request.interactionId };
    live.pending.set(id, { kind: 'steer', inputId: current });
    // Claude reads the steer only after an open permission request is answered, so the steer declines it.
    live.approvals.end('The user steered the turn from Discord instead of answering.');
    live.steered = live.step?.id;
    void this.host.flush();
    live.inbox.send(`[Discord steer: ${request.name.replace(/[\r\n]/g, ' ')}; user ID: ${request.actor}]\n${request.text}`, { uuid: id, priority: 'now' });
    return 'Accepted';
  }

  /**
   * Send a prompt the bridge makes itself, such as `/goal …` from the goal card. Its card is keyed by the turn.
   * Claude reads a queued prompt only after the running turn ends, and a goal keeps its turn going.
   * `now` ends the running turn at its next tool boundary so the prompt takes effect.
   */
  private async command(binding: Binding, { text, interactionId, now = false, quiet = false }: BridgePrompt): Promise<string> {
    this.continuations.cancelWaiting(binding, 'New work in this session superseded the automatic continuation.');
    const live = await this.ensure(binding);
    const urgent = now && live.pending.size > 0;
    // The turn this prompt cuts short ends without an answer. Show it as interrupted.
    if (urgent) live.interrupting = true;
    const id = crypto.randomUUID();
    live.latest = interactionId ? { uuid: id, cursor: interactionId } : undefined;
    live.pending.set(id, { kind: 'input', inputId: bridgeTurn + id });
    live.inbox.send([{ type: 'text', text }], { uuid: id, ...(urgent && { priority: 'now' }) });
    if (quiet) this.core.quiet.add(bridgeTurn + id);
    this.core.publish(binding, bridgeTurn + id, { status: 'working', text: 'Working…' });
    void this.host.flush();
    return id;
  }

  permissionMode(binding: Binding, name?: string): Promise<string> { return this.permissions.permissionMode(binding, name); }
  usage(binding?: Binding): Promise<Delivery> { return this.statuses.usage(this.name, binding); }
}
