import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { withDeadline } from './deadline.js';
import { temporaryDirectory } from './temporary-directory.js';
import { forumQuestion, type QuestionFormat } from './forum-native-question.js';
import { messageQuestions, visibleMessage } from './render.js';
import type { ApprovalQuestion, CodexPort, Item, RpcNotification, ServerRequest, Thread, Turn } from './types.js';

export type Harness = 'codex' | 'claude';
type Observe = (tokens:number) => void;
type Prompt = { text: string; pngs: readonly string[]; observe?: Observe; formatQuestion?: QuestionFormat };
export type Respond = (harness: Harness, prompt: string, signal?: AbortSignal, options?: Partial<Omit<Prompt, 'text'>>) => Promise<string>;

type Started = {
  thread: Thread; cwd: string; approvalPolicy: string; approvalsReviewer: string;
  activePermissionProfile?: { id: string }; runtimeWorkspaceRoots: string[];
  sandbox: { type: string; networkAccess?: boolean };
};

function isolated(result: Started, cwd: string) {
  return result.thread.ephemeral && result.thread.cwd === cwd && result.cwd === cwd &&
    result.runtimeWorkspaceRoots.length === 0 && result.sandbox.type === 'readOnly' && result.sandbox.networkAccess === false;
}

async function open(codex: CodexPort, cwd: string) {
  const permissions = 'diswarm_chat_' + crypto.randomUUID().replaceAll('-', '');
  const filesystem = { ':minimal': 'read' };
  const result = await codex.request<Started>('thread/start', {
    cwd, runtimeWorkspaceRoots: [], permissions, environments: [], ephemeral: true,
    approvalPolicy: 'never', approvalsReviewer: 'user',
    config: {
      default_permissions: permissions, permissions: { [permissions]: { filesystem, network: { enabled: false } } },
      features: { apps: false, multi_agent: false, shell_tool: false }, web_search: 'disabled'
    }
  });
  if (!isolated(result, cwd) || result.activePermissionProfile?.id !== permissions ||
      result.approvalPolicy !== 'never' || result.approvalsReviewer !== 'user')
    {throw new Error('Codex did not confirm an isolated read-only conversation.');}
  return result.thread.id;
}

function codexInput({ text, pngs }: Prompt) {
  return [{ type: 'text', text, text_elements: [] }, ...pngs.map(data => ({ type: 'image', url: 'data:image/png;base64,' + data }))];
}

function recordUsage(usage:Map<string,number>, params:NonNullable<RpcNotification['params']>) {
  const tokens = params.tokenUsage?.total?.totalTokens;
  if (Number.isSafeInteger(tokens) && tokens > (usage.get(params.turnId) ?? 0)) usage.set(params.turnId,tokens);
}

type Outcome = { answer: string | undefined } | { questions: ApprovalQuestion[] | undefined };

// The daemon can emit items before it returns the turn ID. Only the first outcome for that ID counts.
function turnOutcome(threadId: string, observe?: Observe) {
  const pending = new Map<string, Outcome>();
  const ready = Promise.withResolvers<Outcome | null>();
  let id: string | undefined;
  const usage = new Map<string, number>();
  function receive(turn: string, outcome: Outcome) {
    if (turn === id) ready.resolve(outcome);
    else if (!id && !pending.has(turn)) pending.set(turn, outcome);
  }
  async function waitFor(turn: string) {
    id = turn;
    const early = pending.get(turn);
    if (early) ready.resolve(early);
    const result = await withDeadline(ready.promise, 90000, 'Codex turn timed out.');
    const tokens = usage.get(turn);
    if (tokens) observe?.(tokens);
    return result;
  }
  const answers = new Map<string, string>();
  function listen({ method, params }: RpcNotification) {
    if (params?.threadId !== threadId) return;
    if (observe && method === 'thread/tokenUsage/updated') recordUsage(usage, params);
    if (method === 'turn/completed') {
      const turn: Turn = params.turn;
      receive(turn.id, { answer: turn.status === 'completed' ? answers.get(turn.id) : undefined });
    }
    if (method === 'item/completed') onItem(params.turnId, params.item);
  }
  function onItem(turn: string, item?: Item) {
    if (item?.type !== 'agentMessage' || item.phase === 'commentary') return;
    if (item.delivery === 'async') receive(turn, { questions: messageQuestions(item) });
    else if (visibleMessage(item)) answers.set(turn, item.text);
    else answers.delete(turn);
  }
  function requested({ method, params }: ServerRequest) {
    if (params?.threadId !== threadId) return;
    if (typeof params.turnId !== 'string') return stop();
    receive(params.turnId, method === 'item/tool/requestUserInput'
      ? { questions: params.questions ?? undefined } : { answer: undefined });
  }
  function stop() { ready.resolve(null); }
  return { listen, requested, waitFor, stop };
}

