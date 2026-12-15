import { MessageFlags, Routes } from 'discord.js';
import { sha256Json } from './digest.js';
import type { ForumAgent, RecordView } from './forum-agent.js';
import { attachmentVersion, getMessage, postReceipt, scanConcurrency, type ForumMessage, type ForumThread, type Transport } from './forum-api.js';
import { starterLine } from './forum-graph.js';
import { discordId, gitCommit, projectName } from './forum-task.js';

function origin(commit?: string, project?: string) {
  if (project !== undefined) {
    if (commit !== undefined || !projectName.test(project)) throw Error('Use a project name or a full commit.');
    return ' in ' + project;
  }
  if (commit !== undefined && !gitCommit.test(commit)) throw Error('Supply a full Git commit ID.');
  return commit ? ' at ' + commit : '';
}

export type Opening = { for?: string; needs?: string[]; base?: string; project?: string };

export function taskHeader({ for: assignee, needs = [], base, project }: Opening) {
  const target = assignee === undefined ? '' : ' <@' + discordId(assignee) + '>';
  const prerequisites = needs.length ? ' after ' + needs.map(id => '<#' + id + '>').join(' ') : '';
  return '!task' + target + origin(base, project) + prerequisites;
}

export type CreateOptions = Opening & { tag?: string[]; request?: string };
type Creation = { title: string; brief: string; options: CreateOptions };

const conflict = 'Conflicting task request. Check the original post before creating work.';
const prefix = '-# Task request · ';
export function draftBrief(message: ForumMessage) {
  if (!message.author.bot || message.id !== message.channel_id) return undefined;
  return /^-# Task request · [a-f0-9]{24} · [a-f0-9]{64}\n([\s\S]+)$/.exec(message.content)?.[1];
}

export function ordinaryStarter(view: RecordView) {
  if (view.messages[0] && draftBrief(view.messages[0]) !== undefined) throw Error('Retry create with the original request key.');
}

function requestFor(agent: ForumAgent, creation: Creation, tags: string[], key: string) {
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(key)) throw Error('Use a request key of 1–128 letters, digits, dots, underscores or hyphens.');
  const { title, brief } = creation;
  const header = taskHeader(creation.options);
  const marker = prefix + sha256Json(['create', agent.forum, agent.me, key]).slice(0, 24);
  const digest = sha256Json([title, brief, header, tags]);
  const content = marker + ' · ' + digest + '\n' + brief;
  if (content.length > 2000 || (header + starterLine(digest)).length > 2000) throw Error('Shorten the brief or prerequisite list for a task receipt.');
  return { title, tags, content, marker, header, actor: agent.me, flags: MessageFlags.SuppressEmbeds };
}

type Request = ReturnType<typeof requestFor>;

function verifyThread(request: Request, thread: ForumThread) {
  if (thread.owner_id !== request.actor || thread.name !== request.title ||
      (thread.applied_tags ?? []).toSorted().join() !== request.tags.join()) throw Error(conflict);
}

function verify(request: Request, thread: ForumThread, root: ForumMessage) {
  verifyThread(request, thread);
  if (root.author.id !== request.actor || !root.author.bot || root.webhook_id || root.edited_timestamp ||
      root.content !== request.content || root.attachments.length || root.components.length) throw Error(conflict);
  return { post: thread.id, version: attachmentVersion(root) };
}

async function find(agent: ForumAgent, rest: Transport, request: Request) {
  const owned = (await agent.threads(true)).filter(t => t.owner_id === agent.me);
  const receipts = [];
  const inspect = async (thread: ForumThread) => {
    const root = await getMessage(rest, thread.id, thread.id);
    if (root.content.startsWith(request.marker)) return verify(request, thread, root);
    if (root.edited_timestamp && thread.name === request.title) throw Error(conflict);
    return undefined;
  };
  for (let i = 0; i < owned.length; i += scanConcurrency) {
    const batch = await Promise.all(owned.slice(i, i + scanConcurrency).map(inspect));
    receipts.push(...batch.filter(m => m !== undefined));
    if (receipts.length > 1) throw Error(conflict);
  }
  return receipts[0];
}

async function parents(agent: ForumAgent, creation: Creation) {
  const read = agent.snapshot();
  const views = await Promise.all((creation.options.needs ?? []).map(id => read(discordId(id))));
  if (views.some(v => v.task.state === 'discussion')) throw Error('Choose a task as a prerequisite.');
  if (creation.options.request && views.some(v => v.task.state === 'cancelled')) throw Error('Cancelled prerequisite.');
}

function publish(agent: ForumAgent, rest: Transport, body: { title: string; tags: string[]; content: string; flags?: number }) {
  if (body.content.length > 2000) throw Error('Use 1–2000 characters per Discord message.');
  const message = { content: body.content, flags: body.flags, allowed_mentions: { parse: [], replied_user: false } };
  return rest.post(Routes.threads(agent.forum), { body: { name: body.title, applied_tags: body.tags, message } }).then(result => discordId(postReceipt.parse(result).id));
}

// Forum creation lacks message nonce enforcement. Publish an inert starter before the reply that admits work.
async function stage(agent: ForumAgent, rest: Transport, request: Request, creation: Creation) {
  const existing = await find(agent, rest, request);
  if (existing) return existing;
  await parents(agent, creation);
  const sent = await publish(agent, rest, request).then(id => ({ id }), (error: unknown) => ({ error }));
  const receipt = await find(agent, rest, request);
  if (!receipt && 'error' in sent) throw sent.error;
  if (!receipt || ('id' in sent && receipt.post !== sent.id)) throw Error('Unconfirmed task draft. Retry with the same request key.');
  return receipt;
}

export async function createTask(agent: ForumAgent, rest: Transport, creation: Creation) {
  const { title, brief, options } = creation;
  if (!title.trim() || title.length > 100 || !brief.trim()) throw Error('Supply a title and a brief.');
  const tags = (options.tag ?? []).map(discordId);
  if (options.request === undefined) {
    const header = taskHeader(options);
    await parents(agent, creation);
    return agent.inspect(await publish(agent, rest, { title, tags, content: header + '\n' + brief }));
  }
  const request = requestFor(agent, creation, [...new Set(tags)].toSorted(), options.request);
  const { post, version } = await stage(agent, rest, request, creation);
  const check = (view: RecordView) => {
    const starter = view.messages[0];
    if (!starter || verify(request, view.thread, starter).version !== version) throw Error(conflict);
    if (!view.task.adoption && view.messages.length !== 1) throw Error(conflict);
  };
  await agent.adopt(post, { ...options, version }, check);
  const result = await agent.inspect(post);
  if (result.owner !== agent.me || result.adoption?.version !== version ||
      !result.messages.some(m => m.id === result.adoption?.message && m.text === request.header + starterLine(version))) throw Error(conflict);
  return result;
}
