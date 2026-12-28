import { withDeadline } from './deadline.js';
import { sha256Hex } from './digest.js';
import { inline } from './render.js';
import type { Options, Query, SDKControlGetUsageResponse, SDKMessage, SDKResultMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

type Sdk = typeof import('@anthropic-ai/claude-agent-sdk');

/** Loads the Agent SDK on first use and starts queries with the configured Claude Code executable. */
export function claudeSdkModule(configured?: string) {
  let sdk: Promise<Sdk> | undefined;
  const load = () => sdk ??= import('@anthropic-ai/claude-agent-sdk');
  // The SDK's bundled CLI is not part of a compiled release, which uses `claude` from PATH instead.
  const executable = configured ?? (import.meta.path.startsWith('/$bunfs') ? Bun.which('claude') ?? undefined : undefined);
  return {
    load,
    async query(prompt: AsyncIterable<SDKUserMessage>, options: Options): Promise<Query> {
      return (await load()).query({ prompt, options: { ...options, ...(executable ? { pathToClaudeCodeExecutable: executable } : {}) } });
    },
  };
}

/** Async input stream for the SDK's streaming-input mode. */
export class Inbox implements AsyncIterable<SDKUserMessage> {
  private controller?: ReadableStreamDefaultController<SDKUserMessage>;
  private readonly reader = new ReadableStream<SDKUserMessage>({ start: controller => { this.controller = controller; } }).getReader();

  send(content: SDKUserMessage['message']['content'], options: Pick<SDKUserMessage, 'uuid' | 'priority'> = {}): void {
    this.push({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content }, ...options });
  }
  push(message: SDKUserMessage): void { this.controller?.enqueue(message); }
  get closed() { return this.controller === undefined; }
  close(): void { this.controller?.close(); this.controller = undefined; }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      const result = await this.reader.read();
      if (result.done) return;
      yield result.value;
    }
  }
}

/** A turn continued after a bridge restart that then worked this long was not what brought the bridge down, so the count of restarts in a row starts again. */
export const restartSettledMs = 10 * 60_000;
/** The SDK's live usage query. Its name says it may change, so callers treat a missing or failing one as no answer. */
export function liveUsage(query: Partial<Pick<Query, 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'>>): Promise<SDKControlGetUsageResponse> | undefined {
  if (typeof query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET !== 'function') return undefined;
  return withDeadline(query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), 3000);
}

export function validCost(usd: unknown): usd is number {
  return typeof usd === 'number' && Number.isFinite(usd) && usd >= 0;
}

type ActivityState = 'started' | 'finished' | 'failed';
const inputText = (input: ToolCall['input'], key: string) => typeof input[key] === 'string' ? inline(input[key]) : undefined;
const commandVerb: Record<ActivityState, string> = { started: 'Running', finished: 'Finished', failed: 'Command failed:' };
function editActivity({ input }: ToolCall, state: ActivityState) {
  const file = inputText(input, 'file_path') ?? inputText(input, 'notebook_path');
  return file && `${state === 'started' ? 'Editing' : 'Finished editing'} ${file}`;
}
const coordinating = () => 'Coordinating agents…';
const namedActivities = new Map<string, (call: ToolCall, state: ActivityState) => string | undefined>([
  ['Bash', ({ input }, state) => {
    const command = inputText(input, 'command');
    return command && `${commandVerb[state]} ${command}`;
  }],
  ['Edit', editActivity],
  ['Write', editActivity],
  ['NotebookEdit', editActivity],
  ['WebSearch', (_, state) => state === 'started' ? 'Searching the web…' : 'Search complete'],
  ['Agent', coordinating],
  ['Task', coordinating],
]);
const mcpTool = /^mcp__(.+?)__(.+)$/;
const detailKeys = ['file_path', 'pattern', 'path', 'url', 'description'];

/** What a working card says about one tool call, in the words a Codex card uses for the same kind of step. */
export function toolActivity(call: ToolCall, state: ActivityState = 'started'): string {
  const named = namedActivities.get(call.name)?.(call, state);
  if (named) return named;
  const verb = state === 'started' ? 'Using' : 'Finished';
  const mcp = mcpTool.exec(call.name);
  if (mcp) return `${verb} ${inline(mcp[1] + '/' + mcp[2])}`;
  const detail = detailKeys.map(key => inputText(call.input, key)).find(Boolean);
  return `${verb} ${inline(call.name)}${detail ? ' · ' + detail : ''}`;
}
export interface ToolCall { id: string; name: string; input: Record<string, unknown> }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
// The SDK's types promise these fields, but a message from an older or newer CLI can omit them.
const sdkList = <T>(items: readonly T[] | null | undefined): readonly T[] => items ?? [];
const sdkText = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const sdkErrors = (errors: unknown) => Array.isArray(errors) ? errors.join('; ') : '';

export function assistantContent(message: Extract<SDKMessage, { type: 'assistant' }>) {
  const calls: ToolCall[] = [];
  const parts: string[] = [];
  for (const block of sdkList(message.message.content)) {
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    if (block.type === 'tool_use') {
      const { id, name, input } = block;
      calls.push({ id, name: name || 'tool', input: isRecord(input) ? input : {} });
    }
  }
  return { calls, parts, text: parts.join('\n\n').trim() };
}

type UserBlock = Exclude<SDKUserMessage['message']['content'], string>[number];
export function toolResultText(block: Extract<UserBlock, { type: 'tool_result' }>, separator: '' | '\n') {
  if (typeof block.content === 'string') return block.content;
  if (!Array.isArray(block.content)) return '';
  const text = block.content.map(part => isRecord(part) && 'text' in part ? part.text : '').join(separator);
  return separator ? text.trim() : text;
}

type ResponseUsage = Extract<SDKMessage, { type: 'assistant' }>['message']['usage'];
const tokenFields = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'] as const;
export function responseTokens(usage?: Pick<ResponseUsage, typeof tokenFields[number]> | null): number {
  let total = 0;
  for (const field of tokenFields) {
    const value = usage?.[field];
    if (typeof value === 'number') total += value;
  }
  return Number.isSafeInteger(total) && total > 0 ? total : 0;
}

// The SDK can repeat usage on several messages from one response.
export function recordResponse(responses: Map<string, number>, response: Extract<SDKMessage, { type: 'assistant' }>['message']): boolean {
  const tokens = responseTokens(response.usage);
  if (!response.id || !tokens) return false;
  responses.set(response.id, tokens);
  return true;
}

export function totalResponseTokens(responses?: ReadonlyMap<string, number>): number {
  return Array.from(responses?.values() ?? []).reduce((sum, tokens) => sum + tokens, 0);
}

type Uuid = `${string}-${string}-${string}-${string}-${string}`;
/** A deterministic RFC 4122-shaped ID. The seed names what it identifies, so a retry reuses the ID. */
export function seededUuid(seed: string): Uuid {
  const h = sha256Hex(seed);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h.charAt(16), 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const failures: Record<string, string> = {
  error_during_execution: 'Claude stopped with an error while working.',
  error_max_turns: 'Claude reached its turn limit.',
  error_max_budget_usd: 'Claude reached its spending limit.',
  error_max_structured_output_retries: 'Claude could not produce the requested output.',
};
/** Why a failed result failed, in words: Claude's own error text when it gave one. */
export function resultFailure(message: SDKResultMessage): string {
  if (message.subtype === 'success') return sdkText(message.result) || 'Claude reported an error.';
  return sdkErrors(message.errors) || failures[message.subtype] || message.subtype.replaceAll('_', ' ');
}
