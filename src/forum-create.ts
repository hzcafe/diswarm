import { MessageFlags, Routes } from 'discord.js';
import { sha256Json } from './digest.js';
import type { ForumAgent, RecordView } from './forum-agent.js';
import { limitText, type TaskLimits } from './forum-deadline.js';
import { attachmentVersion, getMessage, postReceipt, scanConcurrency, type ForumMessage, type ForumThread, type Transport } from './forum-api.js';
import { draftBrief, starterLine } from './forum-publication.js';
export { draftBrief } from './forum-publication.js';
import { compareIds, discordId, gitCommit, projectName } from './forum-task.js';

function origin(commit?: string, project?: string) {
  if (project !== undefined) {
    if (commit !== undefined || !projectName.test(project)) throw new Error('Use a project name or a full commit.');
    return ' in ' + project;
  }
  if (commit !== undefined && !gitCommit.test(commit)) throw new Error('Supply a full Git commit ID.');
  return commit ? ' at ' + commit : '';
}

export type Opening = TaskLimits & { governed?: boolean; operator?:string; inbox?: string; via?: string; for?: string; needs?: string[]; base?: string; project?: string };

function delegate({ inbox, via }: Opening, publisher: string) {
  if (inbox === undefined && via === undefined) return '';
  if (!inbox || !via || new Set([publisher, inbox, via]).size !== 3)
    {throw new Error('Use --inbox MEMBER and --via BOT with three distinct IDs including the publisher.');}
  return ' via <@' + discordId(via) + '> ask <@' + discordId(inbox) + '>';
}

function controls(options:Opening,publisher:string) {
  const {operator,inbox,via} = options;
  if (operator===undefined) return '';
  if (!via || operator!==inbox || options.governed || [operator,via,publisher].includes(options.for ?? ''))
    {throw new Error('Choose the Inbox member as operator and a separate worker.');}
  return ' with controls';
}

export function taskHeader(options: Opening, publisher: string) {
  const { for: assignee, needs = [], base, project } = options;
  const target = assignee === undefined ? '' : ' <@' + discordId(assignee) + '>';
  const relation = options.governed ? ' under ' : ' after ';
  const prerequisites = needs.length ? relation + needs.map(id => '<#' + id + '>').join(' ') : '';
  const limits = limitText(options);
  if (limits && options.governed) throw new Error('Set time and usage on the plan.');
  return '!task' + target + origin(base, project) + delegate(options, publisher) + controls(options,publisher) + limits + prerequisites;
}

export type CreateOptions = Opening & { tag?: string[]; request?: string };
type Creation = { title: string; brief: string; draftAfter?:string; options: CreateOptions };

const conflict = 'Conflicting task request. Check the original post before creating work.';
const prefix = '-# Task request · ';
export function ordinaryStarter(view: RecordView) {
  if (view.messages[0] && draftBrief(view.messages[0]) !== undefined) throw new Error('Retry create with the original request key.');
}

export function requestKey(key: string) {
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(key)) throw new Error('Use a request key of 1–128 letters, digits, dots, underscores or hyphens.');
  return key;
}

function markerFor(agent: Pick<ForumAgent, 'me' | 'forum'>, key: string) {
  return prefix + sha256Json(['create', agent.forum, agent.me, key]).slice(0, 24);
}

export function requestDigest(title:string, brief:string, header:string, tags:string[]) {
  return sha256Json([title,brief,header,tags]);
}

export function requestFor(agent: Pick<ForumAgent, 'me' | 'forum'>, creation: Creation, tags: string[], key: string) {
  const { title, brief } = creation;
  const header = taskHeader(creation.options, agent.me);
  const marker = markerFor(agent, key);
  const digest = requestDigest(title,brief,header,tags);
  const content = marker + ' · ' + digest + '\n' + brief;
  if (content.length > 2000 || (header + starterLine(digest)).length > 2000) throw new Error('Shorten the brief or prerequisite list for a task receipt.');
  return { title, tags, content, marker, header, options: creation.options, actor: agent.me, flags: MessageFlags.SuppressEmbeds };
}

type Request = ReturnType<typeof requestFor>;

function verifyThread(request: Request, thread: ForumThread) {
  if (thread.owner_id !== request.actor || thread.name !== request.title ||
      (thread.applied_tags ?? []).toSorted().join() !== request.tags.join()) throw new Error(conflict);
}

function verify(request: Request, thread: ForumThread, root: ForumMessage) {
  verifyThread(request, thread);
  if (root.author.id !== request.actor || !root.author.bot || root.webhook_id || root.edited_timestamp ||
      root.content !== request.content || root.attachments.length || root.components.length) throw new Error(conflict);
  return { post: thread.id, version: attachmentVersion(root) };
}

