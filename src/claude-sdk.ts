import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { CanUseTool, ModelInfo, Options, PermissionResult, Query, SDKMessage, SDKSessionInfo, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { approvalControls } from './approvals.js';
import { reviewOptions } from './approval-options.js';
import { statusUsageReport, type HarnessStatus } from './harness-status.js';
import { Goals, type GoalBackend } from './goals.js';
import { Models, type ModelCatalog, type ModelOption } from './models.js';
import { approvalDelivery, compact, inline } from './render.js';
import { usageReportCard } from './usage.js';
import type { ApprovalResponse, SessionHarness, TurnControl } from './session-harness.js';
import type { Bridge } from './bridge.js';
import type { Approval, SteerStatus, Store } from './store.js';
import type { Binding, SessionResponse, ThreadGoal } from './types.js';

export const claudeSdkHarness = { id: 'claude-sdk', name: 'Claude Code SDK' } as const;
export interface ClaudeSdkConfig {
  ownerUserId: string;
  /** Absolute path to the `claude` executable. Required in compiled releases. */
  executable?: string;
  permissionMode?: 'default' | 'acceptEdits' | 'plan' | 'dontAsk' | 'bypassPermissions';
  /** Let sessions run, or be switched to, bypassPermissions: every tool runs without asking. */
  allowBypassPermissions?: true;
  /** Permission rules that run without asking, such as `Bash` or `Bash(npm test:*)`, as with `claude --allowedTools`. */
  allowedTools?: string[];
}

/** The subset of `@anthropic-ai/claude-agent-sdk` this harness uses. Tests supply a fake. */
export interface ClaudeSdkPort {
  query(prompt: AsyncIterable<SDKUserMessage>, options: Options): Promise<Query>;
  listSessions(options: { limit: number }): Promise<SDKSessionInfo[]>;
  /** True when another live Claude process has this session open. */
  openElsewhere(sessionId: string): Promise<boolean>;
}

/** Claude's own process registry: `<config dir>/sessions/<pid>.json`. Undocumented, so used only as a guard. */
async function openInClaudeProcess(sessionId: string): Promise<boolean> {
  const dir = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'sessions');
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    try {
      const entry = JSON.parse(await readFile(join(dir, name), 'utf8'));
      if (entry?.sessionId !== sessionId || !Number.isSafeInteger(entry.pid) || entry.pid === process.pid) continue;
      process.kill(entry.pid, 0);
      return true;
    } catch { /* Unreadable entries and exited processes do not hold the session. */ }
  }
  return false;
}

export function claudeSdkPort(config: ClaudeSdkConfig): ClaudeSdkPort {
  let sdk: Promise<typeof import('@anthropic-ai/claude-agent-sdk')> | undefined;
  const load = () => sdk ??= import('@anthropic-ai/claude-agent-sdk');
  // A compiled release cannot resolve the SDK's bundled CLI, so it uses `claude` from PATH.
  const executable = config.executable ?? (import.meta.path.startsWith('/$bunfs') ? Bun.which('claude') ?? undefined : undefined);
  return {
    async query(prompt, options) {
      return (await load()).query({ prompt, options: { ...options, ...(executable ? { pathToClaudeCodeExecutable: executable } : {}) } });
    },
    async listSessions(options) { return (await load()).listSessions(options); },
    openElsewhere: openInClaudeProcess,
  };
}

/** Async input stream for streaming-input mode. */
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

interface Live {
  key: string;
  nativeId: string;
  epoch: string;
  query: Query;
  inbox: Inbox;
  /** Client message uuid → Discord input ID, for inputs not yet answered. */
  pending: Map<string, string>;
  /**
   * Steer message uuid → the Discord input it steers. A `priority: 'now'` message aborts the
   * running turn and runs as its own turn, whose answer belongs on the steered input's card.
   */
  steers: Map<string, string>;
  /** Message uuids of the turn now running, from its `system/init` until its result. */
  turn: string[];
  interrupting: boolean;
  closed: boolean;
  selected?: { model: string; effort: string | null };
  approvals: Map<string, (result: PermissionResult) => void>;
  /** The tool input behind each open approval, which a question's answers are added to. */
  inputs: Map<string, Record<string, unknown>>;
  /** Slash command names this Claude process accepts, read once per process. */
  commands?: Promise<Set<string>>;
  /** Set when Claude reports that Stop hooks blocked the running turn too many times. */
  goalBlocked?: boolean;
  /** Output of a local slash command such as `/compact` in the running turn. */
  localOutput?: string;
}

const permissionModes = { default: 'Default (ask before edits and commands)', acceptEdits: 'Accept edits (edit files without asking)',
  plan: 'Plan (read and plan only)', dontAsk: 'Do not ask (deny anything not already allowed)',
  bypassPermissions: 'Bypass permissions (every tool runs without asking)' } as const;
type PermissionModeName = keyof typeof permissionModes;

interface GoalRun { goal: ThreadGoal; tokensAtStart: number; trigger?: string }

const discoveryMs = 15_000;
const discoveryMeta = 'claude-sdk:discover-since';

/** Response cards for prompts the bridge sends itself (not a Discord message) are keyed by turn. */
const bridgeTurn = 'claude-turn:';
const discordHeader = /^\[Discord: [^\n]*\]\n/;

