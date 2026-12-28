import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { assistantContent, recordResponse, toolActivity, toolResultText } from './claude-query.js';
import { eventWindows, mergedLimits, reportedLimits } from './claude-sdk-limits.js';
import type { ClaudePermissions } from './claude-sdk-permissions.js';
import { onResult, type MessageContext } from './claude-sdk-result.js';
import { agentCard, agentReport, bridgeTurn, currentInput, inputFor, targets, type Live } from './claude-sdk-state.js';
import { sessionMode } from './harness-config.js';
import { compact, progressText } from './render.js';
import type { Binding } from './types.js';

export type HandlerContext = MessageContext & { permissions: ClaudePermissions };

type Message<T extends SDKMessage['type']> = Extract<SDKMessage, { type: T }>;
type System = Message<'system'>;
type SystemOf<S extends System['subtype']> = Extract<System, { subtype: S }>;
type UserBlocks = Extract<Message<'user'>['message']['content'], unknown[]>;
/** How Claude tells itself that a Stop hook, such as a goal's check, refused to let the turn end. */
const stopHookFeedback = 'Stop hook feedback:';

/** A sub-agent's work shows on its own card, as a Codex child session's does. */
function agentProgress(ctx: HandlerContext, live: Live, binding: Binding, message: Message<'assistant'>) {
  const parent = message.parent_tool_use_id;
  if (parent === null) return;
  const { calls, text } = assistantContent(message);
  const tool = calls.at(-1);
  const agent = live.agents.get(parent);
  const doing = tool ? toolActivity(tool) : text;
  if (agent && doing) { ctx.core.publish(binding, agentCard(parent), { status: 'working', text: doing, agent }); ctx.core.flush(); }
}

function noteAgents(live: Live, calls: ReturnType<typeof assistantContent>['calls']) {
  for (const block of calls) {
    if (!block.id || (block.name !== 'Agent' && block.name !== 'Task')) continue;
    const named = [block.input.subagent_type, block.input.description].filter(v => typeof v === 'string' && v.trim()).join(' · ');
    live.agents.set(block.id, 'Agent' + (named ? ' · ' + named : ''));
  }
}

function onAssistant(ctx: HandlerContext, live: Live, message: Message<'assistant'>, binding: Binding | undefined): void {
  recordResponse(live.responses, message.message);
  if (!binding) return;
  ctx.goals.enforceBudget(binding);
  if (message.parent_tool_use_id !== null) { agentProgress(ctx, live, binding, message); return; }
  const { calls, parts } = assistantContent(message);
  const synthetic = message.message.model === '<synthetic>';
  // Text counts as an answer only while no tool call follows it. A command's own line, such as "Goal set", is not Claude's.
  live.said = calls.length || synthetic ? '' : [live.said, ...parts].filter(Boolean).join('\n\n');
  noteAgents(live, calls);
  showProgress(ctx, live, binding, message);
  ctx.core.flush();
}

/** The card of the input this response answers shows what Claude says and the step it is on. */
function showProgress(ctx: HandlerContext, live: Live, binding: Binding, message: Message<'assistant'>): void {
  const target = targets(live, message.user_message_uuids, message.user_message_uuid).at(-1);
  const pending = target === undefined ? undefined : live.pending.get(target);
  if (target === undefined || !pending) return;
  const { calls, text } = assistantContent(message);
  const tool = calls.at(-1);
  pending.rateLimited = message.error === 'rate_limit';
  ctx.goals.change(binding, 'active', [target]);
  if (message.message.model !== '<synthetic>' && text) live.commentary = text;
  if (tool) live.step = tool;
  if (tool || text) ctx.core.publish(binding, pending.inputId, { status: 'working', text: progressText(live.commentary, tool && toolActivity(tool)) });
}

/** The uuids an init names. The SDK's type for it leaves the field out, though Claude sends it. */
function namedUuids(message: object): string[] {
  const named = 'user_message_uuids' in message ? message.user_message_uuids : undefined;
  return Array.isArray(named) ? named.filter((u): u is string => typeof u === 'string') : [];
}

