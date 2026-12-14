import { withDeadline } from './deadline.js';
import { shareInFlight } from './keyed-queue.js';
import { z } from 'zod';
import { claudeSdkModule, Inbox, liveUsage, recordResponse, restartSettledMs, resultFailure, saidText, seededUuid, toolActivity, toolCalls, toolResultText, totalResponseTokens, validCost } from './claude-query.js';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { CanUseTool, ElicitationRequest, ElicitationResult, ModelInfo, Options, PermissionResult, PermissionUpdate, Query, SDKMessage, SDKRateLimitInfo, SDKSessionInfo, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { denyPermission, expireLinkedApproval, PermissionRelay, toolPermissionReview, type Review } from './permission-relay.js';
import { statusUsageReport, type HarnessStatus } from './harness-status.js';
import { Goals, type GoalBackend } from './goals.js';
import { Models, type ModelCatalog, type ModelOption } from './models.js';
import { compact, inputNotice, progressText } from './render.js';
import { usageReportCard } from './usage.js';
import { lostContact, maxUsageContinuations, UsageContinuations, type UsageContinuation } from './usage-continuations.js';
import { confirmedDelivery, noActiveTurn, uncertainDelivery, type ApprovalResponse, type SessionHarness, type TurnControl } from './session-harness.js';
import type { Bridge } from './bridge.js';
import type { Approval, SteerStatus, Store } from './store.js';
import type { Binding, SessionResponse, ThreadGoal } from './types.js';
import { elicitationForm } from './approvals.js';
import { requestedMode, sessionMode, type ClaudeSdkConfig, type SessionMode } from './harness-config.js';
export type { ClaudeSdkConfig };

export const claudeSdkHarness = { id: 'claude-sdk', name: 'Claude Code SDK' } as const;
const otherClaudeHarnesses = ['claude-swarm', 'claude'];
/** The subset of `@anthropic-ai/claude-agent-sdk` this harness uses. Tests supply a fake. */
export interface ClaudeSdkPort {
  query(prompt: AsyncIterable<SDKUserMessage>, options: Options): Promise<Query>;
  listSessions(options: { limit: number }): Promise<SDKSessionInfo[]>;
  /** True when another live Claude process has this session open. */
  openElsewhere(sessionId: string): Promise<boolean>;
  /** The uuids of the user messages in a session's saved history. */
  received(sessionId: string, cwd: string): Promise<Set<string>>;
  /** Copy a saved session into a new one, as Claude Code's own fork does. No model turn runs. */
  fork(sessionId: string, cwd: string, title: string): Promise<string>;
}

/** Claude's own process registry: `<config dir>/sessions/<pid>.json`. Undocumented, so used only as a guard. */
export async function openInClaudeProcess(sessionId: string): Promise<boolean> {
  const dir = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'sessions');
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    try {
      const entry = JSON.parse(await readFile(join(dir, name), 'utf8'));
      if (entry?.sessionId !== sessionId || !Number.isSafeInteger(entry.pid) || entry.pid === process.pid) continue;
      process.kill(entry.pid, 0);
      return true;
    } catch { /* An unreadable entry or an exited process: go on to the next entry. */ }
  }
  return false;
}

export function claudeSdkPort(config: ClaudeSdkConfig): ClaudeSdkPort {
  const { load, query } = claudeSdkModule(config.executable);
  return {
    query,
    async listSessions(options) { return (await load()).listSessions(options); },
    openElsewhere: openInClaudeProcess,
    async received(sessionId, cwd) {
      const messages = await (await load()).getSessionMessages(sessionId, { dir: cwd });
      return new Set(messages.filter(m => m.type === 'user').map(m => m.uuid));
    },
    async fork(sessionId, cwd, title) { return (await (await load()).forkSession(sessionId, { dir: cwd, title })).sessionId; },
  };
}

type Live = SessionState & { query: Query };
interface SessionState {
  key: string;
  nativeId: string;
  epoch: string;
  inbox: Inbox;
  /** A steer runs as its own SDK prompt but answers on the card of the input it steers. */
  pending: Map<string, { kind: 'input' | 'steer'; inputId: string }>;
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
  /** What Claude last said in this turn. It stays on the working card above the tool in use, since a tool call usually follows at once. */
  commentary: string;
  /** The tool call the working card names, so its result can mark the step finished. */
  step?: { id?: string; name: string; input: Record<string, unknown> };
  /** The step a steer cut short. Its result is the steer taking over, not a failure. */
  steered?: string;
  /** Background tasks Claude has left running, such as sub-agents and shell commands. */
  background: number;
}

const permissionModes = { default: 'Default (ask before edits and commands)', acceptEdits: 'Accept edits (edit files without asking)',
  plan: 'Plan (read and plan only)', dontAsk: 'Do not ask (deny anything not already allowed)',
  bypassPermissions: 'Bypass permissions (every tool runs without asking)' } satisfies Record<SessionMode, string>;

