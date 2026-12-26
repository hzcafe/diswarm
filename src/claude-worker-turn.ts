import type { Query, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { assistantContent, seededUuid, type Inbox, recordResponse, responseTokens, resultFailure, toolActivity, type ToolCall, totalResponseTokens, validCost } from './claude-query.js';
import { outputTool, type WorkerAccess } from './claude-worker-sdk.js';
import type { PermissionRelay } from './permission-relay.js';
import { progressText } from './render.js';
import type { Store } from './store.js';
import type { Binding } from './types.js';

export type WorkerOutcome =
  | { status: 'completed'; text: string; error?: never }
  | { status: 'failed'; error: string; text?: never }
  | { status: 'interrupted'; error?: string; text?: never };
export type Running = WorkerState & { query: Query };
export interface WorkerState {
  thread: string; turn: string; inbox: Inbox; interrupting: boolean; model?: string;
  access: WorkerAccess;
  approvals: PermissionRelay;
  /** Message uuids of steers Claude has not answered yet. */
  steers: Set<string>;
  /** Model IDs that confirm the run's selection, when it made one. */
  expectedModels?: string[];
  /** Tokens of the turns this run has finished, and of each response in the turn now running. */
  settledTokens: number;
  responses: Map<string, number>;
  /** What the turn had cost before a bridge restart, when this process picked it up again. */
  baseUsdMicros: number;
  /** What the worker last said, and the step its card names, shown as on a session's card. */
  said?: string;
  step?: ToolCall;
}
export type CardStatus = 'working' | 'waiting' | 'paused' | 'complete' | 'interrupted' | 'failed';

/** Where a worker turn's progress goes while its messages arrive. */
export interface TurnView {
  show(run: WorkerState, status: CardStatus, text: string, error?: string): void;
  meterTurn(run: Running, usdMicros?: number): void;
}

type Message<T extends SDKMessage['type']> = Extract<SDKMessage, { type: T }>;
type Init = Extract<Message<'system'>, { subtype: 'init' }>;
type Result = Message<'result'>;

function stopped(run: Running, error: string): WorkerOutcome {
  void run.query.interrupt().catch(() => {});
  return { status: 'failed', error };
}

function confirmInit(run: Running, message: Init, view: TurnView): WorkerOutcome | undefined {
  run.model = message.model;
  // Confirm the tool set Claude actually loaded, like Codex's permission profile echo.
  const { tools, permissionMode } = run.access;
  const extra = [...message.tools.filter(t => !tools.includes(t) && t !== outputTool), ...message.mcp_servers.map(s => 'mcp:' + s.name)];
  if (message.permissionMode !== permissionMode) extra.push('mode ' + message.permissionMode);
  if (extra.length) {
    return stopped(run, `Claude did not confirm the ${permissionMode === 'dontAsk' ? 'read-only Review' : 'worker'} tools and permissions: ` + extra.join(', '));
  }
  if (run.expectedModels && !run.expectedModels.includes(message.model)) {
    return stopped(run, 'Claude did not confirm the run’s model selection: it started ' + message.model + '.');
  }
  view.show(run, 'working', 'Working…');
  return undefined;
}

function showAssistant(run: Running, message: Message<'assistant'>, view: TurnView): undefined {
  if (recordResponse(run.responses, message.message)) view.meterTurn(run);
  if (message.parent_tool_use_id !== null) return undefined;
  const { calls, text } = assistantContent(message);
  const tool = calls.findLast(b => b.name !== outputTool);
  // What the worker says between steps stays on its card above the step it is on, as on a session's card.
  run.said = text || run.said;
  run.step = tool?.id ? tool : undefined;
  if (tool || run.said) view.show(run, 'working', progressText(run.said, tool && toolActivity(tool)));
  return undefined;
}

/** The SDK's types call the message body required, but a replayed message can arrive without it. */
function userBlocks(message: { message?: { content?: Message<'user'>['message']['content'] } }) {
  const content = message.message?.content;
  return Array.isArray(content) ? content : [];
}

function finishSteps(run: Running, message: Message<'user'>, view: TurnView): undefined {
  if (message.parent_tool_use_id !== null) return undefined;
  for (const block of userBlocks(message)) {
    if (block.type !== 'tool_result' || run.step?.id !== block.tool_use_id || run.approvals.size || run.interrupting) continue;
    // A step a steer cut short is the steer taking over, not a failure.
    view.show(run, 'working', progressText(run.said, run.steers.size ? 'Steering…' : toolActivity(run.step, block.is_error ? 'failed' : 'finished')));
    run.step = undefined;
  }
  return undefined;
}

/** True when the result answers the last steer, or no steer is waiting. */
function answersSteers(run: Running, message: Result): boolean {
  const last = [...run.steers].at(-1);
  if (last === undefined) return true;
  // A steer ends the turn it interrupts. The worker's answer is the result that names the last steer.
  const answered = message.user_message_uuids ?? (message.user_message_uuid ? [message.user_message_uuid] : []);
  for (const uuid of answered) run.steers.delete(uuid);
  return answered.includes(last);
}

function settle(run: Running, message: Result, view: TurnView): WorkerOutcome | undefined {
  // The result's totals replace the running count for the turn that just ended. The cost is the query's total so far.
  run.settledTokens += responseTokens(message.usage) || totalResponseTokens(run.responses);
  run.responses.clear();
  view.meterTurn(run, validCost(message.total_cost_usd) ? run.baseUsdMicros + Math.round(message.total_cost_usd * 1e6) : undefined);
  if (run.interrupting) return { status: 'interrupted' };
  if (!answersSteers(run, message)) { view.show(run, 'working', 'Steering…'); return undefined; }
  if (message.subtype === 'error_max_budget_usd') return { status: 'failed', error: 'The run’s USD budget ran out during this turn.' };
  if (message.subtype !== 'success' || message.is_error) return { status: 'failed', error: resultFailure(message) };
  const output: unknown = message.structured_output;
  if (!output || typeof output !== 'object') return { status: 'failed', error: 'Claude returned no structured result.' };
  return { status: 'completed', text: JSON.stringify(output) };
}

interface Delivery { store: Store; binding: Binding; run: Running | undefined; epoch: string; endApprovals: (run: Running, reason: string) => void }

/**
 * A Discord message in a worker's session post steers the turn the worker is running. The
 * swarm starts every worker turn itself, so a message that arrives between turns has nothing to join.
 */
export function deliverInputs({ store, binding, run, epoch, endApprovals }: Delivery): void {
  for (const input of store.readyInputs(binding.threadId).filter(i => i.state === 'new')) {
    store.inputState(input.id, 'queued', epoch);
    let text = 'This worker is not running a turn, so the message was not delivered. Follow the work in its task post.';
    if (run) {
      const uuid = seededUuid('diswarm-worker-input:' + input.id);
      run.steers.add(uuid);
      // Claude reads the message only after an open permission request is answered, so the message declines it.
      endApprovals(run, 'A message in the worker session replaced this request.');
      run.inbox.send(input.text, { uuid, priority: 'now' });
      text = 'Sent to the running worker. It reads the message at its next tool boundary.'
        + (JSON.parse(input.images).length ? ' Attached images were not forwarded.' : '');
    }
    store.publishResponse(binding, { messageId: input.id }, { status: 'complete', text });
  }
}

/** The summary a worker's structured result gives, for its card. */
export function resultSummary(text: string | undefined): string {
  if (!text) return '';
  try {
    const parsed: unknown = JSON.parse(text);
    const summary: unknown = typeof parsed === 'object' && parsed !== null && 'summary' in parsed ? parsed.summary : undefined;
    if (summary === undefined || summary === null) return '';
    return typeof summary === 'string' ? summary : JSON.stringify(summary);
  } catch { return ''; /* Not JSON. */ }
}

/** Returns the turn outcome once Claude reports a result. */
export function workerMessage(run: Running, message: SDKMessage, view: TurnView): WorkerOutcome | undefined {
  if (message.type === 'system' && message.subtype === 'init') return confirmInit(run, message, view);
  if (message.type === 'assistant') return showAssistant(run, message, view);
  if (message.type === 'user') return finishSteps(run, message, view);
  if (message.type === 'result') return settle(run, message, view);
  return undefined;
}
