import type { BoardService } from './board-service.js';
import { sha256Json } from './digest.js';
import type { PanelInput } from './discord-board-interaction.js';
import type { ForumAgent, RecordView } from './forum-agent.js';
import { attachmentVersion } from './forum-api.js';
import { checkoutEvidence } from './forum-evidence.js';
import { leadOpening } from './forum-lead.js';
import { compareIds } from './forum-task.js';
import { KeyedQueue } from './keyed-queue.js';

export type Reader = {
  selection?: import('./discord-forum-plans.js').PlanSelection & { back:string; inbox:string };
  publishers?: string[];
  questionOwners?: Record<string, string>;
  board: BoardService; owner: string; guild: string; channel: string; prefix: string; exclude: (id: string) => boolean;
};
export type ForumTarget = { post: string; version: string; memberVersion: number; bot: string; page: number; number: number };
export type ForumItems<T> = { items: T[]; bot: string; memberVersion: number; partial: boolean };
const unavailable = 'Forum post unavailable.';
export const deliveries = new KeyedQueue();

export async function readable<T extends { post: string }>({ board, owner }: Reader, items: T[]) {
  const ids = [...new Set(items.map(item => item.post))];
  if (board.postAccess.readPosts && ids.length) {
    const allowed = await board.postAccess.readPosts(owner, ids);
    if (!allowed) throw new Error(unavailable);
    return items.filter(item => allowed.has(item.post));
  }
  const result = [];
  for (const item of items) if (await board.postAccess(owner, item.post, 'read')) result.push(item);
  if (!await board.postAccess(owner, board.tasks.forum, 'read')) throw new Error(unavailable);
  return result;
}

export async function connect(input: PanelInput, reader: Reader, bot?: string) {
  const { ForumAgent } = await import('./forum-agent.js');
  const agent = await ForumAgent.connect(input.client.rest, reader.board.tasks.forum);
  if (agent.guild !== reader.guild || (bot && agent.me !== bot)) throw new Error(unavailable);
  return agent;
}

export function canPublish(reader: Reader, publisher: string) {
  return reader.publishers?.includes(publisher) && reader.questionOwners?.[publisher] === reader.owner;
}

export function questionOwner(reader: Reader, { task, thread, messages }: RecordView, bot: string) {
  if (!task.inboxFor) return thread.owner_id === reader.owner;
  return !!messages[0]?.author.bot && task.inboxBot === bot && task.inboxFor === reader.owner &&
    reader.questionOwners?.[thread.owner_id] === reader.owner;
}

export function operated(reader:Reader,view:RecordView,bot:string) {
  const {task,thread,messages} = view;
  const grant = task.operatorGrant;
  if (!grant || task.plan || !questionOwner(reader,view,bot)) return false;
  const lead = {bot:thread.owner_id,member:reader.owner,bridge:bot};
  return leadOpening(thread,messages,lead)===grant.message;
}

type Posts = 'active' | 'archived' | 'all';

async function candidates(agent: ForumAgent, reader: Reader, scope: Posts) {
  const { owner, questionOwners, exclude } = reader;
  const posts = (await agent.threads(scope !== 'active')).filter(t =>
    scope === 'all' || !!t.thread_metadata?.archived === (scope === 'archived'));
  const own = posts.filter(t => t.owner_id === owner);
  if (!questionOwners) return own;
  const delegated = posts.filter(t => t.owner_id !== agent.me && questionOwners[t.owner_id] === owner && !exclude(t.id));
  if (!delegated.length) return own;
  const visible = await readable(reader, delegated.map(t => ({ post: t.id, thread: t })));
  return [...own, ...visible.map(v => v.thread)];
}

export async function loadItems<T extends { post: string; id: string }>(input: PanelInput, reader: Reader,
  select: (view: RecordView, bot: string) => T[], scope: Posts = 'active'): Promise<ForumItems<T>> {
  const { board, owner, exclude } = reader;
  const before = board.memberAccess.status(owner);
  if (before.suspended || board.transferred() || !await board.postAccess(owner, board.tasks.forum, 'read')) throw new Error(unavailable);
  const agent = await connect(input, reader);
  const own = await candidates(agent, reader, scope);
  const { views } = await agent.collect(own, undefined, exclude);
  const pending = views.flatMap(view => view ? select(view, agent.me) : []);
  const visible = await readable(reader, pending);
  if (board.memberAccess.status(owner).version !== before.version || board.transferred()) throw new Error(unavailable);
  const items = visible.filter(item => !exclude(item.post)).toSorted((a, b) => compareIds(b.id, a.id));
  return { items, bot: agent.me, memberVersion: before.version, partial: views.includes(undefined) || items.length !== pending.length };
}

export function forumVersion(view: RecordView) {
  const { thread, messages, accepted, task } = view;
  const history = messages.filter(m => m.id === thread.id || accepted.has(m.id)).map(attachmentVersion);
  return sha256Json([thread.name, task, history, checkoutEvidence(view)]);
}

export function current({ board, owner, exclude }: Reader, draft: Pick<ForumTarget, 'post' | 'memberVersion'>) {
  const member = board.memberAccess.status(owner);
  if (member.suspended || member.version !== draft.memberVersion || board.transferred() || exclude(draft.post))
    {throw new Error(unavailable);}
}

export async function access(reader: Reader, draft: Pick<ForumTarget, 'post' | 'memberVersion'>, message: string, mode: 'read' | 'write' = 'write') {
  current(reader, draft);
  if (!await reader.board.postAccess(reader.owner, draft.post, mode, message)) throw new Error(unavailable);
  current(reader, draft);
}

export function link(reader: Reader, draft: { post: string }, message: string) {
  return 'https://discord.com/channels/' + reader.guild + '/' + draft.post + '/' + message;
}

type Reply = { draft: Pick<ForumTarget,'post'|'memberVersion'>; expected: string; content: string; validate: (fresh: RecordView) => void; prepare?: () => Promise<unknown> };

export async function replyOnce(agent: ForumAgent, reader: Reader, view: RecordView, reply: Reply) {
  const { draft, expected, content, validate } = reply;
  const previous = view.messages.find(m => view.accepted.has(m.id) && m.author.id === agent.me &&
    m.content === content && m.message_reference?.message_id === expected);
  let receipt = previous?.id;
  if (!receipt) {
    await reply.prepare?.();
    const result = await agent.change(draft.post, content, {
      owner: view.thread.owner_id, expected, exclude: reader.exclude,
      check: async fresh => {
        validate(fresh);
        await access(reader, draft, expected);
      }
    });
    receipt = result.receipt?.revision ?? result.revision;
  }
  await access(reader, draft, receipt);
  return link(reader, draft, receipt);
}