interface GoalRun {
  goal: ThreadGoal; tokensAtStart: number; trigger?: string;
  /**
   * The bridge cleared Claude's own goal, to pause it or because its token budget ran out.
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
interface CutOffTurn { inputId: string; cursor: string; attempt: number; since?: number }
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
export function messageUuid(inputId: string) {
  return seededUuid('diswarm-input:' + inputId);
}

type Limit = NonNullable<HarnessStatus['limits']>[number];
function mergedLimits(known: Limit[] | undefined, updates: Limit[]): Limit[] {
  const kept = (known ?? []).filter(l => !updates.some(u => u.id === l.id));
  return [...kept, ...updates].sort((a, b) => Object.keys(windows).indexOf(a.id) - Object.keys(windows).indexOf(b.id)).slice(0, 4);
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const windows: Record<string, Pick<Limit, 'windowMins' | 'label'>> = {
  five_hour: { windowMins: 300 }, seven_day: { windowMins: 10_080 }, seven_day_opus: { windowMins: 10_080, label: 'Opus' },
  seven_day_sonnet: { windowMins: 10_080, label: 'Sonnet' }, seven_day_overage_included: { windowMins: 10_080, label: 'Overage included' },
  overage: { windowMins: null, label: 'Overage' },
};

const eventWindows = z.object({ unifiedWindows: z.record(z.string(), z.unknown()).catch({}) });
const reportedWindow = {
  event: z.object({ utilization: z.number(), resetsAt: z.number().positive().nullable().catch(null) }).transform(({ utilization, resetsAt }) => ({
    percent: utilization * 100, resetsAt: resetsAt === null ? null : Math.floor(resetsAt > 1e11 ? resetsAt / 1000 : resetsAt),
  })),
  account: z.object({ utilization: z.number(), resets_at: z.string().catch('') }).transform(({ utilization, resets_at }) => {
    const ms = Date.parse(resets_at);
    return { percent: utilization, resetsAt: Number.isFinite(ms) ? Math.floor(ms / 1000) : null };
  }),
};
function reportedLimits(source: keyof typeof reportedWindow, entries: [string, unknown][]): Limit[] {
  return entries.flatMap(([id, entry]) => {
    const value = reportedWindow[source].safeParse(entry).data;
    return value && Object.hasOwn(windows, id) ? [{ id, ...windows[id]!, resetsAt: value.resetsAt, usedPercent: Math.max(0, Math.min(100, value.percent)) }] : [];
  });
}

const questionsSchema = z.array(z.object({
  question: z.string().refine(text => text.trim().length > 0),
  header: z.string().catch(''),
  multiSelect: z.boolean().catch(false),
  options: z.array(z.object({ label: z.string(), description: z.string().catch('') })).min(1),
})).min(1).max(5);
type AskedQuestion = z.infer<typeof questionsSchema>[number];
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

function ruleName(rule: { toolName: string; ruleContent?: string }): string {
  return rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName;
}

/**
 * What a working card shows for one assistant message: the tool it calls, else what Claude says
 * between steps, as a Codex card shows a commentary message. A message with neither, such as
 * thinking, leaves the card as it is.
 */
function activity(message: Extract<SDKMessage, { type: 'assistant' }>, calls: ReturnType<typeof toolCalls>): string | undefined {
  const tool = calls.at(-1);
  return tool ? toolActivity(tool.name ?? 'tool', tool.input) : saidText(message) || undefined;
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
  private savedMode(threadId: string): SessionMode {
    const usual = this.settings.permissionMode ?? 'default';
    const saved = sessionMode.safeParse(this.store.getMeta(modeMeta + threadId)).data;
    return saved === 'bypassPermissions' && !this.settings.allowBypassPermissions ? usual : saved ?? usual;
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
  private rememberGrants(threadId: string, suggestions: PermissionUpdate[]): void {
    const grants = this.grants(threadId);
    for (const s of suggestions) {
      if (s.type === 'addRules' && s.behavior === 'allow') grants.tools.push(...s.rules.map(ruleName));
      if (s.type === 'addDirectories') grants.directories.push(...s.directories);
    }
    const latest = (values: string[]) => [...new Set(values)].slice(-200);
    this.store.setMeta(grantsMeta + threadId, JSON.stringify({ tools: latest(grants.tools), directories: latest(grants.directories) }));
  }
  private saveMode(threadId: string, mode: SessionMode): void {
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

  status(): string { return 'ready · ' + this.lives.size + (this.lives.size === 1 ? ' session' : ' sessions') + ' running'; }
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
        const kept = wait;
        if (!this.matches(b, kept)) this.waits.forget(kept);
        else this.waits.restore(kept, 'Claude', Boolean(kept.reason === 'restart' ? this.settings.autoContinueAfterRestart : this.settings.autoContinueAtUsageLimit), text => this.endWait(b, kept, text));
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
      ? { status: 'paused', cancelContinuation: wait.token, text: `Diswarm restarted during this turn. Continuing it shortly (attempt ${attempt} of ${maxUsageContinuations}).` }
      : { status: 'failed', text: '', error: 'Diswarm restarted during this turn. Send a message to continue.' });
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
   * terminal has them open. Older saved sessions stay in `/diswarm sessions`; linking all of them would flood Discord.
   */
  async discover(): Promise<void> {
    if (this.discovering) return;
    this.discovering = true;
    try {
      let since = Number(this.store.getMeta(discoveryMeta));
      if (!since) { since = Date.now(); this.store.setMeta(discoveryMeta, String(since)); }
      const workers = this.host.config.swarm?.workspaceRoot;
      const fresh = this.savedSessions(await this.sdk.listSessions({ limit: 200 }), true).filter(s => (s.createdAt ?? 0) >= since
        && !s.archived && !this.undiscoverable.has(s.sessionId) && this.host.eligible(s)
        && !(workers && (s.cwd === workers || s.cwd.startsWith(workers + '/'))));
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

  private excludedSessionIds(includeLinked: boolean) {
    const excluded = new Set<string>();
    for (const binding of this.store.bindings()) {
      const ref = binding.harness;
      if (ref && otherClaudeHarnesses.includes(ref.id)) excluded.add(ref.nativeId);
      if (includeLinked && binding.threadId.startsWith(this.id + '/')) excluded.add(binding.threadId.slice(this.id.length + 1));
    }
    return excluded;
  }
  private savedSessions(sessions: SDKSessionInfo[], onlyUnlinked: boolean) {
    const excluded = this.excludedSessionIds(onlyUnlinked);
    return sessions.filter((s): s is SDKSessionInfo & { cwd: string } => !!s.cwd && uuid.test(s.sessionId) && !excluded.has(s.sessionId));
  }
  async list() {
    return this.savedSessions(await this.sdk.listSessions({ limit: 200 }), false).map(s => ({ id: s.sessionId, cwd: s.cwd, name: s.customTitle || compact(s.summary, 80),
      status: { type: this.lives.has(this.id + '/' + s.sessionId) ? 'active' : 'notLoaded' } }));
  }
  async link(nativeId: string): Promise<Binding> {
    if (!uuid.test(nativeId)) throw Error('Claude session IDs are UUIDs.');
    if (this.excludedSessionIds(false).has(nativeId)) throw Error('This Claude session is already linked through another harness.');
    const existing = this.store.binding(this.id + '/' + nativeId);
    if (existing) return this.host.bindSession(this.id, { id: nativeId, cwd: existing.cwd, name: existing.label });
    const info = (await this.sdk.listSessions({ limit: 200 })).find(s => s.sessionId === nativeId);
    if (!info?.cwd) throw Error('No saved Claude session has this ID.');
    if (await this.sdk.openElsewhere(nativeId)) throw Error('This Claude session is open in another Claude process. Close it there first.');
    return this.host.bindSession(this.id, { id: nativeId, cwd: info.cwd, name: info.customTitle || compact(info.summary, 80) });
  }

  /** A new session forked from a linked one, bound to an existing Discord post. */
  async forkInto(base: Binding, channel: string, title: string): Promise<Binding> {
    if (!this.owns(base)) throw Error('The pickup session is not a Claude Code SDK session.');
    const nativeId = await this.sdk.fork(this.nativeIn(base), base.cwd, title);
    const forked = await this.host.bindSession(this.id, { id: nativeId, cwd: base.cwd, name: title }, { channel });
    // The fork answers on the model and effort chosen for the pickup session.
    const chosen = { ...forked, model: base.model ?? null, reasoningEffort: base.reasoningEffort ?? null };
    this.store.saveBinding(chosen);
    return chosen;
  }

  private ensure(binding: Binding): Promise<Live> {
    const live = this.lives.get(binding.threadId);
    if (live && !live.closed) return Promise.resolve(live);
    return shareInFlight(this.starting, binding.threadId, async () => {
      const nativeId = this.nativeIn(binding);
      if (await this.sdk.openElsewhere(nativeId)) throw Error('This Claude session is open in another Claude process.');
      const inbox = new Inbox();
      const epoch = crypto.randomUUID();
      const state: SessionState = { key: binding.threadId, nativeId, epoch, inbox, pending: new Map(), turn: [], background: 0, interrupting: false,
        closed: false, rateErrors: new Set(), responses: new Map(), agents: new Map(), said: '', commentary: '',
        approvals: new PermissionRelay(this.store, epoch, work => void this.host.serial(async () => work())) };
      const canUseTool: CanUseTool = (tool, input, options) => this.permission(state, tool, input, options);
      // Restore the settings this thread last ran with or chose from Discord.
      const effort = ['low', 'medium', 'high', 'xhigh', 'max'].find(e => e === binding.reasoningEffort) as Options['effort'];
      const grants = this.grants(binding.threadId);
      const allowedTools = [...new Set([...(this.settings.allowedTools ?? []), ...grants.tools])];
      // Without the preset the SDK sends only a minimal system prompt, not Claude Code's own.
      const query = await this.sdk.query(inbox, { cwd: binding.cwd, resume: nativeId, canUseTool,
        onElicitation: (request, options) => this.elicitation(state, request, options),
        // Claude then repeats each message when it reads it, which is how a message sent during a turn is known to have arrived.
        extraArgs: { 'replay-user-messages': null },
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        permissionMode: this.savedMode(binding.threadId), settingSources: ['user', 'project', 'local'],
        ...(this.settings.allowBypassPermissions ? { allowDangerouslySkipPermissions: true } : {}),
        ...(allowedTools.length ? { allowedTools } : {}), ...(grants.directories.length ? { additionalDirectories: grants.directories } : {}),
        ...(binding.model ? { model: binding.model } : {}), ...(effort ? { effort } : {}) });
      const session = Object.assign(state, { query });
      this.lives.set(binding.threadId, session);
      void this.pump(session);
      return session;
    });
  }

  private async pump(live: Live): Promise<void> {
    let reason = 'The Claude session ended. Send a message to continue.';
    try {
      for await (const message of live.query) {
        if (live.closed) break;
        await this.host.serial(async () => { if (!live.closed) this.handle(live, message); });
      }
    } catch (error) {
      reason = 'The Claude session stopped: ' + (error instanceof Error ? error.message : String(error)).replace(/\.$/, '') + '. Send a message to continue.';
      this.log(reason);
    }
    await this.host.serial(async () => this.close(live, reason)).catch(() => {});
  }

  private binding(live: SessionState): Binding | undefined {
    const b = this.store.binding(live.key);
    return b && this.owns(b) && this.host.eligible(b) ? b : undefined;
  }
  /** Turns the bridge sent to keep Claude's goal in step with the goal card, which shows their outcome. Only a failure gets a card. */
  private quiet = new Set<string>();
  private publish(binding: Binding, inputId: string, response: Omit<SessionResponse, 'model'>): void {
    if (this.quiet.has(inputId)) {
      if (response.status !== 'failed') return void (response.status === 'working' || this.quiet.delete(inputId));
      this.quiet.delete(inputId);
    }
    // The bridge owns this progress, so a repeated working or waiting text is a real update.
    const source = inputId.startsWith(bridgeTurn) ? { turnId: inputId.slice(bridgeTurn.length) } : { messageId: inputId };
    const model = binding.model ? { name: binding.model, effort: binding.reasoningEffort ?? null } : undefined;
    try { this.store.publishResponse(binding, source, { ...response, model }, true); }
    catch (error) {
      if (this.store.db.inTransaction) throw error;
      this.log('Claude SDK response for ' + inputId + ': ' + error);
    }
  }
  /**
   * Message uuids this SDK message belongs to, in send order: its own `user_message_uuids`,
   * else the running turn's (some assistant messages carry none).
   */
  private targets(live: Live, uuids: string[] | undefined, single: string | undefined): string[] {
    const own = uuids?.length ? uuids : single ? [single] : live.turn;
    return own.filter(u => live.pending.has(u));
  }
  private inputFor(live: SessionState, uuid: string): string { return live.pending.get(uuid)!.inputId; }
  private currentInput(live: SessionState): string | undefined {
    const active = live.turn.at(-1);
    return active ? this.inputFor(live, active) : [...live.pending.values()].findLast(p => p.kind === 'input')?.inputId;
  }
  private matches(binding: Binding, wait: UsageContinuation): boolean {
    return this.owns(binding) && binding.harness?.owner === this.owner && wait.owner === this.owner
      && binding.threadId === wait.threadId && wait.threadId === this.id + '/' + binding.harness.nativeId
      && binding.channelId === wait.channelId && binding.cwd === wait.cwd && this.host.eligible(binding)
      && this.host.config.allowedUserIds.includes(this.owner);
  }
  private endWait(binding: Binding, wait: UsageContinuation, text: string): void {
    this.store.db.transaction(() => {
      this.waits.forget(wait);
      this.publish(binding, wait.inputId, { status: 'interrupted', text });
      this.changeGoal(binding, 'paused');
    })();
    void this.host.flush();
  }
  private cancelWaiting(binding: Binding, text: string): boolean {
    const live = this.lives.get(binding.threadId);
    if (live?.limitedTurn) {
      this.publish(binding, live.limitedTurn.inputId, { status: 'interrupted', text });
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
    this.endWait(binding, this.waits.cancellable(binding.threadId, token, wait => this.matches(binding, wait)), 'Automatic continuation cancelled.');
  }
  private scheduleLimitedTurn(live: Live, binding: Binding): void {
    const turn = live.limitedTurn;
    if (!turn || !live.resetsAt || live.latest?.uuid !== turn.uuid) return;
    const wait = this.waits.schedule(binding, turn.inputId, live.latest.cursor, live.resetsAt, turn.attempt);
    if (!wait) return;
    live.limitedTurn = undefined;
    this.publish(binding, turn.inputId, { status: 'usageLimited', cancelContinuation: wait.token,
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
        this.publish(binding, wait.inputId, { status: 'usageLimited', text: 'Claude updated the usage limit. Send a message to continue.' });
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
      if (this.stopped || !this.waits.pending(wait.threadId, wait.token)) return;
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
        return this.endWait(binding, wait, 'Could not reopen the Claude session: ' + String(error).replace(/\.$/, '') + '. Send a message to continue.');
      }
      if (this.stopped) { this.close(live, 'Diswarm stopped.'); return; }
      if (live.pending.size || this.waits.hasNewerInput(wait)) return this.endWait(binding, wait, superseded);
      if (!this.waits.claim(wait)) return;
      live.latest = { uuid: wait.token, cursor: wait.cursor };
      live.pending.set(wait.token, { kind: 'input', inputId: wait.inputId });
      live.inbox.send('Continue the interrupted task from where you left off.', { uuid: wait.token });
      this.publish(binding, wait.inputId, wait.reason === 'restart'
        ? { status: 'paused', text: 'Diswarm is back. Waiting for Claude to continue the turn.' }
        : { status: 'usageLimited', text: 'Reset reached. Continuing the interrupted task.' });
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
      recordResponse(live.responses, message.message);
      if (!binding) return;
      this.enforceGoalBudget(binding);
      const calls = toolCalls(message);
      if (message.parent_tool_use_id !== null) {
        // A sub-agent's work shows on its own card, as a Codex child session's does.
        const agent = live.agents.get(message.parent_tool_use_id);
        const doing = agent && activity(message, calls);
        if (agent && doing) { this.publish(binding, agentCard(message.parent_tool_use_id), { status: 'working', text: doing, agent }); void this.host.flush(); }
        return;
      }
      const written = message.message.content ?? [];
      // Text counts as an answer only while no tool call follows it. A command's own line, such as "Goal set", is not Claude's.
      if (calls.length || message.message.model === '<synthetic>') live.said = '';
      else live.said = [live.said, ...written.flatMap(b => b.type === 'text' && typeof b.text === 'string' ? [b.text] : [])].filter(Boolean).join('\n\n');
      for (const block of calls) {
        if (!block.id || (block.name !== 'Agent' && block.name !== 'Task')) continue;
        const named = [block.input.subagent_type, block.input.description].filter(v => typeof v === 'string' && v.trim()).join(' · ');
        live.agents.set(block.id, 'Agent' + (named ? ' · ' + named : ''));
      }
      const target = this.targets(live, message.user_message_uuids, message.user_message_uuid).at(-1);
      if (target) {
        if (message.error === 'rate_limit') live.rateErrors.add(target);
        else live.rateErrors.delete(target);
        this.changeGoal(binding, 'active', [target]);
        const doing = activity(message, calls);
        if (message.message.model !== '<synthetic>' && saidText(message)) live.commentary = saidText(message);
        const tool = calls.at(-1);
        if (tool) live.step = { id: tool.id, name: tool.name ?? 'tool', input: tool.input };
        if (doing) this.publish(binding, this.inputFor(live, target), { status: 'working', text: progressText(live.commentary, tool ? doing : undefined) });
      }
      void this.host.flush();
      return;
    }
    if (message.type === 'system' && (message.subtype === 'init' || message.subtype === 'status')) {
      // Claude reports its mode at each turn and whenever it changes, for example after a plan is approved.
      const mode = sessionMode.safeParse(message.permissionMode).data;
      if (mode) this.saveMode(live.key, mode);
    }
    if (message.type === 'system' && message.subtype === 'model_refusal_fallback' && message.scope !== 'local' && binding && message.fallback_model) {
      // Claude moved the session to its fallback model. As with a Codex reroute, the card names the model that answers now.
      this.saveStatus(live, s => { s.model = { id: message.fallback_model }; });
      const current = { ...binding, model: message.fallback_model };
      this.store.saveBinding(current);
      if (this.resumeWorking(live, current)) void this.host.flush();
      return;
    }
    if (message.type === 'system' && message.subtype === 'init') {
      // Each turn starts with an init that names the messages it answers.
      const named = (message as { user_message_uuids?: string[] }).user_message_uuids ?? [];
      live.turn = named.filter(u => live.pending.has(u));
      if (!named.length && binding) {
        // Claude started this turn by itself, for example when a background task it left running finished.
        const own = crypto.randomUUID();
        live.pending.set(own, { kind: 'input', inputId: bridgeTurn + 'own-' + own });
        live.turn = [own];
        this.publish(binding, bridgeTurn + 'own-' + own, { status: 'working', text: 'Working…' });
      }
      this.saveStatus(live, s => { s.model = { id: message.model }; });
      let current = binding;
      if (binding && binding.model !== message.model) {
        current = { ...binding, model: message.model, reasoningEffort: live.selected?.effort ?? binding.reasoningEffort ?? null };
        this.store.saveBinding(current);
      }
      if (current) {
        this.markRunning(live);
        if (live.turn.length) this.changeGoal(current, 'active', live.turn);
        if (this.resumeWorking(live, current)) void this.host.flush();
      }
      return;
    }
    if (message.type === 'system' && message.subtype === 'background_tasks_changed') {
      live.background = message.tasks.filter(task => !(task as { ambient?: boolean }).ambient).length;
      return;
    }
    if (message.type === 'rate_limit_event') {
      // The typed fields carry utilization only near a limit; the CLI also sends every window
      // under the undocumented `unifiedWindows`, read here defensively.
      const info = message.rate_limit_info;
      if (this.settings.autoContinueAtUsageLimit && binding && message.session_id === live.nativeId)
        this.updateReset(live, binding, info);
      const { unifiedWindows } = eventWindows.parse(info);
      const updates = reportedLimits('event', [[info.rateLimitType ?? '', info], ...Object.entries(unifiedWindows)]);
      if (updates.length) this.saveStatus(live, s => { s.limits = mergedLimits(s.limits, updates); });
      return;
    }
    if (!binding) return;
    const read = message.type === 'user' && 'isReplay' in message && message.isReplay ? message.uuid : undefined;
    if (read && live.pending.get(read)?.kind === 'input') {
      // Claude repeats each message as it reads it. One sent during a turn joins that turn here, long before the
      // turn's result names it: its card takes over the turn, and a restart continues from it.
      if (live.turn.length && !live.turn.includes(read)) {
        const earlier = new Set(live.turn.map(u => this.inputFor(live, u)));
        live.turn.push(read);
        const inputId = this.inputFor(live, read);
        this.store.db.transaction(() => {
          // The earlier card stays open until the turn ends, in case the turn is cut off and picked up from it.
          for (const id of earlier) if (id !== inputId) this.publish(binding, id, { status: 'working', text: 'Carrying on under a later message in this thread.' });
          if (!live.approvals.size) this.publish(binding, inputId, { status: 'working', text: 'Working…' });
          else this.store.inputState(inputId, 'delivered');
          this.markRunning(live);
        })();
        void this.host.flush();
      }
      return;
    }
    if (message.type === 'user' && message.parent_tool_use_id === null && Array.isArray(message.message?.content)) {
      const blocked = message.message.content.some(b => b.type === 'text' && typeof b.text === 'string' && b.text.startsWith(stopHookFeedback));
      if (blocked && live.said.trim()) {
        // The turn carries on, so without a card of its own the answer Claude gave would go unseen. A Codex goal posts each turn's answer.
        this.publish(binding, bridgeTurn + 'report-' + crypto.randomUUID(), { status: 'complete', text: live.said.trim() });
      }
      if (blocked) live.commentary = '';
      live.said = '';
      // The sub-agent's report comes back to Claude as the result of the tool call that started it.
      for (const block of message.message.content) {
        if (block.type !== 'tool_result') continue;
        const target = live.turn.at(-1);
        // A step the user cut short by stopping the turn is not reported as failed; the turn's own ending follows.
        if (live.step && live.step.id === block.tool_use_id && target && !live.approvals.size && !live.interrupting) {
          // The step the card names has finished, as a Codex card says of a command or an edit.
          const doing = live.steered === block.tool_use_id ? 'Steering…' : toolActivity(live.step.name, live.step.input, block.is_error ? 'failed' : 'finished');
          this.publish(binding, this.inputFor(live, target), { status: 'working', text: progressText(live.commentary, doing) });
          live.step = undefined;
        }
        const agent = live.agents.get(block.tool_use_id);
        if (!agent) continue;
        live.agents.delete(block.tool_use_id);
        const report = toolResultText(block, '\n');
        this.publish(binding, agentCard(block.tool_use_id), block.is_error ? { status: 'failed', text: '', error: compact(report || 'The sub-agent failed.', 1500), agent }
          : { status: 'complete', text: agentReport(report), agent });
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
    if (message.type === 'system' && message.subtype === 'notification' && message.key === 'stop-hook-block-cap') {
      // Claude ends a turn anyway after its Stop hooks (the goal check) block it too many times in a row.
      live.goalBlocked = true;
      return;
    }
    if (message.type === 'system' && message.subtype === 'status' && message.status === 'compacting') {
      // Compaction runs before the turn's init, so the card is the latest waiting message's.
      const inputId = this.currentInput(live);
      if (inputId) this.publish(binding, inputId, { status: 'working', text: progressText(live.commentary, 'Compacting the conversation…') });
      void this.host.flush();
      return;
    }
    if (message.type === 'result') {
      const targets = this.targets(live, message.user_message_uuids, message.user_message_uuid);
      live.turn = [];
      live.said = live.commentary = '';
      live.step = live.steered = undefined;
      const httpLimit = message.subtype === 'success' && message.is_error && message.api_error_status === 429;
      const failed = message.is_error || message.subtype !== 'success';
      const last = targets.at(-1);
      const limitFailure = httpLimit || ((message.subtype === 'success' || message.subtype === 'error_during_execution')
        && failed && !!last && live.rateErrors.has(last));
      for (const target of targets) live.rateErrors.delete(target);
      // A failed result's text is the error itself, shown once as the reason.
      const text = message.subtype === 'success' && !failed ? message.result || live.localOutput || '' : '';
      live.localOutput = undefined;
      // An interrupt that lands after Claude finished leaves a normal answer; show it as complete.
      const interrupted = live.interrupting && (failed || !text.trim());
      const status = interrupted ? 'interrupted' : failed ? 'failed' : 'complete';
      const error = failed && !interrupted ? resultFailure(message) : undefined;
      // One card per Discord input: a steer answers on the card of the input it steered.
      const inputs = [...new Set(targets.map(uuid => this.inputFor(live, uuid)))];
      for (const uuid of targets) live.pending.delete(uuid);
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
          if ([...live.pending.values()].some(p => p.kind === 'steer' && p.inputId === inputId)) return this.publish(binding, inputId, { status: 'working', text: 'Steering…' });
          if (this.settings.autoContinueAtUsageLimit && i === inputs.length - 1 && last && last === live.latest?.uuid && !live.interrupting && limitFailure) {
            this.changeGoal(binding, 'usageLimited', targets);
            const count = prior?.token === last ? prior.attempt : 0;
            if (count >= maxUsageContinuations) return this.publish(binding, inputId, { status: 'failed', text: 'Usage limit reached after three automatic continuations. Send a message to continue.' });
            live.limitedTurn = { uuid: last, inputId, attempt: count + 1 };
            this.scheduleLimitedTurn(live, binding);
            if (live.limitedTurn) this.publish(binding, inputId, { status: 'usageLimited', text: 'Usage limit reached. No automatic continuation is scheduled. Send a message to continue.' });
            return;
          }
          const waiting = status === 'complete' && live.background
            ? '\n\n-# ' + (live.background === 1 ? 'A background task is' : live.background + ' background tasks are') + ' still running. Claude carries on in this thread when ' + (live.background === 1 ? 'it finishes.' : 'they finish.') : '';
          this.publish(binding, inputId, i === inputs.length - 1 ? { status, text: (text || (waiting ? 'Turn complete.' : '')) + waiting, ...(error ? { error } : {}) }
            : { status: 'complete', text: status === 'complete' ? 'Answered together with a later message in this thread.' : 'This turn ended under a later message in this thread.' });
        });
      })();
      live.interrupting = false;
      this.settleGoal(live, binding, targets, interrupted || failed);
      this.enforceGoalBudget(binding);
      const window = Object.values(message.modelUsage ?? {}).map(m => m.contextWindow).find(n => Number.isSafeInteger(n) && n > 0);
      this.saveStatus(live, s => {
        if (validCost(message.total_cost_usd)) s.costUsd = message.total_cost_usd;
        if (window) s.context = { usedPercent: s.context?.usedPercent ?? null, windowTokens: window };
      });
      void this.host.flush();
    }
  }

  private permission(live: SessionState, tool: string, input: Record<string, unknown>, options: Parameters<CanUseTool>[2]): Promise<PermissionResult> {
    const toolUseID = options.toolUseID;
    return this.ask<PermissionResult>(live, options.signal, denyPermission, () => {
      const questions = tool === 'AskUserQuestion' && questionsSchema.safeParse(input.questions).data;
      if (questions) return {
        id: toolUseID, method: 'item/tool/requestUserInput', params: { questions: questions.map((q, i) => ({ id: String(i),
          header: compact(q.header || 'Question ' + (i + 1), 45), question: compact(q.question, 1000), multiSelect: q.multiSelect,
          options: q.options.map(o => ({ label: compact(o.label, 100), description: compact(o.description, 300) })) })) },
        actions: {
          skip: submit => submit({ behavior: 'deny', message: 'The user skipped these questions from Discord.', toolUseID }),
          answer: (submit, answers) => submit({ behavior: 'allow', toolUseID, updatedInput: {
            ...input, answers: Object.fromEntries(questions.map((q, i) => [q.question, chosen(q, answers?.[String(i)])])) } }),
        },
      };
      if (tool === 'ExitPlanMode' && typeof input.plan === 'string') return {
        id: toolUseID, method: 'harness/plan', params: { plan: compact(input.plan, 60000) },
        actions: {
          decline: submit => submit({ behavior: 'deny', message: 'The user wants to keep planning. Revise the plan or ask what to change.', toolUseID }),
          accept: submit => submit({ behavior: 'allow', updatedInput: input, toolUseID }),
          acceptEdits: submit => submit({ behavior: 'allow', updatedInput: input, toolUseID,
            updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] }),
        },
      };
      const suggestions = structuredClone((options.suggestions ?? []).filter(s => s.type === 'addRules' || s.type === 'addDirectories' || s.type === 'setMode')
        .filter(s => s.type !== 'addRules' || s.behavior === 'allow'))
        .map(s => ({ ...s, destination: 'session' as const }));
      const sessionRule = suggestions.map(s => {
        switch (s.type) {
          case 'addRules': return s.rules.map(ruleName).join(', ');
          case 'addDirectories': return 'access to ' + s.directories.join(', ');
          case 'setMode': return 'permission mode ' + s.mode;
        }
      }).join('; ');
      return toolPermissionReview(tool, input, options, { suggestions, sessionRule: compact(sessionRule, 1000),
        remember: () => this.rememberGrants(live.key, suggestions),
        // The interrupted turn then ends as stopped, not as failed.
        cancelled: () => { live.interrupting = true; } });
    });
  }

  private elicitation(live: SessionState, request: ElicitationRequest, options: { signal: AbortSignal; requestId: string }): Promise<ElicitationResult> {
    return this.ask<ElicitationResult>(live, options.signal, () => ({ action: 'cancel' }), () => {
      const params = { serverName: compact(request.serverName, 256), mode: request.mode ?? 'form',
        message: compact(request.message, 16384), ...(request.title ? { title: compact(request.title, 256) } : {}),
        ...(request.requestedSchema ? { requestedSchema: structuredClone(request.requestedSchema) } : {}), ...(request.url ? { url: request.url } : {}) };
      return { id: options.requestId, method: 'mcpServer/elicitation/request', params, actions: {
        accept: submit => submit({ action: 'accept' }),
        decline: submit => submit({ action: 'decline' }),
        cancel: submit => submit({ action: 'cancel' }),
        form: async (submit, answers) => submit({ action: 'accept', content: await elicitationForm(params.requestedSchema!, answers?.form) }),
      } };
    });
  }

  private ask<T>(live: SessionState, signal: AbortSignal, refused: (reason: string) => T, review: () => Review<T>): Promise<T> {
    return this.host.serial(async () => {
      const binding = this.binding(live);
      if (live.closed || !binding || signal.aborted) return { verdict: refused('The Discord session is unavailable.') };
      const verdict = live.approvals.ask(binding, review(), signal, refused, () => { if (!live.closed) this.resumeWorking(live, binding); });
      const inputId = this.currentInput(live);
      if (inputId) this.publish(binding, inputId, { status: 'waiting', text: 'Waiting for your response…' });
      void this.host.flush();
      // The serial queue moves on while Discord decides.
      return { verdict };
    }).then(({ verdict }) => verdict, () => refused('Diswarm could not relay this request.'));
  }
  /** Once no permission is open, the waiting card goes back to working. */
  private resumeWorking(live: SessionState, binding: Binding): boolean {
    const target = live.turn.at(-1);
    if (!target || live.approvals.size) return false;
    this.publish(binding, this.inputFor(live, target), { status: 'working', text: 'Working…' });
    return true;
  }

  readonly approvals = {
    current: (binding: Binding, approval: Approval) => this.lives.get(binding.threadId)?.epoch === approval.epoch,
    decide: async (binding: Binding, approval: Approval, response: ApprovalResponse) => {
      const live = this.lives.get(binding.threadId);
      if (!live || live.closed || approval.threadId !== binding.threadId || this.owner !== response.actor)
        throw Error('This permission cannot be answered from this thread.');
      await live.approvals.answer(approval, response);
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
      live.pending.set(id, { kind: 'input', inputId: input.id });
      // Claude runs a slash command only when it starts the message, so a known command goes without the sender header.
      const body = input.text.replace(discordHeader, '');
      const command = await this.isCommand(live, body);
      const text = command ? body : input.text;
      if (command && /^\/goal(\s|$)/.test(body)) this.noteGoalCommand(binding, body.slice(5).trim(), id);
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
        this.log('Claude slash commands: ' + error);
        live.commands = undefined;
        return new Set<string>();
      }
    })();
    return (await live.commands).has(name);
  }