/** A deterministic RFC 4122-shaped ID for one Discord input. */
export function messageUuid(inputId: string): string {
  const h = createHash('sha256').update('diswarm-input:' + inputId).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const windows: Record<string, { mins: number | null; label?: string }> = {
  five_hour: { mins: 300 }, seven_day: { mins: 10_080 }, seven_day_opus: { mins: 10_080, label: 'Opus' },
  seven_day_sonnet: { mins: 10_080, label: 'Sonnet' }, seven_day_overage_included: { mins: 10_080, label: 'Overage included' },
  overage: { mins: null, label: 'Overage' },
};

interface AskedQuestion { question: string; header: string; multiSelect: boolean; options: Array<{ label: string; description: string }> }
/** The questions of an AskUserQuestion call, or undefined when the input does not have the documented shape. */
function askedQuestions(input: Record<string, unknown>): AskedQuestion[] | undefined {
  const raw = input.questions;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 5) return;
  const questions = raw.map(q => q && typeof q === 'object' && typeof q.question === 'string' && q.question.trim() && Array.isArray(q.options)
    && q.options.length && q.options.every((o: unknown) => o && typeof o === 'object' && typeof (o as { label?: unknown }).label === 'string')
    ? { question: q.question as string, header: typeof q.header === 'string' ? q.header : '', multiSelect: q.multiSelect === true,
      options: (q.options as Array<{ label: string; description?: unknown }>).map(o => ({ label: o.label, description: typeof o.description === 'string' ? o.description : '' })) }
    : undefined);
  return questions.every(Boolean) ? questions as AskedQuestion[] : undefined;
}
/**
 * One typed answer as Claude expects it: an option number or label becomes that option's label,
 * anything else is the user's own answer. Multi-select answers are comma-separated.
 */
function chosen(q: AskedQuestion, typed: string | undefined): string {
  const text = typed?.trim();
  if (!text) throw Error('Every question needs an answer.');
  const pick = (part: string) => {
    const n = /^\d+$/.test(part) ? Number(part) : NaN;
    return q.options[n - 1]?.label ?? q.options.find(o => o.label.toLowerCase() === part.toLowerCase())?.label ?? part;
  };
  const parts = q.multiSelect ? text.split(',').map(p => p.trim()).filter(Boolean) : [text];
  return parts.map(pick).join(', ');
}

