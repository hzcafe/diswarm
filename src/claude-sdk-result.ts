import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { resultFailure, validCost } from './claude-query.js';
import type { ClaudeContinuations } from './claude-sdk-continuations.js';
import type { ClaudeGoals } from './claude-sdk-goals.js';
import { inputFor, runningTurnMeta, targets as messageTargets, type ClaudeCore, type Live } from './claude-sdk-state.js';
import type { ClaudeStatuses } from './claude-sdk-status.js';
import type { Store } from './store.js';
import type { Binding, SessionResponse } from './types.js';
import type { UsageContinuation } from './usage-continuations.js';

export interface MessageContext {
  core: ClaudeCore;
  goals: ClaudeGoals;
  statuses: ClaudeStatuses;
  continuations: ClaudeContinuations;
}

/** The SDK's types call these counts required, but results from a crash or an older CLI can lack some. */
interface ReportedUsage { input_tokens?: number | null; output_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }

function inputTokens(u: ReportedUsage): number {
  return (u.input_tokens ?? NaN) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
}

function saveTokens(store: Store, threadId: string, u: ReportedUsage): void {
  const input = inputTokens(u);
  const output = u.output_tokens ?? NaN;
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output)) return;
  const prior = store.tokenUsage(threadId);
  const total = { inputTokens: (prior?.total.inputTokens ?? 0) + input, outputTokens: (prior?.total.outputTokens ?? 0) + output, totalTokens: 0 };
  total.totalTokens = total.inputTokens + total.outputTokens;
  store.saveTokenUsage(threadId, { total, reportedAt: Math.floor(Date.now() / 1000) });
}

function contextWindow(modelUsage: Record<string, { contextWindow?: number }> | undefined): number | undefined {
  return Object.values(modelUsage ?? {}).map(m => m.contextWindow).find((n): n is number => Number.isSafeInteger(n) && (n ?? 0) > 0);
}

interface Outcome {
  status: 'interrupted' | 'failed' | 'complete'; text: string; error?: string;
  failed: boolean; interrupted: boolean; limitFailure: boolean;
}

/** A turn that failed on the usage limit, by its HTTP status or by the rate-limit error of its last response. */
function limitFailed(live: Live, message: SDKResultMessage, failed: boolean, last: string | undefined): boolean {
  if (message.subtype === 'success' && message.is_error && message.api_error_status === 429) return true;
  if (message.subtype !== 'success' && message.subtype !== 'error_during_execution') return false;
  return failed && !!last && !!live.pending.get(last)?.rateLimited;
}

/** A failed result's text is the error itself, shown once as the reason. */
function answerText(live: Live, message: SDKResultMessage, failed: boolean): string {
  if (message.subtype !== 'success' || failed) return '';
  return message.result || live.localOutput || '';
}

function outcome(live: Live, message: SDKResultMessage, last: string | undefined): Outcome {
  const failed = message.is_error || message.subtype !== 'success';
  const limitFailure = limitFailed(live, message, failed, last);
  const text = answerText(live, message, failed);
  live.localOutput = undefined;
  // An interrupt that lands after Claude finished leaves a normal answer; show it as complete.
  const interrupted = live.interrupting && (failed || !text.trim());
  const status = interrupted ? 'interrupted' : failed ? 'failed' : 'complete';
  const error = failed && !interrupted ? resultFailure(message) : undefined;
  return { status, text, ...(error === undefined ? {} : { error }), failed, interrupted, limitFailure };
}

function backgroundNote(live: Live, status: Outcome['status']): string {
  if (status !== 'complete' || !live.background) return '';
  const one = live.background === 1;
  return '\n\n-# ' + (one ? 'A background task is' : live.background + ' background tasks are') + ' still running. Claude carries on in this thread when ' + (one ? 'it finishes.' : 'they finish.');
}

function finalCard(live: Live, result: Outcome): SessionResponse {
  const waiting = backgroundNote(live, result.status);
  return { status: result.status, text: (result.text || (waiting ? 'Turn complete.' : '')) + waiting, ...(result.error ? { error: result.error } : {}) };
}

interface Settled { result: Outcome; targets: string[]; inputs: string[]; last: string | undefined; prior: UsageContinuation | null }

function publishCards(ctx: MessageContext, live: Live, binding: Binding, settled: Settled): void {
  const { core, continuations } = ctx;
  const { result, targets, inputs, last, prior } = settled;
  const limitedLast = core.settings.autoContinueAtUsageLimit && last !== undefined && last === live.latest?.uuid && !live.interrupting && result.limitFailure;
  inputs.forEach((inputId, i) => {
    const final = i === inputs.length - 1;
    // The steer aborted this turn and runs next; its answer will complete the card.
    if ([...live.pending.values()].some(p => p.kind === 'steer' && p.inputId === inputId)) {
      core.publish(binding, inputId, { status: 'working', text: 'Steering…' });
    } else if (final && limitedLast && last) {
      continuations.limitResult(live, binding, { last, inputId, targets, prior });
    } else {
      core.publish(binding, inputId, final ? finalCard(live, result)
        : { status: 'complete', text: result.status === 'complete' ? 'Answered together with a later message in this thread.' : 'This turn ended under a later message in this thread.' });
    }
  });
}

/** The turn's result: one card per Discord input, the session's usage, and what a goal or a usage limit makes of it. */
export function onResult(ctx: MessageContext, live: Live, message: SDKResultMessage, binding: Binding): void {
  const { core, goals, continuations } = ctx;
  const targets = messageTargets(live, message.user_message_uuids, message.user_message_uuid);
  live.turn = [];
  live.said = live.commentary = '';
  live.step = live.steered = undefined;
  const last = targets.at(-1);
  const result = outcome(live, message, last);
  // One card per Discord input: a steer answers on the card of the input it steered.
  const inputs = [...new Set(targets.map(uuid => inputFor(live, uuid)))];
  for (const uuid of targets) live.pending.delete(uuid);
  saveTokens(core.store, binding.threadId, message.usage);
  // The result's totals replace the running count for the turn that just ended.
  live.responses.clear();
  core.store.setMeta(runningTurnMeta + binding.threadId, '');
  const prior = (core.settings.autoContinueAtUsageLimit || core.settings.autoContinueAfterRestart) && last ? continuations.waits.get(binding.threadId) : null;
  core.store.db.transaction(() => {
    if (last) goals.change(binding, 'active', targets);
    if (prior && targets.includes(prior.token)) continuations.waits.forget(prior);
    publishCards(ctx, live, binding, { result, targets, inputs, last, prior });
  })();
  live.interrupting = false;
  goals.settle(live, binding, targets, result.interrupted || result.failed);
  goals.enforceBudget(binding);
  const window = contextWindow(message.modelUsage);
  ctx.statuses.save(live, s => {
    if (validCost(message.total_cost_usd)) s.costUsd = message.total_cost_usd;
    if (window) s.context = { usedPercent: s.context?.usedPercent ?? null, windowTokens: window };
  });
  core.flush();
}