type Draft = { thread: ForumThread; root: ForumMessage };

export async function drafts(agent: ForumAgent, rest: Transport, markers: Map<string, string>, after?:string) {
  const titles = new Set(markers.values());
  const receipts = new Map<string, Draft>();
  const owned = (await agent.threads(true)).filter(t => t.owner_id === agent.me && (!after || compareIds(t.id,after)>0));
  const inspect = async (thread: ForumThread) => {
    const root = await getMessage(rest, thread.id, thread.id);
    if (root.edited_timestamp && titles.has(thread.name)) throw new Error(conflict);
    const marker = root.content.slice(0, prefix.length + 24);
    if (!markers.has(marker)) return;
    if (receipts.has(marker)) throw new Error(conflict);
    receipts.set(marker, { thread, root });
  };
  for (let i = 0; i < owned.length; i += scanConcurrency)
    {await Promise.all(owned.slice(i, i + scanConcurrency).map(inspect));}
  return receipts;
}

async function find(agent: ForumAgent, rest: Transport, request: Request, after?:string) {
  const entries = await drafts(agent, rest, new Map([[request.marker, request.title]]),after);
  const entry = entries.get(request.marker);
  return entry && verify(request, entry.thread, entry.root);
}

async function parents(agent: ForumAgent, creation: Creation) {
  const read = agent.snapshot();
  const views = await Promise.all((creation.options.needs ?? []).map(id => read(discordId(id))));
  if (views.some(v => v.task.state === 'discussion')) throw new Error('Choose a task as a prerequisite.');
  if (creation.options.request && views.some(v => v.task.state === 'cancelled')) throw new Error('Cancelled prerequisite.');
}

export function publishDraft(agent: ForumAgent, rest: Transport, body: { title: string; tags: string[]; content: string; flags?: number }) {
  if (body.content.length > 2000) throw new Error('Use 1–2000 characters per Discord message.');
  const message = { content: body.content, flags: body.flags, allowed_mentions: { parse: [], replied_user: false } };
  return rest.post(Routes.threads(agent.forum), { body: { name: body.title, applied_tags: body.tags, message } }).then(result => discordId(postReceipt.parse(result).id));
}

// Forum creation lacks message nonce enforcement. Publish an inert starter before the reply that admits work.
async function stage(agent: ForumAgent, rest: Transport, request: Request, creation: Creation) {
  const existing = await find(agent, rest, request, creation.draftAfter);
  if (existing) return existing;
  await parents(agent, creation);
  const sent = await publishDraft(agent, rest, request).then(id => ({ id }), (error: unknown) => ({ error }));
  const receipt = await find(agent, rest, request, creation.draftAfter);
  if (!receipt && 'error' in sent) throw sent.error;
  if (!receipt || ('id' in sent && receipt.post !== sent.id)) throw new Error('Unconfirmed task draft. Retry with the same request key.');
  return receipt;
}

export async function createTask(agent: ForumAgent, rest: Transport, creation: Creation) {
  const { title, brief, options } = creation;
  if (!title.trim() || title.length > 100 || !brief.trim()) throw new Error('Supply a title and a brief.');
  const tags = (options.tag ?? []).map(discordId);
  if (options.request === undefined) {
    const header = taskHeader(options, agent.me);
    await parents(agent, creation);
    return agent.inspect(await publishDraft(agent, rest, { title, tags, content: header + '\n' + brief }));
  }
  const request = requestFor(agent, creation, [...new Set(tags)].toSorted(), requestKey(options.request));
  return activate(agent, request, await stage(agent, rest, request, creation));
}

export function checkDraft(request: Request, entry: Draft) {
  return verify(request, entry.thread, entry.root);
}

export async function planEntry(agent: ForumAgent, rest: Transport, request: Request, existing?: Draft) {
  if (existing) return activate(agent, request, checkDraft(request, existing));
  const id = await publishDraft(agent, rest, request);
  const root = await getMessage(rest, id, id);
  return activate(agent, request, { post: id, version: attachmentVersion(root) });
}

async function activate(agent: ForumAgent, request: Request, { post, version }: ReturnType<typeof verify>) {
  const check = (view: RecordView) => {
    const starter = view.messages[0];
    if (!starter || verify(request, view.thread, starter).version !== version) throw new Error(conflict);
    if (!view.task.adoption && view.messages.length !== 1) throw new Error(conflict);
  };
  await agent.adopt(post, { ...request.options, version }, check);
  const result = await agent.inspect(post);
  if (result.owner !== agent.me || result.adoption?.version !== version ||
      !result.messages.some(m => m.id === result.adoption?.message && m.text === request.header + starterLine(version))) throw new Error(conflict);
  return result;
}
