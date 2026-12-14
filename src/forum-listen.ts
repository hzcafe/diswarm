import { setTimeout as sleep } from 'node:timers/promises';
import { sha256Json } from './digest.js';
import { missing, scanConcurrency, type Discussion, type ForumAgent } from './forum-agent.js';
import { chatTagged } from './session-post.js';
import { SessionPost } from './forum-discussion.js';
import { chatPrompt } from './forum-prompt.js';
import { whileCurrent } from './forum-inference.js';
import { attachmentVersion, type ForumMessage, type ForumThread } from './forum-api.js';
import { nativeReply, type Harness, type Respond } from './forum-native.js';
import { compareIds, controlText, replyTo } from './forum-task.js';

type Options = {
  harness: Harness; actors: Set<string>; bot: boolean; images?: boolean; limit: number; seconds: number; signal?: AbortSignal;
} & ({ post: string } | { after: string });
type Audience = Pick<Options, 'actors' | 'bot'> & { me: string };
type Receipt = { post: string; input: string; reply: string };
type Head = { last: string; until: number };
class ReplyStopped extends Error {}
const checkActive = (options: Options) => options.signal?.throwIfAborted();

function candidate(thread: ForumThread, options: Options) {
  if (thread.thread_metadata?.archived || !options.actors.has(thread.owner_id)) return false;
  return 'post' in options ? thread.id === options.post : compareIds(thread.id, options.after) > 0;
}

function incoming(m: ForumMessage, audience: Audience) {
  return !m.webhook_id && !!m.author.bot === audience.bot && audience.actors.has(m.author.id) &&
    !controlText(m.content.trimStart()) && (!!m.content.trim() || m.attachments.length > 0);
}

function canStop(m: ForumMessage, owner: string, author: string | undefined, answered: boolean) {
  return !m.edited_timestamp && !answered && (owner === m.author.id || author === m.author.id);
}

function assistantReply(m: ForumMessage, me: string, stopped: boolean) {
  return m.author.id === me && !m.webhook_id && !stopped && !controlText(m.content);
}

function historyOf({ thread, messages }: Discussion, audience: Audience) {
  const inputs = new Map<string, string>();
  const answered = new Set<string>(), stopped = new Set<string>();
  const replies = new Set<string>();
  for (const m of messages) {
    const sender = incoming(m, audience);
    if (sender && m.content.trim() !== '!stop') {
      inputs.set(m.id, m.author.id);
      continue;
    }
    const id = replyTo(m, thread);
    if (!id || !inputs.has(id)) continue;
    if (sender && canStop(m, thread.owner_id, inputs.get(id), answered.has(id))) stopped.add(id);
    else if (assistantReply(m, audience.me, stopped.has(id))) {
      answered.add(id);
      replies.add(m.id);
    }
  }
  const visible = messages.filter(m => replies.has(m.id) || (inputs.has(m.id) && !stopped.has(m.id)));
  return { inputs, answered, stopped, visible };
}

function context(view: Discussion, audience: Audience, target?: string) {
  const { thread, messages } = view;
  const starter = messages[0];
  if (!starter || thread.thread_metadata?.archived || !incoming(starter, audience)) return undefined;
  if (messages.some(m => m.author.id === thread.owner_id && controlText(m.content.trimStart()))) return undefined;
  const { inputs, answered, stopped, visible } = historyOf(view, audience);
  if (target && stopped.has(target)) throw new ReplyStopped();
  const input = visible.find(m => inputs.has(m.id) && (target ? m.id === target : !answered.has(m.id)));
  if (!input) return undefined;
  const history = visible.slice(0, visible.indexOf(input) + 1);
  return { input, history, digest: sha256Json(history.map(attachmentVersion)) };
}

async function conversation(agent: ForumAgent, id: string, known?: ForumThread) {
  try { return await agent.discussion(id, known); }
  catch (error) { if (!missing(error)) throw error; return undefined; }
}

type Listener = Options & { prepare?: ReturnType<typeof chatPrompt>; selected?: ForumThread };

