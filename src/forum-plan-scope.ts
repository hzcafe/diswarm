import { Routes } from 'discord.js';
import { sha256Json } from './digest.js';
import { summary, type ForumAgent, type RecordView } from './forum-agent.js';
import type { Transport } from './forum-api.js';
import { draftBrief } from './forum-create.js';
import { starterLine } from './forum-graph.js';
import { compareIds, discordId } from './forum-task.js';

const unavailable = 'Missing or inconsistent plan index. Check the published plan and its task posts.';
const pageSize = 70;
const heading = (receipt: string) => '-# Plan index · ' + receipt + ' · ';

export function publication(digest: string, tasks: { key?: string; id: string }[]) {
  const ids = tasks.map(t => t.id);
  const receipt = sha256Json([digest, ids]);
  const result = 'Published ' + tasks.length + ' tasks.\n-# Plan receipt ' + receipt;
  const links = tasks.map(({ key, id }, i) => (key ?? i + 1) + ' · <#' + id + '>').join('\n');
  if (result.length + links.length <= 1990) return { result: result + '\n' + links, pages: [] };
  const pages = [];
  for (let i = 0; i < ids.length; i += pageSize) {
    const page = ids.slice(i, i + pageSize).map(id => '<#' + id + '>').join(' ');
    pages.push(heading(receipt) + (pages.length + 1) + '\n' + page);
  }
  return { result, pages };
}

function indexMessages({ messages, thread, task }: RecordView) {
  return new Set(messages.filter(m => m.author.id === thread.owner_id && m.author.bot && !m.webhook_id &&
    !m.edited_timestamp && (task.state !== 'done' || compareIds(m.id, task.revision) < 0)).map(m => m.content));
}

export function checkPages(view: RecordView, pages: string[]) {
  const present = indexMessages(view);
  if (pages.some(page => !present.has(page))) throw Error(unavailable);
}

// Longer releases used to retain only the digest. Keeping the result unchanged lets older publishers replay it.
export async function stagePages(rest: Transport, view: RecordView, pages: string[]) {
  const present = indexMessages(view);
  for (const content of pages) {
    if (present.has(content)) continue;
    const nonce = sha256Json([view.thread.id, content]).slice(0, 24);
    await rest.post(Routes.channelMessages(view.thread.id), { body: {
      content, allowed_mentions: { parse: [], replied_user: false }, nonce, enforce_nonce: true
    } });
  }
}

function pageLinks(view: RecordView, receipt: string) {
  const prefix = heading(receipt);
  const pages = new Map<number, string[]>();
  for (const text of indexMessages(view)) {
    if (!text.startsWith(prefix)) continue;
    const [number, links] = text.slice(prefix.length).split('\n');
    if (!links || !number || pages.has(Number(number))) throw Error(unavailable);
    pages.set(Number(number), links.split(' '));
  }
  return Array.from({ length: pages.size }, (_, i) => pages.get(i + 1) ?? []).flat();
}

function planOpening(view: RecordView) {
  const { task, thread, messages } = view;
  const [root] = messages;
  const brief = root && draftBrief(root);
  const start = brief && /^Preparing ([1-9]\d*) tasks\. Publication releases them together\.\n-# Plan SHA-256 ([a-f0-9]{64})$/.exec(brief);
  const adoption = task.adoption;
  const opened = messages.find(m => m.id === adoption?.message);
  if (!start || !adoption || task.state !== 'done' || task.holder !== thread.owner_id ||
      opened?.content !== '!task <@' + thread.owner_id + '>' + starterLine(adoption.version))
    throw Error('Choose a released plan post.');
  return { count: start[1], digest: start[2] };
}

function releasedIds(view: RecordView) {
  const { count, digest } = planOpening(view);
  const [description, proof, ...lines] = (view.task.result ?? '').split('\n');
  const receipt = proof?.match(/^-# Plan receipt ([a-f0-9]{64})$/)?.[1];
  if (!receipt || description !== 'Published ' + count + ' tasks.') throw Error(unavailable);
  const links = lines.length ? lines : pageLinks(view, receipt);
  const ids = links.map(line => discordId(line.match(/^(?:[\w.-]+ · )?<#(\d+)>$/)?.[1]));
  if (ids.length !== Number(count) || new Set(ids).size !== ids.length || sha256Json([digest, ids]) !== receipt)
    throw Error(unavailable);
  return ids;
}

export function originalPlan({ messages, task }: RecordView) {
  const opening = messages.find(m => m.id === task.adoption?.message);
  if (!messages[0] || !draftBrief(messages[0]) || !opening) throw Error(unavailable);
  return opening.content.match(/ after <#(\d+)>/)?.[1];
}

type Audience = { origin: string; allow: (ids: string[]) => Promise<void>; beforeRead: (id: string) => Promise<void> };
type ReadOptions = { audience?: Audience; release?: string };

function memberIds(gate: RecordView, release?: string, origin?: string) {
  if (release !== undefined && gate.task.revision !== release) throw Error('Use this plan’s release ID for --after.');
  const ids = releasedIds(gate);
  if (origin && origin !== gate.thread.id && !ids.includes(origin)) throw Error(unavailable);
  return ids;
}

export async function readPlan(agent: ForumAgent, plan: string, trusted?: Set<string>, { audience, release }: ReadOptions = {}) {
  const [thread] = await agent.threads(true, plan);
  if (!thread || (trusted && !trusted.has(thread.owner_id))) throw Error('Choose a trusted plan publisher with --from.');
  const read = agent.snapshot(undefined, audience?.beforeRead, release !== undefined);
  const gate = await read(plan, thread);
  const ids = memberIds(gate, release, audience?.origin);
  await audience?.allow(ids);
  const views = await Promise.all(ids.map(id => read(id)));
  if (!views.every(view => view.thread.owner_id === thread.owner_id && originalPlan(view) === plan)) throw Error(unavailable);
  return { publisher: thread.owner_id, release: gate.task.revision, views };
}

export async function planStatus(agent: ForumAgent, plan: string) {
  const { publisher, release, views } = await readPlan(agent, plan);
  const counts: Record<string, number> = {};
  const tasks = views.map(view => {
    const { id, title, state, url, assignee, holder, review, waitingFor, archived, revision } = summary(view);
    counts[state] = (counts[state] ?? 0) + 1;
    return { id, title, state, url, assignee, holder, reviewer: review?.reviewer, waitingFor, archived, revision };
  });
  return { plan, publisher, release, counts, tasks };
}