/** A card a message starts is keyed by the message's uuid, so a bridge that replays the turn from a Claude host finds the same card. */
function messageKey(message: object): string {
  return 'uuid' in message && typeof message.uuid === 'string' && message.uuid ? message.uuid : crypto.randomUUID();
}

function onFallback(ctx: HandlerContext, live: Live, message: SystemOf<'model_refusal_fallback'>, binding: Binding | undefined): void {
  const fallback = message.fallback_model;
  if (message.scope === 'local' || !binding || !fallback) return;
  // Claude moved the session to its fallback model. As with a Codex reroute, the card names the model that answers now.
  ctx.statuses.save(live, s => { s.model = { id: fallback }; });
  const current = { ...binding, model: fallback };
  ctx.core.store.saveBinding(current);
  if (ctx.core.resumeWorking(live, current)) ctx.core.flush();
}

/** Each turn starts with an init that names the messages it answers. */
function onInit(ctx: HandlerContext, live: Live, message: SystemOf<'init'>, binding: Binding | undefined): void {
  const named = namedUuids(message);
  live.turn = named.filter(u => live.pending.has(u));
  if (!named.length && binding) {
    // Claude started this turn by itself, for example when a background task it left running finished.
    const own = messageKey(message);
    live.pending.set(own, { kind: 'input', inputId: bridgeTurn + 'own-' + own });
    live.turn = [own];
    ctx.core.publish(binding, bridgeTurn + 'own-' + own, { status: 'working', text: 'Working…' });
  }
  ctx.statuses.save(live, s => { s.model = { id: message.model }; });
  if (!binding) return;
  let current = binding;
  if (binding.model !== message.model) {
    current = { ...binding, model: message.model, reasoningEffort: live.selected?.effort ?? binding.reasoningEffort ?? null };
    ctx.core.store.saveBinding(current);
  }
  ctx.continuations.markRunning(live);
  if (live.turn.length) ctx.goals.change(current, 'active', live.turn);
  if (ctx.core.resumeWorking(live, current)) ctx.core.flush();
}

const isAmbient = (task: { ambient?: unknown }) => Boolean(task.ambient);

/** A sub-agent sent to the background keeps its card open until its task's notification. */
function backgroundAgent(ctx: HandlerContext, live: Live, toolUseId: string, binding: Binding | undefined) {
  const agent = live.agents.get(toolUseId);
  if (!agent) return;
  live.backgroundAgents.add(toolUseId);
  if (binding) { ctx.core.publish(binding, agentCard(toolUseId), { status: 'working', text: 'Running in the background…', agent }); ctx.core.flush(); }
}

const agentEnding = (status: SystemOf<'task_notification'>['status'], report: string) =>
  status === 'completed' ? { status: 'complete' as const, text: report || 'Finished.' }
    : status === 'stopped' ? { status: 'interrupted' as const, text: report || 'Stopped.' }
      : { status: 'failed' as const, text: '', error: compact(report || 'The sub-agent failed.', 1500) };

function onTaskNotification(ctx: HandlerContext, live: Live, message: SystemOf<'task_notification'>, binding: Binding | undefined) {
  const toolUseId = message.tool_use_id ?? live.agentTasks.get(message.task_id);
  live.agentTasks.delete(message.task_id);
  const agent = toolUseId === undefined ? undefined : live.agents.get(toolUseId);
  if (toolUseId === undefined || !agent || !live.backgroundAgents.delete(toolUseId)) return;
  live.agents.delete(toolUseId);
  if (!binding) return;
  ctx.core.publish(binding, agentCard(toolUseId), { ...agentEnding(message.status, agentReport(message.summary)), agent });
  ctx.core.flush();
}