async function reply(agent: ForumAgent, post: string, options: Listener, respond: Respond) {
  checkActive(options);
  const view = await conversation(agent, post, options.selected);
  if (!view) return undefined;
  const audience = { ...options, me: agent.me };
  const pending = context(view, audience);
  if (!pending) return undefined;
  const { input, history, digest } = pending;
  const prepare = options.prepare ?? chatPrompt(options.images);
  const prompt = await prepare(history, agent.me);
  if (prompt.downloaded) {
    const fresh = await conversation(agent, post);
    if (!fresh || context(fresh, audience)?.digest !== digest) return undefined;
  }
  const check = (fresh: Discussion) => {
    checkActive(options);
    if (context(fresh, audience, input.id)?.digest !== digest) throw Error('Conversation changed before delivery. Read it again.');
  };
  const text = await whileCurrent(options.signal, async () => check(await agent.discussion(post)),
    signal => respond(options.harness, prompt.text, signal, prompt.pngs));
  const response = await agent.answer(post, input.id, text.trim(), check);
  return { post, input: input.id, reply: response.id };
}

export async function respondOnce(agent: ForumAgent, post: string, options: Listener, respond: Respond) {
  try { return await reply(agent, post, options, respond); }
  catch (error) {
    if (error instanceof ReplyStopped || error instanceof SessionPost) return undefined;
    throw error;
  }
}

function idle(thread: ForumThread, heads: Map<string, Head>) {
  const prior = heads.get(thread.id);
  return prior && prior.last === thread.last_message_id && prior.until > Date.now();
}

// A slow model can outlive the permissions or content of a prefetched post.
// Discovery yields IDs only. The selected conversation gets a fresh read before inference.
async function* discover(agent: ForumAgent, threads: ForumThread[], options: Options, heads: Map<string, Head>) {
  const audience = { ...options, me: agent.me };
  const peek = async (thread: ForumThread) => {
    const view = await conversation(agent, thread.id, thread);
    return view && context(view, audience) ? thread.id : undefined;
  };
  for (let i = 0; i < threads.length;) {
    checkActive(options);
    const batch = threads.slice(i, i + (i ? scanConcurrency : 1));
    i += batch.length;
    for (const t of batch) {
      if (t.last_message_id) heads.set(t.id, { last: t.last_message_id, until: Date.now() + 30000 });
    }
    const [first] = batch;
    if (batch.length === 1 && first) {
      yield first.id;
      continue;
    }
    const results = await Promise.allSettled(batch.map(peek));
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      if (result.value) yield result.value;
    }
  }
}

async function poll(agent: ForumAgent, options: Options, heads: Map<string, Head>) {
  checkActive(options);
  const only = 'post' in options ? options.post : undefined;
  const threads = await agent.threads(false, only);
  checkActive(options);
  const restricted = !options.bot && agent.chatTags.length;
  const candidates = threads.filter(t => (!restricted || chatTagged(agent.chatTags, t.applied_tags)) &&
    candidate(t, options) && !idle(t, heads));
  return { candidates, selected: only ? threads[0] : undefined };
}

export async function listenForum(agent: ForumAgent, options: Options, respond: Respond = nativeReply,
  pause: (ms: number) => Promise<void> = ms => sleep(ms, undefined, { signal: options.signal })) {
  const receipts: Receipt[] = [];
  const listener = { ...options, prepare: chatPrompt(options.images) };
  const heads = new Map<string, Head>();
  const duration = options.seconds * 1000;
  let end = Date.now() + duration;
  for (;;) {
    const before = receipts.length;
    const { candidates, selected } = await poll(agent, options, heads);
    for await (const id of discover(agent, candidates, options, heads)) {
      const receipt = await respondOnce(agent, id, { ...listener, selected }, respond);
      if (!receipt) continue;
      heads.delete(id);
      receipts.push(receipt);
      if (receipts.length === options.limit) break;
      end = Date.now() + duration;
    }
    if (receipts.length === options.limit || Date.now() >= end) break;
    const interval = receipts.length > before ? 250 : 3000;
    await pause(Math.min(end - Date.now(), interval, duration / 2));
  }
  return { me: agent.me, harness: options.harness, receipts };
}
