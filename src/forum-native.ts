import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { withDeadline } from './deadline.js';
import { temporaryDirectory } from './temporary-directory.js';
import type { CodexPort, RpcNotification, ServerRequest, Thread, Turn } from './types.js';

export type Harness = 'codex' | 'claude';
type Observe = (tokens:number) => void;
export type Respond = (harness: Harness, prompt: string, signal?: AbortSignal, options?: { pngs?: readonly string[]; observe?: Observe }) => Promise<string>;
type Prompt = { text: string; pngs: readonly string[]; observe?: Observe };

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
    throw Error('Codex did not confirm an isolated read-only conversation.');
  return result.thread.id;
}

function codexInput(prompt: string | Prompt) {
  const { text, pngs } = typeof prompt === 'string' ? { text: prompt, pngs: [] } : prompt;
  return [{ type: 'text', text, text_elements: [] }, ...pngs.map(data => ({ type: 'image', url: 'data:image/png;base64,' + data }))];
}

function observer(prompt:string | Prompt) { return typeof prompt === 'string' ? undefined : prompt.observe; }

function recordUsage(usage:Map<string,number>, params:NonNullable<RpcNotification['params']>) {
  const tokens = params.tokenUsage?.total?.totalTokens;
  if (Number.isSafeInteger(tokens) && tokens > (usage.get(params.turnId) ?? 0)) usage.set(params.turnId,tokens);
}

export async function codexReply(codex: CodexPort, cwd: string, prompt: string | Prompt, signal: AbortSignal = new AbortController().signal) {
  signal.throwIfAborted();
  const threadId = await open(codex, cwd);
  signal.throwIfAborted();
  const observe = observer(prompt);
  const usage = new Map<string,number>();
  const answers = new Map<string, string>();
  const completed = Promise.withResolvers<Turn | null>();
  const listen = ({ method, params }: RpcNotification) => {
    if (params?.threadId !== threadId) return;
    if (observe && method === 'thread/tokenUsage/updated') recordUsage(usage, params);
    const item = params.item;
    if (method === 'item/completed' && item?.type === 'agentMessage' && item.phase !== 'commentary')
      answers.set(params.turnId, item.text);
    if (method === 'turn/completed') completed.resolve(params.turn);
  };
  const stop = () => completed.resolve(null);
  const requested = (request: ServerRequest) => { if (request.params?.threadId === threadId) stop(); };
  signal.addEventListener('abort', stop, { once: true });
  codex.on('notification', listen);
  codex.on('serverRequest', requested);
  codex.on('disconnected', stop);
  let active: string | undefined;
  try {
    const { turn } = await codex.request<{ turn: Turn }>('turn/start', {
      threadId, input: codexInput(prompt)
    });
    active = turn.id;
    const result = await withDeadline(completed.promise, 90000, 'Codex turn timed out.');
    signal.throwIfAborted();
    const answer = answers.get(turn.id);
    if (result?.id !== turn.id || result.status !== 'completed' || !answer) throw Error('Codex gave no final answer.');
    active = undefined;
    const tokens = usage.get(turn.id);
    if (tokens) observe?.(tokens);
    return answer;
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
      if (m.type === 'result' && m.subtype === 'success' && !m.is_error) {
        abortController.signal.throwIfAborted();
        prompt.observe?.(responseTokens(m.usage));
        return m.result;
      }
    throw Error('Claude Code gave no final answer.');
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}

export const nativeReply: Respond = async (harness, text, signal, { pngs = [], observe } = {}) => {
  signal?.throwIfAborted();
  await using dir = await temporaryDirectory(join(tmpdir(), 'diswarm-chat-'));
  const prompt = { text, pngs, observe };
  return harness === 'codex' ? await codexAnswer(dir.path, prompt, signal) : await claudeAnswer(dir.path, prompt, signal);
};