export async function codexReply(codex: CodexPort, cwd: string, prompt: string | Prompt, signal: AbortSignal = new AbortController().signal) {
  signal.throwIfAborted();
  const threadId = await open(codex, cwd);
  signal.throwIfAborted();
  const request: Prompt = typeof prompt === 'string' ? { text:prompt, pngs:[] } : prompt;
  const { listen, requested, waitFor, stop } = turnOutcome(threadId, request.observe);
  signal.addEventListener('abort', stop, { once: true });
  codex.on('notification', listen);
  codex.on('serverRequest', requested);
  codex.on('disconnected', stop);
  let active: string | undefined;
  try {
    const { turn } = await codex.request<{ turn: Turn }>('turn/start', {
      threadId, input: codexInput(request)
    });
    active = turn.id;
    const result = await waitFor(turn.id);
    signal.throwIfAborted();
    if (result && 'questions' in result) return forumQuestion(result.questions, request.formatQuestion);
    if (!result?.answer) throw new Error('Codex gave no final answer.');
    active = undefined;
    return result.answer;
  } finally {
    signal.removeEventListener('abort', stop);
    codex.off('notification', listen);
    codex.off('serverRequest', requested);
    codex.off('disconnected', stop);
    if (active && codex.connected) await codex.request('turn/interrupt', { threadId, turnId: active }).catch(() => {});
  }
}

async function codexAnswer(cwd: string, prompt: Prompt, signal?: AbortSignal) {
  const { CodexClient } = await import('./codex.js');
  const { defaultSocket } = await import('./config.js');
  const codex = new CodexClient(defaultSocket());
  signal?.throwIfAborted();
  const ready = once(codex, 'ready', { signal });
  codex.start();
  try {
    await withDeadline(ready, 15000, 'Codex daemon unavailable.');
    return await codexReply(codex, cwd, prompt, signal);
  } finally { codex.stop(); }
}

function claudeInput({ text, pngs }: Prompt) {
  if (!pngs.length) return text;
  return [{ type: 'text' as const, text }, ...pngs.map(data => ({
    type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png' as const, data }
  }))];
}

async function claudeAnswer(cwd: string, prompt: Prompt, signal?: AbortSignal) {
  const { claudeSdkModule, responseTokens } = await import('./claude-query.js');
  signal?.throwIfAborted();
  const abortController = new AbortController();
  let stream: Query | undefined;
  const close = () => { try { stream?.close(); } catch { /* Already closed. */ } };
  const abort = () => { abortController.abort(signal?.reason); close(); };
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, 90000);
  async function* input() {
    yield { type: 'user' as const, parent_tool_use_id: null, message: { role: 'user' as const, content: claudeInput(prompt) } };
  }
  try {
    stream = await claudeSdkModule().query(input(), {
      cwd, tools: [], settingSources: [], strictMcpConfig: true, mcpServers: {}, persistSession: false, abortController
    });
    if (abortController.signal.aborted) close();
    abortController.signal.throwIfAborted();
    for await (const m of stream)
      {if (m.type === 'result' && m.subtype === 'success' && !m.is_error) {
        abortController.signal.throwIfAborted();
        prompt.observe?.(responseTokens(m.usage));
        return m.result;
      }}
    throw new Error('Claude Code gave no final answer.');
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}

export const nativeReply: Respond = async (harness, text, signal, { pngs = [], observe, formatQuestion } = {}) => {
  signal?.throwIfAborted();
  await using dir = await temporaryDirectory(join(tmpdir(), 'diswarm-chat-'));
  const prompt = { text, pngs, observe, formatQuestion };
  return harness === 'codex' ? await codexAnswer(dir.path, prompt, signal) : await claudeAnswer(dir.path, prompt, signal);
};