function onTask(ctx: HandlerContext, live: Live, message: System, binding: Binding | undefined): boolean {
  if (message.subtype === 'task_started') {
    if (message.tool_use_id && live.agents.has(message.tool_use_id)) live.agentTasks.set(message.task_id, message.tool_use_id);
    if (message.tool_use_id && message.is_backgrounded) backgroundAgent(ctx, live, message.tool_use_id, binding);
    return true;
  }
  if (message.subtype === 'task_updated') {
    const toolUseId = live.agentTasks.get(message.task_id);
    if (toolUseId && message.patch.is_backgrounded) backgroundAgent(ctx, live, toolUseId, binding);
    return true;
  }
  if (message.subtype === 'task_notification') { onTaskNotification(ctx, live, message, binding); return true; }
  return false;
}

/** Claude reports its mode at each turn and whenever it changes, for example after a plan is approved. */
function saveMode(ctx: HandlerContext, live: Live, message: System): void {
  if (message.subtype !== 'init' && message.subtype !== 'status') return;
  const mode = sessionMode.safeParse(message.permissionMode).data;
  if (mode) ctx.permissions.saveMode(live.key, mode);
}

function onSessionSystem(ctx: HandlerContext, live: Live, message: System, binding: Binding): void {
  // Claude ends a turn anyway after its Stop hooks (the goal check) block it too many times in a row.
  if (message.subtype === 'notification' && message.key === 'stop-hook-block-cap') { live.goalBlocked = true; return; }
  if (message.subtype !== 'status' || message.status !== 'compacting') return;
  // Compaction runs before the turn's init, so the card is the latest waiting message's.
  const inputId = currentInput(live);
  if (inputId) ctx.core.publish(binding, inputId, { status: 'working', text: progressText(live.commentary, 'Compacting the conversation…') });
  ctx.core.flush();
}

function onSystem(ctx: HandlerContext, live: Live, message: System, binding: Binding | undefined): void {
  saveMode(ctx, live, message);
  if (message.subtype === 'model_refusal_fallback') { onFallback(ctx, live, message, binding); return; }
  if (message.subtype === 'init') { onInit(ctx, live, message, binding); return; }
  if (message.subtype === 'background_tasks_changed') { live.background = message.tasks.filter(task => !isAmbient(task)).length; return; }
  if (onTask(ctx, live, message, binding)) return;
  if (binding) onSessionSystem(ctx, live, message, binding);
}

function onRateLimit(ctx: HandlerContext, live: Live, message: Message<'rate_limit_event'>, binding: Binding | undefined): void {
  // The typed fields carry utilization only near a limit; the CLI also sends every window
  // under the undocumented `unifiedWindows`, read here defensively.
  const info = message.rate_limit_info;
  if (ctx.core.settings.autoContinueAtUsageLimit && binding && message.session_id === live.nativeId) ctx.continuations.updateReset(live, binding, info);
  const { unifiedWindows } = eventWindows.parse(info);
  const updates = reportedLimits('event', [[info.rateLimitType ?? '', info], ...Object.entries(unifiedWindows)]);
  if (updates.length) ctx.statuses.save(live, s => { s.limits = mergedLimits(s.limits, updates); });
}

/**
 * Claude repeats each message as it reads it. One sent during a turn joins that turn here, long before the
 * turn's result names it: its card takes over the turn, and a restart continues from it.
 */
function onReplay(ctx: HandlerContext, live: Live, read: string, binding: Binding): void {
  if (!live.turn.length || live.turn.includes(read)) return;
  const earlier = new Set(live.turn.map(u => inputFor(live, u)));
  live.turn.push(read);
  const inputId = inputFor(live, read);
  ctx.core.store.db.transaction(() => {
    // The earlier card stays open until the turn ends, in case the turn is cut off and picked up from it.
    for (const id of earlier) if (id !== inputId) ctx.core.publish(binding, id, { status: 'working', text: 'Carrying on under a later message in this thread.' });
    if (!live.approvals.size) ctx.core.publish(binding, inputId, { status: 'working', text: 'Working…' });
    else ctx.core.store.inputState(inputId, 'delivered');
    ctx.continuations.markRunning(live);
  })();
  ctx.core.flush();
}