function activity(message: Extract<SDKMessage, { type: 'assistant' }>): string {
  const blocks = (message.message.content ?? []) as Array<{ type: string; name?: string; input?: Record<string, unknown> }>;
  const tool = blocks.filter(b => b.type === 'tool_use').at(-1);
  if (!tool) return 'Working…';
  const detail = tool.input && ['command', 'file_path', 'pattern', 'url', 'description'].map(k => tool.input![k]).find(v => typeof v === 'string');
  return `Using ${inline(tool.name ?? 'tool')}${typeof detail === 'string' ? ' · ' + inline(detail) : ''}`;
}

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
  private lives = new Map<string, Live>();
  private starting = new Map<string, Promise<Live>>();
  private statuses = new Map<string, HarnessStatus>();
  private catalog: ModelInfo[] = [];
  private generation = crypto.randomUUID();
  private steered = new Set<string>();
  /** The permission mode each thread last reported or chose from Discord, kept for the next process. */
  private modes = new Map<string, PermissionModeName>();
  private discovery?: ReturnType<typeof setInterval>;
  private discovering = false;
  /** Sessions discovery tried and could not link, so it does not retry them every poll. */
  private undiscoverable = new Set<string>();
  /** Goals set with Claude's `/goal`, tracked from the command until Claude lets the session stop. */
  private goalRuns = new Map<string, GoalRun | null>();
  private store: Store;

  constructor(private host: Pick<Bridge, 'bindSession' | 'eligible' | 'flush' | 'serial' | 'store' | 'config'>,
    private sdk: ClaudeSdkPort, private settings: ClaudeSdkConfig, private log: (text: string) => void = console.error) {
    this.owner = settings.ownerUserId;
    this.store = host.store;
    this.models = new Models(this.modelCatalog());
    this.goals = new Goals(this.store, this.goalBackend());
  }

  status(): string { return this.lives.size + ' running sessions'; }
  start(): void {
    for (const b of this.store.bindings()) if (b.harness?.id === this.id) this.retire(b);
    if (this.host.config.autoDiscover) {
      this.discovery = setInterval(() => void this.discover(), discoveryMs);
      void this.discover();
    }
  }
  stop(): void {
    if (this.discovery) clearInterval(this.discovery);
    this.discovery = undefined;
    for (const live of [...this.lives.values()]) this.close(live, 'Diswarm stopped.');
  }

  /**
   * With `autoDiscover`, link Claude sessions created since discovery was first enabled, once no
   * terminal has them open. Older saved sessions stay in `/diswarm sessions`, so history never floods Discord.
   */
  async discover(): Promise<void> {
    if (this.discovering) return;
    this.discovering = true;
    try {
      let since = Number(this.store.getMeta(discoveryMeta));
      if (!since) { since = Date.now(); this.store.setMeta(discoveryMeta, String(since)); }
      const workers = this.host.config.swarm?.workspaceRoot;
      const fresh = (await this.sdk.listSessions({ limit: 200 })).filter(s => s.cwd && uuid.test(s.sessionId) && (s.createdAt ?? 0) >= since
        && !s.archived && !this.undiscoverable.has(s.sessionId) && !this.store.binding(this.id + '/' + s.sessionId) && !this.foreign(s.sessionId)
        && this.host.eligible({ cwd: s.cwd }) && !(workers && (s.cwd === workers || s.cwd.startsWith(workers + '/'))));
      let linked = 0;
      for (const s of fresh) {
        if (linked >= 5) break;
        if (await this.sdk.openElsewhere(s.sessionId)) continue;
        try {
          await this.host.serial(() => this.link(s.sessionId));
          linked++;
          this.log('Discovered Claude session ' + s.sessionId);
        } catch (error) {
          this.undiscoverable.add(s.sessionId);
          this.log('Claude session discovery ' + s.sessionId + ': ' + error);
        }
      }
      if (linked) await this.host.flush();
    } catch (error) { this.log('Claude session discovery: ' + error); }
    finally { this.discovering = false; }
  }

  private owns(binding: Binding): boolean { return binding.harness?.id === this.id; }
  private nativeIn(binding: Binding): string { return binding.harness!.nativeId; }

  async list() {
    const sessions = await this.sdk.listSessions({ limit: 200 });
    return sessions.filter(s => s.cwd && uuid.test(s.sessionId) && !this.foreign(s.sessionId))
      .map(s => ({ id: s.sessionId, cwd: s.cwd!, name: s.customTitle || compact(s.summary, 80), status: { type: this.lives.has(this.id + '/' + s.sessionId) ? 'active' : 'notLoaded' } }));
  }
  /** A native session already linked through another harness, such as Claude Code Channels. */
  private foreign(nativeId: string): boolean {
    return this.store.bindings().some(b => b.harness && b.harness.id !== this.id && b.harness.nativeId === nativeId);
  }
  async link(nativeId: string): Promise<Binding> {
    if (!uuid.test(nativeId)) throw Error('Claude session IDs are UUIDs.');
    if (this.foreign(nativeId)) throw Error('This Claude session is already linked through another harness.');
    const existing = this.store.binding(this.id + '/' + nativeId);
    if (existing) return this.host.bindSession(this.id, { id: nativeId, cwd: existing.cwd, name: existing.label });
    const info = (await this.sdk.listSessions({ limit: 200 })).find(s => s.sessionId === nativeId);
    if (!info?.cwd) throw Error('No saved Claude session has this ID.');
    if (await this.sdk.openElsewhere(nativeId)) throw Error('This Claude session is open in another Claude process. Close it there first.');
    return this.host.bindSession(this.id, { id: nativeId, cwd: info.cwd, name: info.customTitle || compact(info.summary, 80) });
  }

  private ensure(binding: Binding): Promise<Live> {
    const live = this.lives.get(binding.threadId);
    if (live && !live.closed) return Promise.resolve(live);
    const pending = this.starting.get(binding.threadId);
    if (pending) return pending;
    const start = (async () => {
      const nativeId = this.nativeIn(binding);
      if (await this.sdk.openElsewhere(nativeId)) throw Error('This Claude session is open in another Claude process.');
      const inbox = new Inbox();
      const session: Live = { key: binding.threadId, nativeId, epoch: crypto.randomUUID(), inbox, pending: new Map(), steers: new Map(), turn: [], interrupting: false,
        closed: false, approvals: new Map(), inputs: new Map(), query: undefined as unknown as Query };
      const canUseTool: CanUseTool = (tool, input, options) => this.permission(session, tool, input, options);
      // Restore the settings this thread last ran with or chose from Discord.
      const effort = ['low', 'medium', 'high', 'xhigh', 'max'].find(e => e === binding.reasoningEffort) as Options['effort'];
      // Without the preset the SDK sends only a minimal system prompt, not Claude Code's own.
      session.query = await this.sdk.query(inbox, { cwd: binding.cwd, resume: nativeId, canUseTool,
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        permissionMode: this.modes.get(binding.threadId) ?? this.settings.permissionMode ?? 'default', settingSources: ['user', 'project', 'local'],
        ...(this.settings.allowBypassPermissions ? { allowDangerouslySkipPermissions: true } : {}),
        ...(this.settings.allowedTools?.length ? { allowedTools: this.settings.allowedTools } : {}),
        ...(binding.model ? { model: binding.model } : {}), ...(effort ? { effort } : {}) });
      this.lives.set(binding.threadId, session);
      void this.pump(session);
      return session;
    })();
    this.starting.set(binding.threadId, start);
    return start.finally(() => this.starting.delete(binding.threadId));
  }

  private async pump(live: Live): Promise<void> {
    let reason = 'The Claude session ended.';
    try {
      for await (const message of live.query) {
        if (live.closed) break;
        await this.host.serial(async () => { if (!live.closed) this.handle(live, message); });
      }
    } catch (error) {
      reason = 'The Claude session stopped: ' + (error instanceof Error ? error.message : String(error));
      this.log(reason);
    }
    await this.host.serial(async () => this.close(live, reason)).catch(() => {});
  }

  private binding(live: Live): Binding | undefined {
    const b = this.store.binding(live.key);
    return b && this.owns(b) && this.host.eligible(b) ? b : undefined;
  }
  private model(binding: Binding): SessionResponse['model'] {
    return binding.model ? { name: binding.model, effort: binding.reasoningEffort ?? null } : undefined;
  }
  private publish(binding: Binding, inputId: string, response: SessionResponse): void {
    // The bridge owns this progress, so a repeated working or waiting text is a real update.
    const source = inputId.startsWith(bridgeTurn) ? { turnId: inputId.slice(bridgeTurn.length) } : { messageId: inputId };
    try { this.store.publishResponse(binding, source, response, true); }
    catch (error) { this.log('Claude SDK response for ' + inputId + ': ' + error); }
  }
  /**
   * Message uuids this SDK message belongs to, in send order: its own `user_message_uuids`,
   * else the running turn's (some assistant messages carry none). Unknown uuids are dropped,
   * never guessed, so an answer cannot land on an unrelated card.
   */
  private targets(live: Live, uuids: string[] | undefined, single: string | undefined): string[] {
    const own = uuids?.length ? uuids : single ? [single] : live.turn;
    return own.filter(u => live.pending.has(u) || live.steers.has(u));
  }
  private inputFor(live: Live, uuid: string): string { return live.pending.get(uuid) ?? live.steers.get(uuid)!; }
  /** True while an unanswered steer will carry this input's answer. */
  private awaitingSteer(live: Live, inputId: string): boolean { return [...live.steers.values()].includes(inputId); }
  private running(live: Live): boolean { return live.turn.length > 0 || live.pending.size > 0 || live.steers.size > 0; }
  private saveStatus(live: Live, update: (status: HarnessStatus) => void): void {
    const status: HarnessStatus = structuredClone(this.statuses.get(live.key) ?? { reportedAt: Math.floor(Date.now() / 1000) });
    update(status);
    status.reportedAt = Math.floor(Date.now() / 1000);
    this.statuses.set(live.key, status);
  }

  private handle(live: Live, message: SDKMessage): void {
    const binding = this.binding(live);
    if (message.type === 'system' && (message.subtype === 'init' || message.subtype === 'status')) {
      // Claude reports its mode at each turn and whenever it changes, for example after a plan is approved.
      const mode = (message as { permissionMode?: unknown }).permissionMode;
      if (typeof mode === 'string' && Object.hasOwn(permissionModes, mode)) this.modes.set(live.key, mode as PermissionModeName);
    }
    if (message.type === 'system' && message.subtype === 'init') {
      // Each turn starts with an init that names the messages it answers.
      live.turn = ((message as { user_message_uuids?: string[] }).user_message_uuids ?? []).filter(u => live.pending.has(u) || live.steers.has(u));
      this.saveStatus(live, s => { s.model = { id: message.model }; });
      let current = binding;
      if (binding && binding.model !== message.model) {
        current = { ...binding, model: message.model, reasoningEffort: live.selected?.effort ?? binding.reasoningEffort ?? null };
        this.store.saveBinding(current);
      }
      const target = live.turn.at(-1);
      if (current && target && !live.approvals.size) { this.publish(current, this.inputFor(live, target), { status: 'working', text: 'Working…', model: this.model(current) }); void this.host.flush(); }
      return;
    }
    if (message.type === 'rate_limit_event') {
      // The typed fields carry utilization only near a limit; the CLI also sends every window
      // under the undocumented `unifiedWindows`, read here defensively.
      const info = message.rate_limit_info as typeof message.rate_limit_info & { unifiedWindows?: unknown };
      const reported: Array<[string, unknown, unknown]> = [[info.rateLimitType ?? '', info.utilization, info.resetsAt]];
      if (info.unifiedWindows && typeof info.unifiedWindows === 'object') {
        for (const [id, w] of Object.entries(info.unifiedWindows as Record<string, unknown>)) {
          if (w && typeof w === 'object') reported.push([id, (w as { utilization?: unknown }).utilization, (w as { resetsAt?: unknown }).resetsAt]);
        }
      }
      const updates = reported.flatMap(([id, used, resetsAt]) => {
        const window = windows[id];
        if (!window || typeof used !== 'number' || !Number.isFinite(used)) return [];
        const resets = typeof resetsAt === 'number' && Number.isFinite(resetsAt) && resetsAt > 0 ? Math.floor(resetsAt > 1e11 ? resetsAt / 1000 : resetsAt) : null;
        return [{ id, ...(window.label ? { label: window.label } : {}), usedPercent: Math.max(0, Math.min(100, used * 100)), windowMins: window.mins, resetsAt: resets }];
      });
      if (updates.length) this.saveStatus(live, s => {
        const limits = (s.limits ?? []).filter(l => !updates.some(u => u.id === l.id));
        s.limits = [...limits, ...updates].sort((a, b) => Object.keys(windows).indexOf(a.id) - Object.keys(windows).indexOf(b.id)).slice(0, 4);
      });
      return;
    }
    if (!binding) return;
    if (message.type === 'user' && typeof message.message?.content === 'string') {
      // A local slash command such as `/compact` reports here and ends with an empty result.
      const output = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(message.message.content)?.[1]?.trim();
      if (output) live.localOutput = output;
      return;
    }
    if (message.type === 'system' && message.subtype === 'notification' && (message as { key?: string }).key === 'stop-hook-block-cap') {
      // Claude ends a turn anyway after its Stop hooks (the goal check) block it too many times in a row.
      live.goalBlocked = true;
      return;
    }
    if (message.type === 'system' && message.subtype === 'status' && (message as { status?: string | null }).status === 'compacting') {
      // Compaction runs before the turn's init, so the card is the latest waiting message's.
      const target = live.turn.at(-1) ?? [...live.pending.keys()].at(-1);
      if (target) this.publish(binding, this.inputFor(live, target), { status: 'working', text: 'Compacting the conversation…', model: this.model(binding) });
      void this.host.flush();
      return;
    }
    if (message.type === 'assistant' && message.parent_tool_use_id === null) {
      const [target] = this.targets(live, message.user_message_uuids, message.user_message_uuid).slice(-1);
      if (target) this.publish(binding, this.inputFor(live, target), { status: 'working', text: activity(message), model: this.model(binding) });
      void this.host.flush();
      return;
    }
    if (message.type === 'result') {
      const targets = this.targets(live, message.user_message_uuids, message.user_message_uuid);
      live.turn = [];
      const failed = message.is_error || message.subtype !== 'success';
      const text = message.subtype === 'success' ? message.result || live.localOutput || '' : '';
      live.localOutput = undefined;
      // An interrupt that lands after Claude finished leaves a normal answer; show it as complete.
      const interrupted = live.interrupting && (failed || !text.trim());
      const status = interrupted ? 'interrupted' : failed ? 'failed' : 'complete';
      const error = failed && !interrupted ? (message.subtype !== 'success' && message.errors?.length ? message.errors.join('; ') : message.subtype) : undefined;
      // One card per Discord input: a steer answers on the card of the input it steered.
      const inputs: string[] = [];
      for (const uuid of targets) {
        const inputId = this.inputFor(live, uuid);
        live.pending.delete(uuid);
        live.steers.delete(uuid);
        if (!inputs.includes(inputId)) inputs.push(inputId);
      }
      inputs.forEach((inputId, i) => {
        // The steer aborted this turn and runs next; its answer will complete the card.
        if (this.awaitingSteer(live, inputId)) return this.publish(binding, inputId, { status: 'working', text: 'Steering…', model: this.model(binding) });
        this.publish(binding, inputId, i === inputs.length - 1 ? { status, text, model: this.model(binding), ...(error ? { error } : {}) }
          : { status: 'complete', text: 'Answered together with a later message in this thread.', model: this.model(binding) });
      });
      live.interrupting = false;
      const prior = this.store.tokenUsage(binding.threadId);
      const u = message.usage;
      const input = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      if (Number.isSafeInteger(input) && Number.isSafeInteger(u.output_tokens)) {
        const total = { inputTokens: (prior?.total.inputTokens ?? 0) + input, outputTokens: (prior?.total.outputTokens ?? 0) + u.output_tokens, totalTokens: 0 };
        total.totalTokens = total.inputTokens + total.outputTokens;
        this.store.saveTokenUsage(binding.threadId, { total, reportedAt: Math.floor(Date.now() / 1000) });
      }
      this.settleGoal(live, binding, targets, interrupted || failed);
      const window = Object.values(message.modelUsage ?? {}).map(m => m.contextWindow).find(n => Number.isSafeInteger(n) && n > 0);
      this.saveStatus(live, s => {
        if (Number.isFinite(message.total_cost_usd) && message.total_cost_usd >= 0) s.costUsd = message.total_cost_usd;
        if (window) s.context = { usedPercent: s.context?.usedPercent ?? null, windowTokens: window };
      });
      void this.host.flush();
    }
  }

  private permission(live: Live, tool: string, input: Record<string, unknown>, options: Parameters<CanUseTool>[2]): Promise<PermissionResult> {
    const deny = (message: string): PermissionResult => ({ behavior: 'deny', message });
    return new Promise<PermissionResult>(resolve => {
      void this.host.serial(async () => {
        const binding = this.binding(live);
        if (live.closed || !binding || options.signal.aborted) return resolve(deny('The Discord session is unavailable.'));
        const approval = this.store.addApproval(live.epoch, { id: options.toolUseID, ...this.request(binding, tool, input, options) }, binding.channelId);
        live.approvals.set(approval.token, resolve);
        live.inputs.set(approval.token, input);
        this.publishApproval(approval.token, binding);
        const target = live.turn.at(-1) ?? [...live.pending.keys()].at(-1);
        if (target) this.publish(binding, this.inputFor(live, target), { status: 'waiting', text: 'Waiting for your response…', model: this.model(binding) });
        options.signal.addEventListener('abort', () => void this.host.serial(async () => {
          live.inputs.delete(approval.token);
          if (!live.approvals.delete(approval.token)) return;
          if (this.store.approvalState(approval.token, 'expired')) this.publishApproval(approval.token, binding);
          resolve(deny('The request was cancelled.'));
          if (!live.closed) this.resumeWorking(live, binding);
        }), { once: true });
        void this.host.flush();
      }).catch(() => resolve(deny('Diswarm could not relay this permission request.')));
    });
  }
  /**
   * The Discord prompt for one `canUseTool` call. Claude's questions use the answer form and its
   * plan gets a plan review; any other tool is a one-time approval, optionally with Claude's own
   * suggested rule offered for this session only.
   */
  private request(binding: Binding, tool: string, input: Record<string, unknown>, options: Parameters<CanUseTool>[2]): { method: string; params: Record<string, unknown> } {
    const threadId = binding.threadId;
    const questions = tool === 'AskUserQuestion' ? askedQuestions(input) : undefined;
    if (questions) return { method: 'item/tool/requestUserInput', params: { threadId, questions: questions.map((q, i) => ({ id: String(i),
      header: compact(q.header || 'Question ' + (i + 1), 45), question: compact(q.question, 1000), multiSelect: q.multiSelect,
      options: q.options.map(o => ({ label: compact(o.label, 100), description: compact(o.description, 300) })) })) } };
    if (tool === 'ExitPlanMode' && typeof input.plan === 'string') return { method: 'harness/plan', params: { threadId, plan: compact(input.plan, 60000) } };
    const request = { tool: compact(tool, 256), description: compact(options.title ?? options.decisionReason ?? 'Use ' + tool, 16384),
      preview: compact(JSON.stringify(input, null, 2) ?? '', 65536) };
    // Claude suggests rules that would avoid asking again; keep them to this session, never a settings file.
    const suggestions = (options.suggestions ?? []).filter(s => s.type === 'addRules' && s.behavior === 'allow' || s.type === 'addDirectories' || s.type === 'setMode')
      .map(s => ({ ...s, destination: 'session' as const }));
    const sessionRule = suggestions.map(s => s.type === 'addRules' ? s.rules.map(r => r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName).join(', ')
      : s.type === 'setMode' ? 'permission mode ' + s.mode : s.type === 'addDirectories' ? 'access to ' + s.directories.join(', ') : '').join('; ');
    return { method: 'harness/permission', params: { threadId, request, ...(suggestions.length ? { suggestions, sessionRule: compact(sessionRule, 1000) } : {}) } };
  }
  /** The SDK verdict for one Discord decision. Throws before anything is recorded when the answer is unusable. */
  private verdict(packet: { method: string; params?: Record<string, any> }, response: ApprovalResponse, input: Record<string, unknown>, toolUseID: string): PermissionResult {
    const { method, params = {} } = packet;
    if (method === 'item/tool/requestUserInput') {
      if (response.action === 'skip') return { behavior: 'deny', message: 'The user skipped these questions from Discord.', toolUseID };
      const asked = askedQuestions(input);
      if (response.action !== 'answer' || !asked) throw Error('This question cannot be answered from this thread.');
      const answers = Object.fromEntries(asked.map((q, i) => [q.question, chosen(q, response.answers?.[String(i)])]));
      return { behavior: 'allow', updatedInput: { ...input, answers }, toolUseID };
    }
    if (method === 'harness/plan') {
      if (response.action === 'decline') return { behavior: 'deny', message: 'The user wants to keep planning. Revise the plan or ask what to change.', toolUseID };
      if (response.action === 'acceptEdits') return { behavior: 'allow', updatedInput: input, toolUseID,
        updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] };
      if (response.action === 'accept') return { behavior: 'allow', updatedInput: input, toolUseID };
      throw Error('This plan cannot be answered from this thread.');
    }
    if (response.action === 'accept') return { behavior: 'allow', toolUseID };
    if (response.action === 'acceptForSession' && params.suggestions?.length) return { behavior: 'allow', toolUseID, updatedPermissions: params.suggestions };
    if (response.action === 'decline') return { behavior: 'deny', message: 'Declined from Discord.', toolUseID };
    throw Error('This permission cannot be answered from this thread.');
  }
  /** Once no permission is open, the waiting card goes back to working. */
  private resumeWorking(live: Live, binding: Binding): void {
    const target = live.turn.at(-1);
    if (!live.approvals.size && target) this.publish(binding, this.inputFor(live, target), { status: 'working', text: 'Working…', model: this.model(binding) });
  }
  private publishApproval(token: string, b: Binding): void {
    const delivery = approvalDelivery(this.store.approval(token)!, b);
    this.store.enqueue('approval:' + token, b.channelId, delivery);
    this.store.revise('approval:' + token, delivery);
  }

  readonly approvals = {
    current: (binding: Binding, approval: Approval) => this.lives.get(binding.threadId)?.epoch === approval.epoch,
    decide: async (binding: Binding, approval: Approval, response: ApprovalResponse) => {
      const live = this.lives.get(binding.threadId);
      const resolve = live?.approvals.get(approval.token);
      const packet = JSON.parse(approval.packet);
      const offered = response.privateReview === undefined ? approvalControls(approval).some(o => o === response.action)
        : response.privateReview === approval.packet && reviewOptions(packet).some(o => o.action === response.action);
      if (!live || live.closed || !resolve || live.epoch !== approval.epoch || approval.threadId !== binding.threadId || approval.state !== 'pending'
          || !offered || (this.owner !== response.actor))
        throw Error('This permission cannot be answered from this thread.');
      const result = this.verdict(packet, response, live.inputs.get(approval.token) ?? {}, JSON.parse(approval.rpcId));
      if (!this.store.approvalState(approval.token, 'submitted', response.receipt)) throw Error('This permission was already handled.');
      live.approvals.delete(approval.token);
      live.inputs.delete(approval.token);
      resolve(result);
      this.store.approvalState(approval.token, 'resolved');
      this.publishApproval(approval.token, binding);
      this.resumeWorking(live, binding);
      void this.host.flush();
    },
  };

  async drain(binding: Binding): Promise<void> {
    if (!this.owns(binding) || !this.host.eligible(binding)) return;
    const ready = this.store.readyInputs(binding.threadId).filter(i => i.state === 'new');
    if (!ready.length) return;
    const live = await this.ensure(binding);
    for (const input of ready) {
      const images = (JSON.parse(input.images) as { url: string }[]).flatMap(image => {
        const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(image.url);
        return match ? [{ type: 'image' as const, source: { type: 'base64' as const, media_type: match[1] as 'image/png', data: match[2]! } }] : [];
      });
      const id = messageUuid(input.id);
      this.store.inputState(input.id, 'submitting', live.epoch);
      live.pending.set(id, input.id);
      // Claude runs a slash command only when it starts the message, so a known command goes without the sender header.
      const body = input.text.replace(discordHeader, '');
      const command = await this.isCommand(live, body);
      const text = command ? body : input.text;
      if (command && /^\/goal(\s|$)/.test(body)) this.noteGoalCommand(binding, body.slice(5).trim(), id);
      live.inbox.push({ type: 'user', uuid: id as `${string}-${string}-${string}-${string}-${string}`, parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'text', text }, ...images] } });
      this.store.inputState(input.id, 'queued', live.epoch);
    }
  }

  /** True when the text starts with a slash command this Claude process lists, such as `/goal` or a skill. */
  private async isCommand(live: Live, text: string): Promise<boolean> {
    const name = /^\/([A-Za-z0-9][\w:.-]*)(?:\s|$)/.exec(text)?.[1];
    if (!name) return false;
    live.commands ??= (async () => {
      try {
        const commands = await Promise.race([live.query.supportedCommands(),
          new Promise<never>((_, reject) => setTimeout(() => reject(Error('timeout')), 5000))]);
        return new Set(commands.map(c => c.name));
      } catch (error) {
        this.log('Claude slash commands: ' + error);
        live.commands = undefined;
        return new Set<string>();
      }
    })();
    return (await live.commands).has(name);
  }

  private uncertain(binding: Binding, id: string): void {
    this.store.inputState(id, 'unknown');
    this.store.enqueue('uncertain:' + id, binding.channelId, { content: 'The Claude session stopped before it answered Discord message ' + id + '. It may already have acted on it.' });
  }
  private retire(binding: Binding, epoch?: string): void {
    for (const i of this.store.pendingInputs(binding.threadId)) {
      if ((i.state === 'submitting' || i.state === 'queued') && (!epoch || i.queueId === epoch)) this.uncertain(binding, i.id);
    }
    for (const a of this.store.pendingApprovals()) {
      if (a.threadId === binding.threadId && (!epoch || a.epoch === epoch) && this.store.approvalState(a.token, 'expired')) this.publishApproval(a.token, binding);
    }
  }
  private close(live: Live, reason: string): void {
    if (live.closed) return;
    live.closed = true;
    if (this.lives.get(live.key) === live) this.lives.delete(live.key);
    this.generation = crypto.randomUUID();
    live.inbox.close();
    for (const resolve of live.approvals.values()) resolve({ behavior: 'deny', message: reason });
    live.approvals.clear();
    live.inputs.clear();
    try { live.query.close(); } catch { /* Already closed. */ }
    const binding = this.store.binding(live.key);
    if (binding) {
      // Inputs Claude already acknowledged end with the reason; unacknowledged ones become uncertain.
      for (const inputId of new Set([...live.pending.values(), ...live.steers.values()])) {
        if (this.store.input(inputId)?.state === 'delivered') this.publish(binding, inputId, { status: 'failed', text: '', error: reason, model: this.model(binding) });
      }
      live.pending.clear();
      live.steers.clear();
      live.turn = [];
      this.retire(binding, live.epoch);
    }
    void this.host.flush();
  }

  async stopTurn(binding: Binding): Promise<SteerStatus> {
    const live = this.lives.get(binding.threadId);
    if (!live || live.closed || !this.running(live)) throw Error('No Claude turn is running in this thread.');
    live.interrupting = true;
    try { await live.query.interrupt(); return 'Accepted'; }
    catch { return 'Unconfirmed'; }
  }
  async steer(binding: Binding, request: TurnControl): Promise<SteerStatus> {
    const live = this.lives.get(binding.threadId);
    if (!request.text?.trim()) throw Error('Steering needs a message.');
    if (this.steered.has(request.interactionId)) return 'Accepted';
    // The steer answers on the card of the message being worked on, else the latest one waiting.
    const current = live && !live.closed ? live.turn.at(-1) ?? [...live.pending.keys()].at(-1) : undefined;
    if (!live || !current) throw Error('No Claude turn is running. Send a message instead.');
    this.steered.add(request.interactionId);
    if (this.steered.size > 500) this.steered.delete(this.steered.values().next().value!);
    const id = messageUuid('steer:' + request.interactionId);
    live.steers.set(id, this.inputFor(live, current));
    // Claude reads the steer only after an open permission request is answered, so the steer declines it.
    for (const [token, resolve] of live.approvals) {
      live.approvals.delete(token);
      live.inputs.delete(token);
      resolve({ behavior: 'deny', message: 'The user steered the turn from Discord instead of answering.' });
      if (this.store.approvalState(token, 'expired')) this.publishApproval(token, binding);
    }
    void this.host.flush();
    live.inbox.push({ type: 'user', uuid: id as `${string}-${string}-${string}-${string}-${string}`,
      parent_tool_use_id: null, priority: 'now',
      message: { role: 'user', content: `[Discord steer: ${request.name.replace(/[\r\n]/g, ' ')}; user ID: ${request.actor}]\n${request.text}` } });
    return 'Accepted';
  }

  /** Send a prompt the bridge makes itself, such as `/goal …` from the goal card. Its card is keyed by the turn. */
  private async command(binding: Binding, text: string): Promise<string> {
    if (!this.owns(binding) || !this.host.eligible(binding)) throw Error('This project is outside the configured projectRoots');
    const live = await this.ensure(binding);
    const id = crypto.randomUUID();
    live.pending.set(id, bridgeTurn + id);
    live.inbox.push({ type: 'user', uuid: id as `${string}-${string}-${string}-${string}-${string}`, parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'text', text }] } });
    this.publish(binding, bridgeTurn + id, { status: 'working', text: 'Sent `' + compact(text.split('\n')[0]!, 80) + '`…', model: this.model(binding) });
    void this.host.flush();
    return id;
  }
  /** A `/goal` sent to Claude, from the goal card or typed in the thread, starts or ends the tracked goal. */
  private noteGoalCommand(binding: Binding, argument: string, trigger: string, publish = true): void {
    if (!argument) return;
    if (/^(clear|stop|off|reset|none|cancel)$/i.test(argument)) this.goalRuns.set(binding.threadId, null);
    else {
      const now = Math.floor(Date.now() / 1000);
      this.goalRuns.set(binding.threadId, { trigger, tokensAtStart: this.store.tokenUsage(binding.threadId)?.total.totalTokens ?? 0,
        goal: { threadId: binding.threadId, objective: argument, status: 'active', tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: now, updatedAt: now } });
    }
    // The goal card's own actions publish their result; a typed `/goal` updates the card here.
    if (publish) void this.goals.read(binding, true).catch(() => {});
  }
  private currentGoal(binding: Binding): ThreadGoal | null {
    const run = this.goalRuns.get(binding.threadId);
    if (run === null) return null;
    // After a bridge restart the last published goal is the record; Claude keeps the goal in the session.
    if (!run) return this.store.goalCard(binding.threadId)?.goal ?? null;
    const now = Math.floor(Date.now() / 1000);
    const used = Math.max(0, (this.store.tokenUsage(binding.threadId)?.total.totalTokens ?? 0) - run.tokensAtStart);
    return { ...run.goal, tokensUsed: run.goal.status === 'active' ? used : run.goal.tokensUsed,
      timeUsedSeconds: run.goal.status === 'active' ? Math.max(0, now - run.goal.createdAt) : run.goal.timeUsedSeconds, updatedAt: now };
  }
  /**
   * While a goal is active, Claude's goal check blocks every stop until it judges the condition met
   * or unreachable. So a turn that ends normally after the goal was sent ends the goal, and one that
   * Claude ended at its Stop hook cap leaves it blocked. An interrupted or failed turn leaves it active.
   */
  private settleGoal(live: Live, binding: Binding, answered: string[], unfinished: boolean): void {
    const blocked = live.goalBlocked;
    live.goalBlocked = false;
    let run = this.goalRuns.get(binding.threadId);
    const stored = this.store.goalCard(binding.threadId)?.goal;
    if (run === undefined && stored?.status === 'active') {
      // Resume tracking a goal published before a bridge restart.
      run = { goal: stored, tokensAtStart: (this.store.tokenUsage(binding.threadId)?.total.totalTokens ?? 0) - stored.tokensUsed };
      this.goalRuns.set(binding.threadId, run);
    }
    if (!run || run.goal.status !== 'active') return;
    // Turns that ended before the goal command's own turn are not checked against the goal.
    if (run.trigger) {
      if (!answered.includes(run.trigger)) return;
      run.trigger = undefined;
    }
    if (unfinished) return;
    run.goal = { ...this.currentGoal(binding)!, status: blocked ? 'blocked' : 'complete' };
    this.goals.read(binding, true).catch(() => {});
  }
  private goalBackend(): GoalBackend {
    return {
      name: 'Claude', epoch: 'claude', connected: true, limited: true,
      get: async binding => this.currentGoal(binding),
      set: async (binding, change) => {
        const objective = change.objective?.trim();
        if (!objective) throw Error('Claude goals can only be created or cleared.');
        const id = await this.command(binding, '/goal ' + objective);
        this.noteGoalCommand(binding, objective, id, false);
        return this.currentGoal(binding)!;
      },
      clear: async binding => {
        const goal = this.currentGoal(binding);
        const had = !!goal && goal.status !== 'complete';
        const id = await this.command(binding, '/goal clear');
        this.noteGoalCommand(binding, 'clear', id, false);
        return had;
      },
    };
  }

  async permissionMode(binding: Binding, mode: string): Promise<string> {
    if (!Object.hasOwn(permissionModes, mode)) throw Error('Choose default, acceptEdits, plan, dontAsk or bypassPermissions.');
    if (mode === 'bypassPermissions' && !this.settings.allowBypassPermissions) throw Error('Bypass permissions is off. Set "allowBypassPermissions": true under harnesses.claudeSdk to allow it.');
    if (!this.owns(binding) || !this.host.eligible(binding)) throw Error('This project is outside the configured projectRoots');
    const live = await this.ensure(binding);
    await live.query.setPermissionMode(mode as PermissionModeName);
    this.modes.set(binding.threadId, mode as PermissionModeName);
    return 'Permission mode: ' + permissionModes[mode as PermissionModeName] + '. It applies from the next tool call.';
  }

  async usage(binding?: Binding) {
    if (!binding) {
      const latest = [...this.statuses.values()].sort((a, b) => b.reportedAt - a.reportedAt)[0];
      return usageReportCard(statusUsageReport(this.name, latest, false));
    }
    const live = this.lives.get(binding.threadId);
    if (live && !live.closed) {
      try {
        const context = await Promise.race([live.query.getContextUsage(),
          new Promise<never>((_, reject) => setTimeout(() => reject(Error('timeout')), 3000))]);
        if (Number.isFinite(context.percentage)) this.saveStatus(live, s => {
          s.context = { usedPercent: Math.max(0, Math.min(100, context.percentage)), windowTokens: Number.isSafeInteger(context.maxTokens) && context.maxTokens > 0 ? context.maxTokens : s.context?.windowTokens ?? null };
        });
      } catch (error) { this.log('Claude context usage: ' + error); }
    }
    const report = statusUsageReport(this.name, this.statuses.get(binding.threadId), true);
    report.session = this.store.tokenUsage(binding.threadId) ?? null;
    if (!this.statuses.has(binding.threadId)) report.empty = 'Usage appears after the session answers its first message.';
    return usageReportCard(report);
  }

  private modelCatalog(): ModelCatalog {
    const check = (epoch: string) => { if (epoch !== this.generation) throw Error('The Claude session restarted. Run `/diswarm model` again.'); };
    const option = (m: ModelInfo): ModelOption => ({ id: m.value, model: m.value, displayName: m.displayName, description: m.description, hidden: false,
      supportedReasoningEfforts: (m.supportedEffortLevels ?? []).map(e => ({ reasoningEffort: e, description: '' })), defaultReasoningEffort: '' });
    return {
      name: this.name,
      epoch: () => this.generation,
      check,
      read: async (binding, epoch) => {
        check(epoch);
        if (!this.owns(binding) || !this.host.eligible(binding)) throw Error('This project is outside the configured projectRoots');
        const live = await this.ensure(binding);
        check(epoch);
        this.catalog = await live.query.supportedModels();
        check(epoch);
        const reported = live.selected?.model ?? this.statuses.get(binding.threadId)?.model?.id ?? binding.model ?? null;
        // Several aliases can resolve to one model ('default' and 'opus'); prefer an exact value, then a named alias.
        const row = this.catalog.find(m => m.value === reported) ?? this.catalog.find(m => m.resolvedModel === reported && m.value !== 'default')
          ?? this.catalog.find(m => m.resolvedModel === reported);
        return { model: row?.value ?? reported, effort: live.selected?.effort ?? binding.reasoningEffort ?? null, provider: null };
      },
      list: async (_current, epoch) => { check(epoch); return this.catalog.map(option); },
      apply: async (binding, choice, epoch) => {
        check(epoch);
        const live = this.lives.get(binding.threadId);
        if (!live || live.closed) throw Error('The Claude session is not running.');
        await live.query.setModel(choice.model);
        if (choice.effort !== null) await live.query.applyFlagSettings({ effortLevel: choice.effort as 'low' });
        live.selected = { model: choice.model, effort: choice.effort ?? live.selected?.effort ?? null };
      },
    };
  }
}