  private uncertain(binding: Binding, id: string): void {
    this.store.inputState(id, 'unknown');
    this.store.enqueue('uncertain:' + id, binding.channelId, inputNotice(id, uncertainDelivery('Claude')));
    void this.confirmFromHistory(binding, id);
  }
  /** Claude's saved history settles an uncertain message when it holds it, as Codex's turn history does. */
  private async confirmFromHistory(binding: Binding, id: string): Promise<void> {
    try {
      if (!(await this.sdk.received(this.nativeIn(binding), binding.cwd)).has(messageUuid(id))) return;
      await this.host.serial(async () => {
        if (this.stopped || this.store.input(id)?.state !== 'unknown') return;
        this.store.db.transaction(() => {
          this.store.inputState(id, 'delivered');
          this.store.revise('uncertain:' + id, inputNotice(id, confirmedDelivery));
        })();
        void this.host.flush();
      });
    } catch (error) { this.log('Claude history for ' + id + ': ' + error); }
  }
  private retire(binding: Binding, epoch?: string): void {
    for (const i of this.store.pendingInputs(binding.threadId)) {
      if ((i.state === 'submitting' || i.state === 'queued') && (!epoch || i.queueId === epoch)) this.uncertain(binding, i.id);
    }
    for (const a of this.store.pendingApprovals(binding.threadId)) {
      if (!epoch || a.epoch === epoch) expireLinkedApproval(this.store, a.token);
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
        this.endWait(binding, wait, lostContact('Claude'));
      }
      // Inputs Claude already acknowledged end with the reason; unacknowledged ones become uncertain.
      for (const inputId of new Set([...live.pending.values()].map(p => p.inputId))) {
        const acknowledged = inputId.startsWith(bridgeTurn) || this.store.input(inputId)?.state === 'delivered';
        if (acknowledged && inputId === resumes) this.publish(binding, inputId, { status: 'paused', text: 'Diswarm stopped during this turn. It continues when Diswarm is back.' });
        else if (acknowledged) this.publish(binding, inputId, { status: 'failed', text: '', error: reason });
      }
      for (const [id, agent] of live.agents) this.publish(binding, agentCard(id), { status: 'failed', text: '', error: reason, agent });
      live.agents.clear();
      live.pending.clear();
      live.turn = [];
      this.retire(binding, live.epoch);
    }
    void this.host.flush();
  }

  async stopTurn(binding: Binding): Promise<SteerStatus> {
    if (this.cancelWaiting(binding, 'Automatic continuation cancelled.')) return 'Accepted';
    const live = this.lives.get(binding.threadId);
    if (!live || live.closed || !live.pending.size) throw Error(noActiveTurn);
    live.interrupting = true;
    try { await live.query.interrupt(); return 'Accepted'; }
    catch { return 'Unconfirmed'; }
  }
  async steer(binding: Binding, request: TurnControl): Promise<SteerStatus> {
    const live = this.lives.get(binding.threadId);
    if (!request.text?.trim()) throw Error('Steering needs a message.');
    if (this.steered.has(request.interactionId)) return 'Accepted';
    // The steer answers on the card of the message being worked on, else the latest one waiting.
    const current = live && !live.closed ? this.currentInput(live) : undefined;
    if (!live || !current) throw Error(noActiveTurn + ' Send a message instead.');
    this.steered.add(request.interactionId);
    if (this.steered.size > 500) this.steered.delete(this.steered.values().next().value!);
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
  private async command(binding: Binding, text: string, interactionId?: string, now = false, quiet = false): Promise<string> {
    if (!this.owns(binding) || !this.host.eligible(binding)) throw Error('This project is outside the configured projectRoots');
    this.cancelWaiting(binding, 'New work in this session superseded the automatic continuation.');
    const live = await this.ensure(binding);
    const urgent = now && live.pending.size > 0;
    // The turn this prompt cuts short ends without an answer. Show it as interrupted.
    if (urgent) live.interrupting = true;
    const id = crypto.randomUUID();
    live.latest = interactionId ? { uuid: id, cursor: interactionId } : undefined;
    live.pending.set(id, { kind: 'input', inputId: bridgeTurn + id });
    live.inbox.send([{ type: 'text', text }], { uuid: id, ...(urgent && { priority: 'now' }) });
    if (quiet) this.quiet.add(bridgeTurn + id);
    this.publish(binding, bridgeTurn + id, { status: 'working', text: 'Working…' });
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
    const running = this.lives.get(binding.threadId)?.responses;
    return (this.store.tokenUsage(binding.threadId)?.total.totalTokens ?? 0) + totalResponseTokens(running);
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
    void this.command(binding, '/goal clear', undefined, true, true).catch(error => this.log('Claude goal budget: ' + error));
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
        if (change.objective !== undefined) {
          const id = await this.command(binding, '/goal ' + change.objective, interactionId);
          this.noteGoalCommand(binding, change.objective, id, false);
          const created = this.goalRuns.get(binding.threadId)!;
          created.goal = { ...created.goal, tokenBudget: change.tokenBudget };
          return this.currentGoal(binding)!;
        }
        const run = this.trackedGoal(binding);
        if (!run || run.goal.status === 'complete') throw Error('There is no goal to change. Create one first.');
        if (change.tokenBudget !== undefined) {
          const goal = { ...this.currentGoal(binding)!, tokenBudget: change.tokenBudget };
          this.goalRuns.set(binding.threadId, { ...run, goal, tokensAtStart: this.tokensNow(binding) - goal.tokensUsed });
        } else if (change.status === 'paused') {
          if (run.held) throw Error('This goal is already stopped. Choose Resume to continue it.');
          this.holdGoal(binding, 'paused');
          await this.command(binding, '/goal clear', interactionId, true, true);
        } else {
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
        const id = await this.command(binding, '/goal clear', interactionId, true, true);
        this.noteGoalCommand(binding, 'clear', id, false);
        return had;
      },
    };
  }

  async permissionMode(binding: Binding, name: string): Promise<string> {
    const mode = requestedMode(name, 'claudeSdk', this.settings.allowBypassPermissions);
    if (!this.owns(binding) || !this.host.eligible(binding)) throw Error('This project is outside the configured projectRoots');
    const live = await this.ensure(binding);
    await live.query.setPermissionMode(mode);
    this.saveMode(binding.threadId, mode);
    return 'Mode: ' + permissionModes[mode] + '. It applies from the next tool call.';
  }

  /**
   * Ask a running Claude process for the account's allowance and the session's cost now, as the
   * Codex card reads its limits from the daemon. Without a running process the last report stands.
   */
  private async refreshAllowance(live: Live): Promise<void> {
    try {
      const report = await liveUsage(live.query);
      if (!report) return;
      const updates = reportedLimits('account', Object.entries(report.rate_limits ?? {}));
      const cost = report.session?.total_cost_usd;
      if (live.closed) return;
      this.saveStatus(live, s => {
        if (updates.length) s.limits = mergedLimits(s.limits, updates);
        if (validCost(cost)) s.costUsd = cost;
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
        const context = await withDeadline(live.query.getContextUsage(), 3000);
        if (Number.isFinite(context.percentage)) this.saveStatus(live, s => {
          s.context = { usedPercent: Math.max(0, Math.min(100, context.percentage)), windowTokens: Number.isSafeInteger(context.maxTokens) && context.maxTokens > 0 ? context.maxTokens : s.context?.windowTokens ?? null };
        });
      } catch (error) { this.log('Claude context usage: ' + error); }
      await this.refreshAllowance(live);
    }
    // The allowance belongs to the account. A session that has not reported yet shows what another one last did, as a Codex session shows the account's limits from the start.
    const account = [...this.statuses.values()].filter(s => s.limits?.length).sort((a, b) => b.reportedAt - a.reportedAt)[0];
    const own = this.statuses.get(binding.threadId);
    const report = statusUsageReport(this.name, own?.limits?.length || !account ? own : { ...own, limits: account.limits, reportedAt: account.reportedAt }, true);
    report.session = this.store.tokenUsage(binding.threadId) ?? null;
    if (!own && !account) report.empty = 'Usage appears after the session answers its first message.';
    return usageReportCard(report);
  }

  private modelCatalog(): ModelCatalog {
    const option = (m: ModelInfo): ModelOption => ({ id: m.value, model: m.value, displayName: m.displayName, description: m.description, hidden: false,
      supportedReasoningEfforts: (m.supportedEffortLevels ?? []).map(e => ({ reasoningEffort: e, description: '' })), defaultReasoningEffort: '' });
    return {
      name: this.name,
      immediate: true,
      epoch: () => this.generation,
      read: async binding => {
        if (!this.owns(binding) || !this.host.eligible(binding)) throw Error('This project is outside the configured projectRoots');
        const live = await this.ensure(binding);
        this.catalog = await live.query.supportedModels();
        const reported = live.selected?.model ?? this.statuses.get(binding.threadId)?.model?.id ?? binding.model ?? null;
        // Several aliases can resolve to one model ('default' and 'opus'); prefer an exact value, then a named alias.
        const row = this.catalog.find(m => m.value === reported) ?? this.catalog.find(m => m.resolvedModel === reported && m.value !== 'default')
          ?? this.catalog.find(m => m.resolvedModel === reported);
        return { model: row?.value ?? reported, effort: live.selected?.effort ?? binding.reasoningEffort ?? null, provider: null };
      },
      list: async () => this.catalog.map(option),
      // A Claude process that ended since the picker was drawn is started again; the choice applies to the new one.
      apply: async (binding, choice) => {
        const live = await this.ensure(binding);
        await live.query.setModel(choice.model);
        if (choice.effort !== null) await live.query.applyFlagSettings({ effortLevel: choice.effort as 'low' });
        live.selected = { model: choice.model, effort: choice.effort ?? live.selected?.effort ?? null };
      },
    };
  }
}
