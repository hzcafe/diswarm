import { experimentalUsage, claudeSdkModule, denyPermission, Inbox, seededUuid } from './claude-query.js';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { CanUseTool, ElicitationRequest, ElicitationResult, ModelInfo, Options, PermissionResult, Query, SDKMessage, SDKRateLimitInfo, SDKSessionInfo, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { decisionOffered, PermissionRelay, publishApprovalCard } from './permission-relay.js';
import { statusUsageReport, type HarnessStatus } from './harness-status.js';
import { Goals, type GoalBackend } from './goals.js';
import { Models, type ModelCatalog, type ModelOption } from './models.js';
import { compact, inline, inputNotice } from './render.js';
import { usageReportCard } from './usage.js';
import { maxUsageContinuations, UsageContinuations, type UsageContinuation } from './usage-continuations.js';
import type { ApprovalResponse, SessionHarness, TurnControl } from './session-harness.js';
import type { Bridge } from './bridge.js';
import type { Approval, SteerStatus, Store } from './store.js';
import type { Binding, Packet, SessionResponse, ThreadGoal } from './types.js';
import { reviewedResponse } from './approval-options.js';
import type { ClaudeSdkConfig } from './harness-config.js';
export type { ClaudeSdkConfig };

export const claudeSdkHarness = { id: 'claude-sdk', name: 'Claude Code SDK' } as const;
const otherClaudeHarnesses = ['claude-swarm', 'claude'];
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
  const { load, query } = claudeSdkModule(config.executable);
  return {
    query,
    async listSessions(options) { return (await load()).listSessions(options); },
    openElsewhere: openInClaudeProcess,
  };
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
  latest?: { uuid: string; cursor: string };
  resetsAt?: number;
  limitedTurn?: { uuid: string; inputId: string; attempt: number };
  rateErrors: Set<string>;
  interrupting: boolean;
  closed: boolean;
  selected?: { model: string; effort: string | null };
  /** Open permission requests, with the tool input a question's answers are added to. */
  approvals: PermissionRelay;
  /** Slash command names this Claude process accepts, read once per process. */
  commands?: Promise<Set<string>>;
  /** Set when Claude reports that Stop hooks blocked the running turn too many times. */
  goalBlocked?: boolean;
  /** Output of a local slash command such as `/compact` in the running turn. */
  localOutput?: string;
  /** Tokens of each response in the turn now running, until its result reports the turn's total. */
  responses: Map<string, number>;
  /** Sub-agents Claude started and has not heard back from, by the tool call that started each. */
  agents: Map<string, string>;
  /** What Claude last wrote without calling a tool: the answer it is about to end the turn with. */
  said: string;
}

const permissionModes = { default: 'Default (ask before edits and commands)', acceptEdits: 'Accept edits (edit files without asking)',
  plan: 'Plan (read and plan only)', dontAsk: 'Do not ask (deny anything not already allowed)',
  bypassPermissions: 'Bypass permissions (every tool runs without asking)' } as const;
type PermissionModeName = keyof typeof permissionModes;

interface GoalRun {
  goal: ThreadGoal; tokensAtStart: number; trigger?: string;
  /**
   * The bridge cleared Claude's own goal, to pause it or because its token budget ran out. Claude
   * is no longer pursuing it, so new turns do not reactivate it. Resume sends the goal again.
   */
  held?: true;
}
const heldGoalMeta = 'claude-sdk:goal-held:';
/** The input a session is working on, saved for the length of its turn so a restarted bridge knows what was cut off. */
const runningTurnMeta = 'claude-sdk:running-turn:';
const modeMeta = 'claude-sdk:mode:';
const statusMeta = 'claude-sdk:status:';
const grantsMeta = 'claude-sdk:session-grants:';
interface SessionGrants { tools: string[]; directories: string[] }
const restartDelayMs = 500;
/** How long a continuation after a restart keeps trying while the previous Claude process still holds the session. */
const restartGraceMs = 20_000;
/** A continued turn that ran this long before the next restart was working, so that restart starts the count of three again. */
const restartSettledMs = 10 * 60_000;
interface CutOffTurn { inputId: string; cursor: string; attempt: number; since?: number }
/** Every token a response consumed, cached input included. */
function responseTokens(usage: unknown): number {
  const u = (usage ?? {}) as Record<string, unknown>;
  const total = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens']
    .reduce((sum, key) => sum + (typeof u[key] === 'number' ? u[key] as number : 0), 0);
  return Number.isSafeInteger(total) && total > 0 ? total : 0;
}

const discoveryMs = 15_000;
const discoveryMeta = 'claude-sdk:discover-since';

/** Response cards for prompts the bridge sends itself (not a Discord message) are keyed by turn. */
const bridgeTurn = 'claude-turn:';
const agentCard = (toolUseId: string) => bridgeTurn + 'agent-' + toolUseId;
/** How Claude tells itself that a Stop hook, such as a goal's check, refused to let the turn end. */
const stopHookFeedback = 'Stop hook feedback:';
/**
 * A sub-agent's report as Claude Code hands it back: a notice to the model, the report indented
 * under it, then bookkeeping lines at column zero. Shows only the report. Text in another shape is shown as it is.
 */
export function agentReport(text: string): string {
  const framed = /The report follows:\n([\s\S]*)$/.exec(text)?.[1];
  if (framed === undefined) return text.trim();
  const lines = framed.split('\n');
  const end = lines.findIndex(line => /^(agentId:|<usage>)/.test(line));
  return (end < 0 ? lines : lines.slice(0, end)).map(line => line.replace(/^ {2}/, '')).join('\n').trim();
}
const discordHeader = /^\[Discord: [^\n]*\]\n/;

/** A deterministic RFC 4122-shaped ID for one Discord input. */
export function messageUuid(inputId: string): string {
  return seededUuid('diswarm-input:' + inputId);
}