type ToolResult = Extract<UserBlocks[number], { type: 'tool_result' }>;

function finishStep(ctx: HandlerContext, live: Live, binding: Binding, block: ToolResult): void {
  const target = live.turn.at(-1);
  // A step the user cut short by stopping the turn is not reported as failed; the turn's own ending follows.
  if (!live.step || live.step.id !== block.tool_use_id || !target || live.approvals.size || live.interrupting) return;
  // The step the card names has finished, as a Codex card says of a command or an edit.
  const doing = live.steered === block.tool_use_id ? 'Steering…' : toolActivity(live.step, block.is_error ? 'failed' : 'finished');
  ctx.core.publish(binding, inputFor(live, target), { status: 'working', text: progressText(live.commentary, doing) });
  live.step = undefined;
}

/** The sub-agent's report comes back to Claude as the result of the tool call that started it, unless it runs in the background. */
function finishAgent(ctx: HandlerContext, live: Live, binding: Binding, block: ToolResult): void {
  const agent = live.agents.get(block.tool_use_id);
  if (!agent || live.backgroundAgents.has(block.tool_use_id)) return;
  live.agents.delete(block.tool_use_id);
  const report = toolResultText(block, '\n');
  ctx.core.publish(binding, agentCard(block.tool_use_id), block.is_error ? { status: 'failed', text: '', error: compact(report || 'The sub-agent failed.', 1500), agent }
    : { status: 'complete', text: agentReport(report), agent });
}

function onToolResults(ctx: HandlerContext, live: Live, results: { content: UserBlocks; key: string }, binding: Binding): void {
  const { content } = results;
  const blocked = content.some(b => b.type === 'text' && typeof b.text === 'string' && b.text.startsWith(stopHookFeedback));
  if (blocked && live.said.trim()) {
    // The turn carries on, so without a card of its own the answer Claude gave would go unseen. A Codex goal posts each turn's answer.
    ctx.core.publish(binding, bridgeTurn + 'report-' + results.key, { status: 'complete', text: live.said.trim() });
  }
  if (blocked) live.commentary = '';
  live.said = '';
  for (const block of content) {
    if (block.type !== 'tool_result') continue;
    finishStep(ctx, live, binding, block);
    finishAgent(ctx, live, binding, block);
  }
  ctx.core.flush();
}

/** The SDK's types call the message body required, but a replayed message can arrive without it. */
function userContent(message: { message?: { content?: Message<'user'>['message']['content'] } }) {
  return message.message?.content;
}
function replayUuid(message: { isReplay?: boolean; uuid?: string }): string | undefined {
  return message.isReplay ? message.uuid : undefined;
}

function onUser(ctx: HandlerContext, live: Live, message: Message<'user'>, binding: Binding): void {
  const read = replayUuid(message);
  if (read && live.pending.get(read)?.kind === 'input') { onReplay(ctx, live, read, binding); return; }
  const content = userContent(message);
  if (message.parent_tool_use_id === null && Array.isArray(content)) { onToolResults(ctx, live, { content, key: messageKey(message) }, binding); return; }
  if (typeof content !== 'string') return;
  // A local slash command such as `/compact` reports here and ends with an empty result.
  const output = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(content)?.[1]?.trim();
  if (output) live.localOutput = output;
}

export function handleMessage(ctx: HandlerContext, live: Live, message: SDKMessage): void {
  const binding = ctx.core.binding(live);
  if (message.type === 'assistant') { onAssistant(ctx, live, message, binding); return; }
  if (message.type === 'system') { onSystem(ctx, live, message, binding); return; }
  if (message.type === 'rate_limit_event') { onRateLimit(ctx, live, message, binding); return; }
  if (!binding) return;
  if (message.type === 'user') onUser(ctx, live, message, binding);
  else if (message.type === 'result') onResult(ctx, live, message, binding);
}
