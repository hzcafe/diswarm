import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { seededUuid, type Inbox, type ToolCall } from './claude-query.js';
import type { ClaudeSdkPort } from './claude-sdk-port.js';
import type { Bridge } from './bridge.js';
import type { ClaudeSdkConfig } from './harness-config.js';
import type { PermissionRelay } from './permission-relay.js';
import type { Store } from './store.js';
import type { Binding, SessionResponse } from './types.js';

export type Live = SessionState & { query: Query };
export interface SessionState {
  key: string;
  nativeId: string;
  epoch: string;
  inbox: Inbox;
  /** A steer runs as its own SDK prompt but answers on the card of the input it steers. */
  pending: Map<string, { kind: 'input' | 'steer'; inputId: string; rateLimited?: boolean }>;
  /** Message uuids of the turn now running, from its `system/init` until its result. */
  turn: string[];
  latest?: { uuid: string; cursor: string };
  resetsAt?: number;
  limitedTurn?: { uuid: string; inputId: string; attempt: number };
  interrupting: boolean;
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
  /** The tool call that started each sub-agent's task, by task id. */
  agentTasks: Map<string, string>;
  /** The sub-agents that run in the background. Their tool result only says they started; the task's notification carries the report. */
  backgroundAgents: Set<string>;
  /** What Claude last wrote without calling a tool: the answer it is about to end the turn with. */
  said: string;
  /** What Claude last said in this turn. It stays on the working card above the tool in use, since a tool call usually follows at once. */
  commentary: string;
  /** The tool call the working card names, so its result can mark the step finished. */
  step?: ToolCall;
  /** The step a steer cut short. Its result is the steer taking over, not a failure. */
  steered?: string;
  /** Background tasks Claude has left running, such as sub-agents and shell commands. */
  background: number;
}

/** The input a session is working on, saved for the length of its turn so a restarted bridge knows what was cut off. */
export const runningTurnMeta = 'claude-sdk:running-turn:';
export const statusMeta = 'claude-sdk:status:';
export interface CutOffTurn { inputId: string; cursor: string; attempt: number; since?: number }

/** Response cards for prompts the bridge sends itself (not a Discord message) are keyed by turn. */
export const bridgeTurn = 'claude-turn:';
export const agentCard = (toolUseId: string) => bridgeTurn + 'agent-' + toolUseId;

/** A deterministic RFC 4122-shaped ID for one Discord input. */
export function messageUuid(inputId: string) {
  return seededUuid('diswarm-input:' + inputId);
}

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

/** The Discord input a pending message uuid answers on. */
export function inputFor(live: SessionState, uuid: string): string {
  const pending = live.pending.get(uuid);
  if (!pending) throw new Error('Claude message ' + uuid + ' is not pending.');
  return pending.inputId;
}

/** The input being worked on, else the latest one waiting. */
export function currentInput(live: SessionState): string | undefined {
  const active = live.turn.at(-1);
  return active ? inputFor(live, active) : [...live.pending.values()].findLast(p => p.kind === 'input')?.inputId;
}

/**
 * Message uuids this SDK message belongs to, in send order: its own `user_message_uuids`,
 * else the running turn's (some assistant messages carry none).
 */
export function targets(live: Live, uuids: string[] | undefined, single: string | undefined): string[] {
  const own = uuids?.length ? uuids : single ? [single] : live.turn;
  return own.filter(u => live.pending.has(u));
}

export type ClaudeHost = Pick<Bridge, 'bindSession' | 'eligible' | 'flush' | 'serial' | 'store' | 'config' | 'hasUserInputAfter'>;

interface CoreOptions {
  id: string; host: ClaudeHost; sdk: ClaudeSdkPort; settings: ClaudeSdkConfig; log: (text: string) => void;
  ensure: (binding: Binding) => Promise<Live>;
  close: (live: Live, reason: string) => void;
}

/** What the parts of the Claude harness share: the running sessions and how a card is published. */
export class ClaudeCore {
  readonly id: string;
  readonly host: ClaudeHost;
  readonly store: Store;
  readonly sdk: ClaudeSdkPort;
  readonly settings: ClaudeSdkConfig;
  readonly owner: string;
  readonly log: (text: string) => void;
  readonly lives = new Map<string, Live>();
  /** Turns the bridge sent to keep Claude's goal in step with the goal card, which shows their outcome. Only a failure gets a card. */
  readonly quiet = new Set<string>();
  stopped = false;
  readonly ensure: (binding: Binding) => Promise<Live>;
  readonly close: (live: Live, reason: string) => void;

  constructor(options: CoreOptions) {
    this.id = options.id;
    this.host = options.host;
    this.store = options.host.store;
    this.sdk = options.sdk;
    this.settings = options.settings;
    this.owner = options.settings.ownerUserId;
    this.log = options.log;
    this.ensure = options.ensure;
    this.close = options.close;
  }
  /** Read through a call, since a stop can land during any await. */
  isStopped(): boolean { return this.stopped; }
  owns(binding: Binding): boolean { return binding.harness?.id === this.id; }
  nativeIn(binding: Binding): string {
    const native = binding.harness?.nativeId;
    if (native === undefined) throw new Error('This session is not linked through the Claude Code SDK.');
    return native;
  }
  binding(live: SessionState): Binding | undefined {
    const b = this.store.binding(live.key);
    return b && this.owns(b) && this.host.eligible(b) ? b : undefined;
  }
  flush(): void { void this.host.flush(); }
  publish(binding: Binding, inputId: string, response: SessionResponse): void {
    if (this.quiet.has(inputId)) {
      if (response.status === 'working') return;
      this.quiet.delete(inputId);
      if (response.status !== 'failed') return;
    }
    // The bridge owns this progress, so a repeated working or waiting text is a real update.
    const source = inputId.startsWith(bridgeTurn) ? { turnId: inputId.slice(bridgeTurn.length) } : { messageId: inputId };
    const model = binding.model ? { name: binding.model, effort: binding.reasoningEffort ?? null } : undefined;
    try { this.store.publishResponse(binding, source, { ...response, model }, true); }
    catch (error) {
      if (this.store.db.inTransaction) throw error;
      this.log('Claude SDK response for ' + inputId + ': ' + String(error));
    }
  }
  /** Once no permission is open, the waiting card goes back to working. */
  resumeWorking(live: SessionState, binding: Binding): boolean {
    const target = live.turn.at(-1);
    if (!target || live.approvals.size) return false;
    this.publish(binding, inputFor(live, target), { status: 'working', text: 'Working…' });
    return true;
  }
}