type Limit = NonNullable<HarnessStatus['limits']>[number];
function mergedLimits(known: Limit[] | undefined, updates: Limit[]): Limit[] {
  const kept = (known ?? []).filter(l => !updates.some(u => u.id === l.id));
  return [...kept, ...updates].sort((a, b) => Object.keys(windows).indexOf(a.id) - Object.keys(windows).indexOf(b.id)).slice(0, 4);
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
  /** The mode a session last ran in, kept only while it differs from the configured default so a config change still applies. */
  private savedMode(threadId: string): PermissionModeName {
    const usual = this.settings.permissionMode ?? 'default';
    const saved = this.store.getMeta(modeMeta + threadId);
    if (!saved || !Object.hasOwn(permissionModes, saved)) return usual;
    return saved === 'bypassPermissions' && !this.settings.allowBypassPermissions ? usual : saved as PermissionModeName;
  }
  /**
   * What an approver allowed for the rest of a session. Claude keeps such a rule only in its
   * process, so it is stored here and handed to the next process, as the Codex daemon keeps its own.
   */
  private grants(threadId: string): SessionGrants {
    try {
      const saved = JSON.parse(this.store.getMeta(grantsMeta + threadId) || '{}') as Partial<SessionGrants>;
      const strings = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.length > 0) : [];
      return { tools: strings(saved.tools), directories: strings(saved.directories) };
    } catch { return { tools: [], directories: [] }; }
  }
  private rememberGrants(threadId: string, suggestions: unknown): void {
    const grants = this.grants(threadId);
    for (const s of Array.isArray(suggestions) ? suggestions as Array<{ type?: string; behavior?: string; rules?: Array<{ toolName: string; ruleContent?: string }>; directories?: string[] }> : []) {
      if (s.type === 'addRules' && s.behavior === 'allow') grants.tools.push(...(s.rules ?? []).map(r => r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName));
      if (s.type === 'addDirectories') grants.directories.push(...(s.directories ?? []));
    }
    // The newest two hundred of each are kept, so the record cannot grow without bound.
    const latest = (values: string[]) => [...new Set(values)].slice(-200);
    this.store.setMeta(grantsMeta + threadId, JSON.stringify({ tools: latest(grants.tools), directories: latest(grants.directories) }));
  }
  private saveMode(threadId: string, mode: PermissionModeName): void {
    const next = mode === (this.settings.permissionMode ?? 'default') ? '' : mode;
    if ((this.store.getMeta(modeMeta + threadId) ?? '') !== next) this.store.setMeta(modeMeta + threadId, next);
  }
  private discovery?: ReturnType<typeof setInterval>;
  private discovering = false;
  /** Sessions discovery tried and could not link, so it does not retry them every poll. */
  private undiscoverable = new Set<string>();
  /** Goals set with Claude's `/goal`, tracked from the command until Claude lets the session stop. */
  private goalRuns = new Map<string, GoalRun | null>();
  private store: Store;
  private waits: UsageContinuations;
  private stopped = false;

  constructor(private host: Pick<Bridge, 'bindSession' | 'eligible' | 'flush' | 'serial' | 'store' | 'config' | 'hasUserInputAfter'>,
    private sdk: ClaudeSdkPort, private settings: ClaudeSdkConfig, private log: (text: string) => void = console.error) {
    this.owner = settings.ownerUserId;
    this.store = host.store;
    this.waits = new UsageContinuations(this.store, wait => void this.resumeAtReset(wait).catch(error => this.log('Usage continuation: ' + error)));
    this.models = new Models(this.modelCatalog());
    this.goals = new Goals(this.store, this.goalBackend());
  }

  status(): string { return this.lives.size + ' running sessions'; }
  start(): void {
    this.stopped = false;
    for (const b of this.store.bindings()) if (this.owns(b)) {
      // What each session last reported about its allowance, context and cost outlives the bridge process.
      try { const saved = JSON.parse(this.store.getMeta(statusMeta + b.threadId) || 'null'); if (saved && Number.isFinite(saved.reportedAt)) this.statuses.set(b.threadId, saved); }
      catch { /* An unreadable report is replaced by the session's next one. */ }
      const cut = this.cutOffTurn(b);
      let wait = this.waits.get(b.threadId);
      // A continuation that was running when the bridge stopped is itself the turn to pick up again.
      if (cut && wait?.phase === 'dispatched' && this.settings.autoContinueAfterRestart && this.matches(b, wait)) { this.waits.forget(wait); wait = null; }
      if (wait) {
        if (!this.matches(b, wait)) this.waits.forget(wait);
        else if (wait.phase === 'dispatched') this.unconfirmed(b, wait);
        else if (!(wait.reason === 'restart' ? this.settings.autoContinueAfterRestart : this.settings.autoContinueAtUsageLimit)) this.endWait(b, wait, 'Automatic continuation was turned off.');
        else this.waits.arm(wait);
      } else if (cut) this.continueAfterRestart(b, cut);
      this.retire(b);
    }
    if (this.host.config.autoDiscover) {
      this.discovery = setInterval(() => void this.discover(), discoveryMs);
      void this.discover();
    }
  }
  /** Read and clear the record of the turn that was running when the bridge last stopped. */
  private cutOffTurn(binding: Binding): CutOffTurn | undefined {
    const saved = this.store.getMeta(runningTurnMeta + binding.threadId);
    if (!saved) return;
    this.store.setMeta(runningTurnMeta + binding.threadId, '');
    try { return JSON.parse(saved); } catch { return; }
  }
  /**
   * A Codex turn carries on in its daemon while the bridge restarts. A Claude turn ends with the
   * bridge, so with `autoContinueAfterRestart` the session is asked to continue it, under the same
   * checks as a continuation after a usage limit: nothing newer in the thread, and at most three in a row.
   * Three in a row stops a turn that keeps bringing the bridge down. A turn that worked for a while
   * before a restart is not such a turn, so a long task outlives any number of restarts, as on Codex.
   */
  private continueAfterRestart(binding: Binding, cut: CutOffTurn): void {
    const settled = typeof cut.since === 'number' && Date.now() - cut.since >= restartSettledMs;
    const attempt = settled ? 1 : cut.attempt + 1;
    const wait = this.settings.autoContinueAfterRestart && attempt <= maxUsageContinuations
      ? this.waits.schedule(binding, cut.inputId, cut.cursor, Date.now() + restartDelayMs, attempt, 'restart') : undefined;
    // The card can already say the turn failed, for example when the setting was turned on while Diswarm was stopped.
    if (wait) this.store.reopenResponse(cut.inputId);
    this.publish(binding, cut.inputId, wait
      ? { status: 'paused', cancelContinuation: wait.token, model: this.model(binding), text: `Diswarm restarted during this turn. Continuing it shortly (attempt ${attempt} of ${maxUsageContinuations}).` }
      : { status: 'failed', text: '', error: 'Diswarm restarted during this turn. Send a message to continue.', model: this.model(binding) });
  }
  stop(): void {
    this.stopped = true;
    this.waits.stop();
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
  /**
   * A Claude session that another Claude harness already owns: a swarm worker, or a thread linked
   * through the removed Channels harness. Codex IDs are a separate namespace.
   */
  private foreign(nativeId: string): boolean {
    return this.store.bindings().some(b => b.harness && otherClaudeHarnesses.includes(b.harness.id) && b.harness.nativeId === nativeId);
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
      const epoch = crypto.randomUUID();
      const session: Live = { key: binding.threadId, nativeId, epoch, inbox, pending: new Map(), steers: new Map(), turn: [], interrupting: false,
        closed: false, rateErrors: new Set(), responses: new Map(), agents: new Map(), said: '', query: undefined as unknown as Query,
        approvals: new PermissionRelay(this.store, epoch, work => void this.host.serial(async () => work())) };
      const canUseTool: CanUseTool = (tool, input, options) => this.permission(session, tool, input, options);
      // Restore the settings this thread last ran with or chose from Discord.
      const effort = ['low', 'medium', 'high', 'xhigh', 'max'].find(e => e === binding.reasoningEffort) as Options['effort'];
      const grants = this.grants(binding.threadId);
      const allowedTools = [...new Set([...(this.settings.allowedTools ?? []), ...grants.tools])];
      // Without the preset the SDK sends only a minimal system prompt, not Claude Code's own.
      session.query = await this.sdk.query(inbox, { cwd: binding.cwd, resume: nativeId, canUseTool,
        onElicitation: (request, options) => this.elicitation(session, request, options),
        // Claude then repeats each message when it reads it, which is how a message sent during a turn is known to have arrived.
        extraArgs: { 'replay-user-messages': null },
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        permissionMode: this.savedMode(binding.threadId), settingSources: ['user', 'project', 'local'],
        ...(this.settings.allowBypassPermissions ? { allowDangerouslySkipPermissions: true } : {}),
        ...(allowedTools.length ? { allowedTools } : {}), ...(grants.directories.length ? { additionalDirectories: grants.directories } : {}),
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
    catch (error) {
      if (this.store.db.inTransaction) throw error;
      this.log('Claude SDK response for ' + inputId + ': ' + error);
    }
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
  private matches(binding: Binding, wait: UsageContinuation): boolean {
    return this.owns(binding) && binding.harness?.owner === this.owner && wait.owner === this.owner
      && binding.threadId === wait.threadId && wait.threadId === this.id + '/' + binding.harness.nativeId
      && binding.channelId === wait.channelId && binding.cwd === wait.cwd && this.host.eligible(binding)
      && this.host.config.allowedUserIds.includes(this.owner);
  }
  private endWait(binding: Binding, wait: UsageContinuation, text: string): void {
    this.store.db.transaction(() => {
      this.waits.forget(wait);
      this.publish(binding, wait.inputId, { status: 'interrupted', text, model: this.model(binding) });
      this.changeGoal(binding, 'paused');
    })();
    void this.host.flush();
  }
  private unconfirmed(binding: Binding, wait: UsageContinuation): void {
    this.endWait(binding, wait, 'Diswarm lost contact after dispatching the continuation. Claude may already have acted. Check the session before continuing.');
  }
  private cancelWaiting(binding: Binding, text: string): boolean {
    const live = this.lives.get(binding.threadId);
    if (live?.limitedTurn) {
      this.publish(binding, live.limitedTurn.inputId, { status: 'interrupted', text, model: this.model(binding) });
      live.limitedTurn = undefined;
      this.changeGoal(binding, 'paused');
      void this.host.flush();
      return true;
    }
    const wait = this.waits.get(binding.threadId);
    if (wait?.phase !== 'waiting') return false;
    this.endWait(binding, wait, text);
    return true;
  }
  cancelContinuation(binding: Binding, token: string): void {
    const wait = this.waits.get(binding.threadId);
    if (!wait || wait.phase !== 'waiting' || wait.token !== token || !this.matches(binding, wait))
      throw Error('This automatic continuation is no longer pending.');
    this.endWait(binding, wait, 'Automatic continuation cancelled.');
  }
  private scheduleLimitedTurn(live: Live, binding: Binding): void {
    const turn = live.limitedTurn;
    if (!turn || !live.resetsAt || live.latest?.uuid !== turn.uuid) return;
    const wait = this.waits.schedule(binding, turn.inputId, live.latest.cursor, live.resetsAt, turn.attempt);
    if (!wait) return;
    live.limitedTurn = undefined;
    this.publish(binding, turn.inputId, { status: 'usageLimited', model: this.model(binding), cancelContinuation: wait.token,
      text: `Usage limit reached. Continuing automatically <t:${Math.ceil(wait.resetsAt / 1000)}:R> (attempt ${wait.attempt} of ${maxUsageContinuations}).` });
  }
  private updateReset(live: Live, binding: Binding, info: SDKRateLimitInfo): void {
    const reset = info.resetsAt;
    live.resetsAt = info.status === 'rejected' && !info.errorCode && typeof reset === 'number'
      ? (reset > 1e11 ? reset : reset * 1000) : undefined;
    const changed = this.store.db.transaction(() => {
      const wait = this.waits.get(binding.threadId);
      if (wait?.phase === 'waiting' && info.status === 'rejected' && live.resetsAt !== wait.resetsAt && live.latest) {
        this.waits.forget(wait);
        live.limitedTurn = { uuid: live.latest.uuid, inputId: wait.inputId, attempt: wait.attempt };
        this.publish(binding, wait.inputId, { status: 'usageLimited', text: 'Claude updated the usage limit. Send a message to continue.', model: this.model(binding) });
      }
      if (!live.limitedTurn) return false;
      this.scheduleLimitedTurn(live, binding);
      return true;
    })();
    if (changed) void this.host.flush();
  }
  private async resumeAtReset(wait: UsageContinuation): Promise<void> {
    if (this.stopped) return;
    let history: 'clear' | 'newer' | 'unknown';
    try { history = await this.host.hasUserInputAfter(wait.channelId, wait.cursor, wait.owner) ? 'newer' : 'clear'; }
    catch { history = 'unknown'; }
    await this.host.serial(async () => {
      if (this.stopped) return;
      const current = this.waits.get(wait.threadId);
      if (current?.token !== wait.token || current.phase !== 'waiting') return;
      const binding = this.store.binding(wait.threadId);
      if (!binding || !this.matches(binding, wait)) { this.waits.forget(wait); return; }
      if (history === 'unknown') return this.endWait(binding, wait, 'Diswarm could not verify recent Discord messages. Send a message to continue.');
      const superseded = 'A newer message superseded the automatic continuation.';
      if (history === 'newer' || this.waits.hasNewerInput(wait)) return this.endWait(binding, wait, superseded);
      let live: Live;
      try { live = await this.ensure(binding); }
      catch (error) {
        // Just after a restart the Claude process of the stopped bridge can still be exiting and holds the session.
        if (wait.reason === 'restart' && Date.now() - wait.resetsAt < restartGraceMs && await this.sdk.openElsewhere(this.nativeIn(binding)))
          return this.waits.arm({ ...wait, resetsAt: Date.now() + 1000 });
        return this.endWait(binding, wait, 'Could not reopen the Claude session. ' + String(error));
      }
      if (this.stopped) { this.close(live, 'Diswarm stopped.'); return; }
      if (this.running(live) || this.waits.hasNewerInput(wait)) return this.endWait(binding, wait, superseded);
      if (!this.waits.claim(wait)) return;
      live.latest = { uuid: wait.token, cursor: wait.cursor };
      live.pending.set(wait.token, wait.inputId);
      live.inbox.push({ type: 'user', uuid: wait.token, parent_tool_use_id: null,
        message: { role: 'user', content: 'Continue the interrupted task from where you left off.' } });
      this.publish(binding, wait.inputId, wait.reason === 'restart'
        ? { status: 'paused', text: 'Diswarm is back. Waiting for Claude to continue the turn.', model: this.model(binding) }
        : { status: 'usageLimited', text: 'Reset reached. Waiting for Claude to start the continuation.', model: this.model(binding) });
      void this.host.flush();
    });
  }
  /** Record the running turn by its newest input, which is the one continued after a restart, as with a usage limit. */
  private markRunning(live: Live): void {
    if (!live.latest || !live.turn.includes(live.latest.uuid)) return;
    const prior = this.waits.get(live.key);
    const turn: CutOffTurn = { inputId: this.inputFor(live, live.latest.uuid), cursor: live.latest.cursor,
      attempt: prior?.phase === 'dispatched' && prior.reason === 'restart' && prior.token === live.latest.uuid ? prior.attempt : 0, since: Date.now() };
    // A turn keeps the time it first started under this attempt, however often Claude announces it.
    let known: Partial<CutOffTurn> = {};
    try { known = JSON.parse(this.store.getMeta(runningTurnMeta + live.key) || '{}'); } catch { /* Replaced below. */ }
    if (known.inputId === turn.inputId && known.attempt === turn.attempt && typeof known.since === 'number') turn.since = known.since;
    this.store.setMeta(runningTurnMeta + live.key, JSON.stringify(turn));
  }
  private saveStatus(live: Live, update: (status: HarnessStatus) => void): void {
    const status: HarnessStatus = structuredClone(this.statuses.get(live.key) ?? { reportedAt: Math.floor(Date.now() / 1000) });
    update(status);
    status.reportedAt = Math.floor(Date.now() / 1000);
    this.statuses.set(live.key, status);
    this.store.setMeta(statusMeta + live.key, JSON.stringify(status));
  }

  private handle(live: Live, message: SDKMessage): void {
    const binding = this.binding(live);
    if (message.type === 'assistant') {
      // Several messages can carry one response, each repeating its usage. A goal's budget is checked as usage arrives.
      const response = message.message as { id?: string; usage?: unknown };
      const tokens = responseTokens(response.usage);
      if (response.id && tokens) live.responses.set(response.id, tokens);
      if (binding) this.enforceGoalBudget(binding);
    }
    if (message.type === 'system' && (message.subtype === 'init' || message.subtype === 'status')) {
      // Claude reports its mode at each turn and whenever it changes, for example after a plan is approved.
      const mode = (message as { permissionMode?: unknown }).permissionMode;
      if (typeof mode === 'string' && Object.hasOwn(permissionModes, mode)) this.saveMode(live.key, mode as PermissionModeName);
    }
    if (message.type === 'system' && message.subtype === 'model_refusal_fallback' && message.scope !== 'local' && binding && message.fallback_model) {
      // Claude moved the session to its fallback model. As with a Codex reroute, the card names the model that answers now.
      this.saveStatus(live, s => { s.model = { id: message.fallback_model }; });
      const current = { ...binding, model: message.fallback_model };
      this.store.saveBinding(current);
      const target = live.turn.at(-1);
      if (target && !live.approvals.size) { this.publish(current, this.inputFor(live, target), { status: 'working', text: 'Working…', model: this.model(current) }); void this.host.flush(); }
      return;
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
      if (current) this.markRunning(live);
      if (current && target) this.changeGoal(current, 'active', live.turn);
      if (current && target && !live.approvals.size) { this.publish(current, this.inputFor(live, target), { status: 'working', text: 'Working…', model: this.model(current) }); void this.host.flush(); }
      return;
    }
    if (message.type === 'rate_limit_event') {
      // The typed fields carry utilization only near a limit; the CLI also sends every window
      // under the undocumented `unifiedWindows`, read here defensively.
      const info = message.rate_limit_info as typeof message.rate_limit_info & { unifiedWindows?: unknown };
      if (this.settings.autoContinueAtUsageLimit && binding && message.session_id === live.nativeId)
        this.updateReset(live, binding, info);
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
      if (updates.length) this.saveStatus(live, s => { s.limits = mergedLimits(s.limits, updates); });
      return;
    }
    if (!binding) return;
    if (message.type === 'assistant' && message.parent_tool_use_id !== null) {
      // A sub-agent's work shows on its own card, as a Codex child session's does.
      const agent = live.agents.get(message.parent_tool_use_id);
      if (agent) { this.publish(binding, agentCard(message.parent_tool_use_id), { status: 'working', text: activity(message), agent, model: this.model(binding) }); void this.host.flush(); }
      return;
    }
    const read = message.type === 'user' && (message as { isReplay?: boolean }).isReplay ? message.uuid : undefined;
    if (read && live.pending.has(read)) {
      // Claude repeats each message as it reads it. One sent during a turn joins that turn here, long before the
      // turn's result names it: its card takes over the turn, and a restart continues from it.
      if (live.turn.length && !live.turn.includes(read)) {
        const earlier = new Set(live.turn.map(u => this.inputFor(live, u)));
        live.turn.push(read);
        const inputId = this.inputFor(live, read);
        this.store.db.transaction(() => {
          // The earlier card stays open until the turn ends, in case the turn is cut off and picked up from it.
          for (const id of earlier) if (id !== inputId) this.publish(binding, id, { status: 'working', text: 'Carrying on under a later message in this thread.', model: this.model(binding) });
          if (!live.approvals.size) this.publish(binding, inputId, { status: 'working', text: 'Working…', model: this.model(binding) });
          else this.store.inputState(inputId, 'delivered');
          this.markRunning(live);
        })();
        void this.host.flush();
      }
      return;
    }
    if (message.type === 'user' && message.parent_tool_use_id === null && Array.isArray(message.message?.content)) {
      const blocked = (message.message.content as Array<{ type: string; text?: unknown }>).some(b => b.type === 'text' && typeof b.text === 'string' && b.text.startsWith(stopHookFeedback));
      if (blocked && live.said.trim()) {
        // The turn carries on, so the answer Claude gave would never be shown. A Codex goal posts each turn's answer; this posts it the same way.
        this.publish(binding, bridgeTurn + 'report-' + crypto.randomUUID(), { status: 'complete', text: live.said.trim(), model: this.model(binding) });
      }
      live.said = '';
      // The sub-agent's report comes back to Claude as the result of the tool call that started it.
      for (const block of message.message.content as Array<{ type: string; tool_use_id?: string; is_error?: boolean; content?: unknown }>) {
        const agent = block.type === 'tool_result' && block.tool_use_id ? live.agents.get(block.tool_use_id) : undefined;
        if (!agent) continue;
        live.agents.delete(block.tool_use_id!);
        const report = typeof block.content === 'string' ? block.content
          : Array.isArray(block.content) ? block.content.map(part => (part as { text?: unknown })?.text ?? '').join('\n').trim() : '';
        this.publish(binding, agentCard(block.tool_use_id!), block.is_error ? { status: 'failed', text: '', error: compact(report || 'The sub-agent failed.', 1500), agent, model: this.model(binding) }
          : { status: 'complete', text: agentReport(report), agent, model: this.model(binding) });
      }
      void this.host.flush();
      return;
    }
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
      const written = (message.message.content ?? []) as Array<{ type: string; text?: unknown }>;
      // Text counts as an answer only while no tool call follows it. A command's own line, such as "Goal set", is not Claude's.
      if (written.some(b => b.type === 'tool_use') || (message.message as { model?: string }).model === '<synthetic>') live.said = '';
      else live.said = [live.said, ...written.filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text as string)].filter(Boolean).join('\n\n');
      for (const block of (message.message.content ?? []) as Array<{ type: string; id?: string; name?: string; input?: Record<string, unknown> }>) {
        if (block.type !== 'tool_use' || !block.id || (block.name !== 'Agent' && block.name !== 'Task')) continue;
        const named = [block.input?.subagent_type, block.input?.description].filter(v => typeof v === 'string' && v.trim()).join(' · ');
        live.agents.set(block.id, 'Agent' + (named ? ' · ' + named : ''));
      }
      const [target] = this.targets(live, message.user_message_uuids, message.user_message_uuid).slice(-1);
      if (target) {
        if (message.error === 'rate_limit') live.rateErrors.add(target);
        else live.rateErrors.delete(target);
        this.changeGoal(binding, 'active', [target]);
      }
      if (target) this.publish(binding, this.inputFor(live, target), { status: 'working', text: activity(message), model: this.model(binding) });
      void this.host.flush();
      return;
    }
    if (message.type === 'result') {
      const targets = this.targets(live, message.user_message_uuids, message.user_message_uuid);
      live.turn = [];
      live.said = '';
      const httpLimit = message.subtype === 'success' && message.is_error && message.api_error_status === 429;
      const failed = message.is_error || message.subtype !== 'success';
      const last = targets.at(-1);
      const limitFailure = httpLimit || ((message.subtype === 'success' || message.subtype === 'error_during_execution')
        && failed && !!last && live.rateErrors.has(last));
      for (const target of targets) live.rateErrors.delete(target);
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
      const priorUsage = this.store.tokenUsage(binding.threadId);
      const u = message.usage;
      const input = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      if (Number.isSafeInteger(input) && Number.isSafeInteger(u.output_tokens)) {
        const total = { inputTokens: (priorUsage?.total.inputTokens ?? 0) + input, outputTokens: (priorUsage?.total.outputTokens ?? 0) + u.output_tokens, totalTokens: 0 };
        total.totalTokens = total.inputTokens + total.outputTokens;
        this.store.saveTokenUsage(binding.threadId, { total, reportedAt: Math.floor(Date.now() / 1000) });
      }
      // The result's totals replace the running count for the turn that just ended.
      live.responses.clear();
      this.store.setMeta(runningTurnMeta + binding.threadId, '');
      const prior = (this.settings.autoContinueAtUsageLimit || this.settings.autoContinueAfterRestart) && last ? this.waits.get(binding.threadId) : null;
      this.store.db.transaction(() => {
        if (last) this.changeGoal(binding, 'active', targets);
        if (prior && targets.includes(prior.token)) this.waits.forget(prior);
        inputs.forEach((inputId, i) => {
          // The steer aborted this turn and runs next; its answer will complete the card.
          if (this.awaitingSteer(live, inputId)) return this.publish(binding, inputId, { status: 'working', text: 'Steering…', model: this.model(binding) });
          if (this.settings.autoContinueAtUsageLimit && i === inputs.length - 1 && last && last === live.latest?.uuid && !live.interrupting && limitFailure) {
            this.changeGoal(binding, 'usageLimited', targets);
            const count = prior?.token === last ? prior.attempt : 0;
            if (count >= maxUsageContinuations) return this.publish(binding, inputId, { status: 'failed', text: 'Usage limit reached after three automatic continuations. Send a message to continue.', model: this.model(binding) });
            live.limitedTurn = { uuid: last, inputId, attempt: count + 1 };
            this.scheduleLimitedTurn(live, binding);
            if (live.limitedTurn) this.publish(binding, inputId, { status: 'usageLimited', text: 'Usage limit reached. No automatic continuation is scheduled. Send a message to continue.', model: this.model(binding) });
            return;
          }
          this.publish(binding, inputId, i === inputs.length - 1 ? { status, text, model: this.model(binding), ...(error ? { error } : {}) }
            : { status: 'complete', text: 'Answered together with a later message in this thread.', model: this.model(binding) });
        });
      })();
      live.interrupting = false;
      this.settleGoal(live, binding, targets, interrupted || failed);
      this.enforceGoalBudget(binding);
      const window = Object.values(message.modelUsage ?? {}).map(m => m.contextWindow).find(n => Number.isSafeInteger(n) && n > 0);
      this.saveStatus(live, s => {
        if (Number.isFinite(message.total_cost_usd) && message.total_cost_usd >= 0) s.costUsd = message.total_cost_usd;
        if (window) s.context = { usedPercent: s.context?.usedPercent ?? null, windowTokens: window };
      });
      void this.host.flush();
    }
  }

  private permission(live: Live, tool: string, input: Record<string, unknown>, options: Parameters<CanUseTool>[2]): Promise<PermissionResult> {
    return this.ask<PermissionResult>(live, options.signal, input, denyPermission,
      binding => ({ id: options.toolUseID, ...this.request(binding, tool, input, options) }));
  }
  /** An MCP server's request for input goes to Discord as the same private review a Codex session shows. */
  private elicitation(live: Live, request: ElicitationRequest, options: { signal: AbortSignal; requestId: string }): Promise<ElicitationResult> {
    return this.ask<ElicitationResult>(live, options.signal, {}, () => ({ action: 'cancel' }), binding => ({ id: options.requestId,
      method: 'mcpServer/elicitation/request', params: { threadId: binding.threadId, serverName: compact(request.serverName, 256), mode: request.mode ?? 'form',
        message: compact(request.message, 16384), ...(request.title ? { title: compact(request.title, 256) } : {}),
        ...(request.requestedSchema ? { requestedSchema: request.requestedSchema } : {}), ...(request.url ? { url: request.url } : {}) } }));
  }
  /** Show one request in Discord and wait for its decision. `refused` answers a request that cannot be shown or closes undecided. */
  private ask<T>(live: Live, signal: AbortSignal, input: Record<string, unknown>, refused: (reason: string) => T, packet: (binding: Binding) => Packet): Promise<T> {
    return this.host.serial(async () => {
      const binding = this.binding(live);
      if (live.closed || !binding || signal.aborted) return refused('The Discord session is unavailable.');
      const verdict = live.approvals.ask(binding, packet(binding), input, signal, () => { if (!live.closed) this.resumeWorking(live, binding); }, refused);
      const target = live.turn.at(-1) ?? [...live.pending.keys()].at(-1);
      if (target) this.publish(binding, this.inputFor(live, target), { status: 'waiting', text: 'Waiting for your response…', model: this.model(binding) });
      void this.host.flush();
      // The serial queue moves on while Discord decides.
      return { verdict };
    }).then(r => r && typeof r === 'object' && 'verdict' in r ? r.verdict : r as T, () => refused('Diswarm could not relay this request.'));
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
  /** The answer for an MCP server's request, checked against the form it asked for. */
  private async elicited(packet: Packet, response: ApprovalResponse): Promise<ElicitationResult> {
    const result = await reviewedResponse(packet, response.action, response.answers) as { action: ElicitationResult['action']; content?: ElicitationResult['content'] | null };
    return { action: result.action, ...(result.content ? { content: result.content } : {}) };
  }
  /** Once no permission is open, the waiting card goes back to working. */
  private resumeWorking(live: Live, binding: Binding): void {
    const target = live.turn.at(-1);
    if (!live.approvals.size && target) this.publish(binding, this.inputFor(live, target), { status: 'working', text: 'Working…', model: this.model(binding) });
  }
  private publishApproval(token: string, b: Binding): void {
    publishApprovalCard(this.store, this.store.approval(token)!, b, b.channelId);
  }

  readonly approvals = {
    current: (binding: Binding, approval: Approval) => this.lives.get(binding.threadId)?.epoch === approval.epoch,
    decide: async (binding: Binding, approval: Approval, response: ApprovalResponse) => {
      const live = this.lives.get(binding.threadId);
      const packet = JSON.parse(approval.packet);
      if (!live || live.closed || !live.approvals.has(approval.token) || approval.threadId !== binding.threadId
          || !decisionOffered(approval, response, packet) || this.owner !== response.actor)
        throw Error('This permission cannot be answered from this thread.');
      const result = packet.method === 'mcpServer/elicitation/request' ? await this.elicited(packet, response)
        : this.verdict(packet, response, live.approvals.input(approval.token) ?? {}, JSON.parse(approval.rpcId));
      live.approvals.answer(approval, result, response.receipt);
      if (packet.method === 'harness/permission' && response.action === 'acceptForSession') this.rememberGrants(binding.threadId, packet.params?.suggestions);
      this.resumeWorking(live, binding);
      void this.host.flush();
    },
  };

  async drain(binding: Binding): Promise<void> {
    if (!this.owns(binding) || !this.host.eligible(binding)) return;
    const ready = this.store.readyInputs(binding.threadId).filter(i => i.state === 'new');
    if (!ready.length) return;
    const wait = this.waits.get(binding.threadId);
    if (this.lives.get(binding.threadId)?.limitedTurn || (wait?.phase === 'waiting' && this.waits.hasNewerInput(wait)))
      this.cancelWaiting(binding, 'A newer message superseded the automatic continuation.');
    const live = await this.ensure(binding);
    for (const input of ready) {
      const images = (JSON.parse(input.images) as { url: string }[]).flatMap(image => {
        const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(image.url);
        return match ? [{ type: 'image' as const, source: { type: 'base64' as const, media_type: match[1] as 'image/png', data: match[2]! } }] : [];
      });
      const id = messageUuid(input.id);
      live.latest = { uuid: id, cursor: input.id };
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
    this.store.enqueue('uncertain:' + id, binding.channelId, inputNotice(id, 'The Claude session stopped before it confirmed reading this message. It may already have acted on it. Send it again if it did not.'));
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
    live.approvals.end(reason);
    try { live.query.close(); } catch { /* Already closed. */ }
    const binding = this.store.binding(live.key);
    if (binding) {
      // A session that ended while the bridge keeps running has nothing to pick up later.
      if (!this.stopped) this.store.setMeta(runningTurnMeta + live.key, '');
      const saved = this.stopped && this.settings.autoContinueAfterRestart ? this.store.getMeta(runningTurnMeta + live.key) : null;
      const resumes = saved ? (JSON.parse(saved) as { inputId: string }).inputId : undefined;
      const wait = this.waits.get(binding.threadId);
      // A continuation Claude already started is the turn to pick up after the restart. Any other one may or may not have arrived.
      if (wait?.phase === 'dispatched' && wait.inputId !== resumes) {
        live.pending.delete(wait.token);
        this.unconfirmed(binding, wait);
      }
      // Inputs Claude already acknowledged end with the reason; unacknowledged ones become uncertain.
      for (const inputId of new Set([...live.pending.values(), ...live.steers.values()])) {
        const acknowledged = inputId.startsWith(bridgeTurn) || this.store.input(inputId)?.state === 'delivered';
        if (acknowledged && inputId === resumes) this.publish(binding, inputId, { status: 'paused', text: 'Diswarm stopped during this turn. It continues when Diswarm is back.', model: this.model(binding) });
        else if (acknowledged) this.publish(binding, inputId, { status: 'failed', text: '', error: reason, model: this.model(binding) });
      }
      for (const [id, agent] of live.agents) this.publish(binding, agentCard(id), { status: 'failed', text: '', error: reason, agent, model: this.model(binding) });
      live.agents.clear();
      live.pending.clear();
      live.steers.clear();
      live.turn = [];
      this.retire(binding, live.epoch);
    }
    void this.host.flush();
  }

  async stopTurn(binding: Binding): Promise<SteerStatus> {
    if (this.cancelWaiting(binding, 'Automatic continuation cancelled.')) return 'Accepted';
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
    live.latest = { uuid: id, cursor: request.interactionId };
    live.steers.set(id, this.inputFor(live, current));
    // Claude reads the steer only after an open permission request is answered, so the steer declines it.
    live.approvals.end('The user steered the turn from Discord instead of answering.');
    void this.host.flush();
    live.inbox.push({ type: 'user', uuid: id as `${string}-${string}-${string}-${string}-${string}`,
      parent_tool_use_id: null, priority: 'now',
      message: { role: 'user', content: `[Discord steer: ${request.name.replace(/[\r\n]/g, ' ')}; user ID: ${request.actor}]\n${request.text}` } });
    return 'Accepted';
  }

  /**
   * Send a prompt the bridge makes itself, such as `/goal …` from the goal card. Its card is keyed by the turn.
   * Claude reads a queued prompt only after the running turn ends, and a goal keeps its turn going.
   * `now` ends the running turn at its next tool boundary so the prompt takes effect.
   */
  private async command(binding: Binding, text: string, interactionId?: string, now = false): Promise<string> {
    if (!this.owns(binding) || !this.host.eligible(binding)) throw Error('This project is outside the configured projectRoots');
    this.cancelWaiting(binding, 'A new session command superseded the automatic continuation.');
    const live = await this.ensure(binding);
    const urgent = now && this.running(live);
    // The turn this prompt cuts short ends without an answer. Show it as interrupted.
    if (urgent) live.interrupting = true;
    const id = crypto.randomUUID();
    live.latest = interactionId ? { uuid: id, cursor: interactionId } : undefined;
    live.pending.set(id, bridgeTurn + id);
    live.inbox.push({ type: 'user', uuid: id as `${string}-${string}-${string}-${string}-${string}`, parent_tool_use_id: null,
      ...(urgent ? { priority: 'now' as const } : {}), message: { role: 'user', content: [{ type: 'text', text }] } });
    this.publish(binding, bridgeTurn + id, { status: 'working', text: 'Sent `' + compact(text.split('\n')[0]!, 80) + '`…', model: this.model(binding) });
    void this.host.flush();
    return id;
  }
  /** A `/goal` sent to Claude, from the goal card or typed in the thread, starts or ends the tracked goal. */
  private noteGoalCommand(binding: Binding, argument: string, trigger: string, publish = true): void {
    if (!argument) return;
    this.store.setMeta(heldGoalMeta + binding.threadId, '');
    if (/^(clear|stop|off|reset|none|cancel)$/i.test(argument)) {
      this.goalRuns.set(binding.threadId, null);
      const live = this.lives.get(binding.threadId);
      if (live?.latest?.uuid === trigger) live.latest = undefined;
    }
    else {
      const now = Math.floor(Date.now() / 1000);
      this.goalRuns.set(binding.threadId, { trigger, tokensAtStart: this.tokensNow(binding),
        goal: { threadId: binding.threadId, objective: argument, status: 'active', tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: now, updatedAt: now } });
    }
    // The goal card's own actions publish their result; a typed `/goal` updates the card here.
    if (publish) void this.goals.read(binding, true).catch(() => {});
  }
  /** The session's tokens so far, including the responses of the turn now running. */
  private tokensNow(binding: Binding): number {
    const running = this.lives.get(binding.threadId)?.responses.values() ?? [];
    return (this.store.tokenUsage(binding.threadId)?.total.totalTokens ?? 0) + [...running].reduce((a, b) => a + b, 0);
  }
  /** The goal this bridge tracks. After a restart the last published goal is the record; Claude keeps its goal in the session. */
  private trackedGoal(binding: Binding): GoalRun | null {
    const existing = this.goalRuns.get(binding.threadId);
    if (existing !== undefined) return existing;
    const stored = this.store.goalCard(binding.threadId)?.goal;
    const run: GoalRun | null = stored ? { goal: stored, tokensAtStart: this.tokensNow(binding) - stored.tokensUsed,
      ...(this.store.getMeta(heldGoalMeta + binding.threadId) ? { held: true as const } : {}) } : null;
    this.goalRuns.set(binding.threadId, run);
    return run;
  }
  private currentGoal(binding: Binding): ThreadGoal | null {
    const run = this.trackedGoal(binding);
    if (!run) return null;
    const now = Math.floor(Date.now() / 1000);
    const used = Math.max(0, this.tokensNow(binding) - run.tokensAtStart);
    return { ...run.goal, tokensUsed: run.goal.status === 'active' ? used : run.goal.tokensUsed,
      timeUsedSeconds: run.goal.status === 'active' ? run.goal.timeUsedSeconds + Math.max(0, now - run.goal.updatedAt) : run.goal.timeUsedSeconds, updatedAt: now };
  }
  private changeGoal(binding: Binding, status: 'active' | 'usageLimited' | 'paused', targets?: string[]): void {
    const run = this.trackedGoal(binding);
    // A held goal is not running in Claude, so a new turn or a usage limit does not change it.
    if (!run || run.held) return;
    const previous = run.goal;
    if (previous.status === status || previous.status === 'complete' || previous.status === 'blocked') return;
    if (run.trigger && !targets?.includes(run.trigger)) return;
    const goal = this.currentGoal(binding)!;
    const updated = { ...goal, status };
    this.goalRuns.set(binding.threadId, { goal: updated, tokensAtStart: this.tokensNow(binding) - goal.tokensUsed });
    this.goals.updated(binding, updated);
  }
  /** Stop Claude pursuing the goal but keep it, with its usage, for Resume. The caller sends `/goal clear`. */
  private holdGoal(binding: Binding, status: 'paused' | 'budgetLimited'): void {
    const goal = { ...this.currentGoal(binding)!, status };
    this.goalRuns.set(binding.threadId, { goal, tokensAtStart: this.tokensNow(binding) - goal.tokensUsed, held: true });
    this.store.setMeta(heldGoalMeta + binding.threadId, '1');
    this.goals.updated(binding, goal);
  }
  /** Claude's goal has no budget of its own, so the bridge counts the tokens and ends the goal's turn when they run out. */
  private enforceGoalBudget(binding: Binding): void {
    const run = this.trackedGoal(binding);
    if (!run || run.held || run.goal.status !== 'active' || run.goal.tokenBudget === null) return;
    if (this.currentGoal(binding)!.tokensUsed < run.goal.tokenBudget) return;
    this.holdGoal(binding, 'budgetLimited');
    void this.command(binding, '/goal clear', undefined, true).catch(error => this.log('Claude goal budget: ' + error));
  }
  /**
   * While a goal is active, Claude's goal check blocks every stop until it judges the condition met
   * or unreachable. So a turn that ends normally after the goal was sent ends the goal, and one that
   * Claude ended at its Stop hook cap leaves it blocked. An interrupted or failed turn leaves it active.
   */
  private settleGoal(live: Live, binding: Binding, answered: string[], unfinished: boolean): void {
    const blocked = live.goalBlocked;
    live.goalBlocked = false;
    const run = this.trackedGoal(binding);
    if (!run || run.held || run.goal.status !== 'active') return;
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
      name: 'Claude', epoch: 'claude', connected: true, selfChecked: true,
      get: async binding => this.currentGoal(binding),
      set: async (binding, change, interactionId) => {
        const objective = change.objective?.trim();
        if (objective) {
          // A new goal replaces one Claude is still pursuing, so it cannot wait for that goal's turn to end.
          const replacing = this.trackedGoal(binding)?.goal.status === 'active';
          const id = await this.command(binding, '/goal ' + objective, interactionId, replacing);
          this.noteGoalCommand(binding, objective, id, false);
          const created = this.goalRuns.get(binding.threadId)!;
          created.goal = { ...created.goal, tokenBudget: change.tokenBudget ?? null };
          return this.currentGoal(binding)!;
        }
        const run = this.trackedGoal(binding);
        if (!run || run.goal.status === 'complete') throw Error('There is no goal to change. Create one first.');
        if (change.tokenBudget !== undefined) {
          const goal = { ...this.currentGoal(binding)!, tokenBudget: change.tokenBudget };
          this.goalRuns.set(binding.threadId, { ...run, goal, tokensAtStart: this.tokensNow(binding) - goal.tokensUsed });
        }
        if (change.status === 'paused') {
          if (run.held) throw Error('This goal is already stopped. Choose Resume to continue it.');
          this.holdGoal(binding, 'paused');
          await this.command(binding, '/goal clear', interactionId, true);
        } else if (change.status === 'active') {
          // Claude starts the goal again from its condition. The usage so far stays on the card.
          const goal = { ...this.currentGoal(binding)!, status: 'active' as const };
          const id = await this.command(binding, '/goal ' + goal.objective, interactionId);
          this.goalRuns.set(binding.threadId, { goal, tokensAtStart: this.tokensNow(binding) - goal.tokensUsed, trigger: id });
          this.store.setMeta(heldGoalMeta + binding.threadId, '');
        }
        // A lowered budget may already be spent.
        this.enforceGoalBudget(binding);
        return this.currentGoal(binding)!;
      },
      clear: async (binding, interactionId) => {
        const goal = this.currentGoal(binding);
        const had = !!goal && goal.status !== 'complete';
        const id = await this.command(binding, '/goal clear', interactionId, true);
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
    this.saveMode(binding.threadId, mode as PermissionModeName);
    return 'Permission mode: ' + permissionModes[mode as PermissionModeName] + '. It applies from the next tool call.';
  }

  /**
   * Ask a running Claude process for the account's allowance and the session's cost now, as the
   * Codex card reads its limits from the daemon. Without a running process the last report stands.
   */
  private async refreshAllowance(live: Live): Promise<void> {
    const read = (live.query as unknown as Record<string, unknown>)[experimentalUsage];
    if (typeof read !== 'function') return;
    try {
      const report = await Promise.race([read.call(live.query, { skipBehaviors: true }) as Promise<{ session?: { total_cost_usd?: unknown }; rate_limits?: Record<string, unknown> | null }>,
        new Promise<never>((_, reject) => setTimeout(() => reject(Error('timeout')), 3000))]);
      const updates = Object.entries(report.rate_limits ?? {}).flatMap(([id, value]): Limit[] => {
        const window = windows[id], reported = value as { utilization?: unknown; resets_at?: unknown } | null;
        if (!window || typeof reported?.utilization !== 'number' || !Number.isFinite(reported.utilization)) return [];
        const resets = typeof reported.resets_at === 'string' ? Date.parse(reported.resets_at) : NaN;
        return [{ id, ...(window.label ? { label: window.label } : {}), usedPercent: Math.max(0, Math.min(100, reported.utilization)),
          windowMins: window.mins, resetsAt: Number.isFinite(resets) ? Math.floor(resets / 1000) : null }];
      });
      const cost = report.session?.total_cost_usd;
      if (live.closed) return;
      this.saveStatus(live, s => {
        if (updates.length) s.limits = mergedLimits(s.limits, updates);
        if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) s.costUsd = cost;
      });
    } catch (error) { this.log('Claude usage: ' + error); }
  }
  async usage(binding?: Binding) {
    if (!binding) {
      const running = [...this.lives.values()].find(l => !l.closed);
      if (running) await this.refreshAllowance(running);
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
      await this.refreshAllowance(live);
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
