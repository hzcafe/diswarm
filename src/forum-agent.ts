import { limitConcurrency } from './keyed-queue.js';
import { ChannelType, Routes } from 'discord.js';
import { connectForum, observedTransport, forumThreads, scanConcurrency, getMessage, getPost, messageBody, messageSchema, postReceipt,
  type ForumMessage, type ForumThread, type Transport } from './forum-api.js';
import { addressedStarter, taskCandidate, missing, MissingPost, readDiscussion, SessionPost } from './forum-discussion.js';
import { compareIds, control, controlText, directReason, discordId, replyTo, type ForumTask } from './forum-task.js';
import { changePayload, checkChange, confirmChange, matchesAdoption, matchesEdit, needsAttention, type ChangeProof } from './forum-claims.js';
import { taskUsage } from './forum-workers.js';
import { leadCandidate, type Lead } from './forum-lead.js';
import { createTask, ordinaryStarter, taskHeader, type CreateOptions, type Opening } from './forum-create.js';
import { notesVersion, isNote } from './forum-note-log.js';
import { answer } from './forum-answer.js';
import { prepareReply } from './forum-reply.js';
import { decisions } from './forum-question.js';
import { readUpload, uploadFile } from './forum-upload.js';
import { starterLine } from './forum-publication.js';
import { graph, starterVersion, validNeeds } from './forum-graph.js';
import { saveAttachment, verifyDelivery, type EvidenceIssue, type FileTarget, type PrerequisiteResult, type PrerequisiteDecisions } from './forum-evidence.js';


export type RecordView = {
  reviewSince?: string;
  thread: ForumThread;
  messages: ForumMessage[];
  task: ForumTask;
  accepted: Set<string>;
  waitingFor: string[];
  readyAfter: string | null;
  evidenceIssue?: EvidenceIssue;
  prerequisiteVersion?: string;
  prerequisiteResults?: PrerequisiteResult[];
  prerequisiteDecisions?: PrerequisiteDecisions;
  prerequisiteFiles?: ForumMessage[];
  prerequisiteBase?: string | null;
  guidance?: Array<import('./forum-guidance.js').Guidance>;
};
export { missing, scanConcurrency };

// A post releases its slot before waiting on its parents. A full batch of children could otherwise deadlock.
function boundedReader(load: ForumAgent['discussion']) {
  const run = limitConcurrency(() => scanConcurrency);
  let failure: { error: unknown } | undefined;
  return (id: string, known?: ForumThread) => run(async () => {
    if (failure) throw failure.error;
    try { return await load(id, known); }
    catch (error) {
      if (!missing(error)) failure ??= { error };
      throw error;
    }
  });
}

const numeric = (value?: string) => value === '0' ? value : discordId(value);
const newest = (left: string, right: string) => compareIds(left, right) < 0 ? right : left;

export function entry(m: ForumMessage, thread: Pick<ForumThread, 'id' | 'guild_id'>, accepted?: Set<string>) {
  return {
    id: m.id, author: m.author.id, name: m.author.username, bot: !!m.author.bot,
    text: m.content, replyTo: replyTo(m, thread), timestamp: m.timestamp,
    edited: m.edited_timestamp ?? undefined, applied: controlText(m.content) ? accepted?.has(m.id) : undefined,
    embeds: m.embeds.length ? m.embeds : undefined, components: m.components.length ? m.components : undefined,
    files: m.attachments.map(a => ({ id: a.id, name: a.filename, size: a.size, type: a.content_type }))
  };
}

export function summary(view: RecordView) {
  const { thread, messages, task, waitingFor } = view;
  return {
    id: thread.id, title: thread.name, owner: thread.owner_id, archived: thread.thread_metadata?.archived,
    url: `https://discord.com/channels/${thread.guild_id}/${thread.id}`, tags: thread.applied_tags,
    ...task, ...taskUsage(view), ...notesVersion(view), state: task.state === 'ready' && waitingFor.length ? 'waiting' : task.state,
    waitingFor, ...view.evidenceIssue && {evidenceIssue:view.evidenceIssue}, last: messages.at(-1)?.id ?? thread.id
  };
}

function inboxItem(view: RecordView, me: string) {
  const { messages, accepted } = view;
  const sent = new Set(messages.filter(m => !m.webhook_id && m.author.id === me).map(m => m.id));
  const last = messages.findLastIndex(m => sent.has(m.id));
  const replies = messages.slice(last + 1).filter(m => directReason(m, view.thread, me, sent));
  if (!needsAttention(view, me) && !replies.length) return undefined;
  return { ...summary(view), messages: replies.map(m => entry(m, view.thread, accepted)) };
}

export type Discussion = Pick<RecordView, 'thread' | 'messages'>;
type Check = string | ((view: Discussion) => void | Promise<void>);

type Filter = { archived?: boolean; after?: string; search?: string; inbox?: boolean };

function scanItem(view: RecordView, me: string, filter: Filter, checkpoint: string) {
  if (filter.inbox) return inboxItem(view, me);
  const { after, search } = filter;
  const item = summary(view);
  if (!after && !search) return item;
  const messages = view.messages.filter(m => !after || (compareIds(m.id, after) > 0 && compareIds(m.id, checkpoint) <= 0))
    .map(m => entry(m, view.thread, view.accepted));
  if (after && !messages.length) return undefined;
  if (!search) return { ...item, messages };
  const query = search.toLowerCase();
  const matches = messages.filter(m =>
    [m.text, m.author, m.name, ...m.files.map(f => f.name), JSON.stringify(m.embeds), JSON.stringify(m.components)]
      .some(value => value?.toLowerCase().includes(query)));
  if (!matches.length && !item.title.toLowerCase().includes(query)) return undefined;
  return { ...item, messages: matches };
}

export class ForumAgent {
  readonly guild: string;
  readonly forum: string;
  readonly me: string;
  readonly chatTags: readonly string[];
  private constructor(private readonly rest: Transport, site: Pick<ForumAgent,'guild'|'forum'|'me'|'chatTags'>, readonly now: () => number, private readonly beforeChange?:()=>Promise<void>) {
    this.guild = site.guild;
    this.forum = site.forum;
    this.me = site.me;
    this.chatTags = site.chatTags;
  }

  static async connect(rest: Transport, id: string, now: () => number = Date.now) {
    return new ForumAgent(rest, await connectForum(rest, id), now);
  }

  observeRequests(write: () => void, readFailed: (error: unknown) => never) {
    return new ForumAgent(observedTransport(this.rest,write,readFailed),this,this.now,this.beforeChange);
  }

  withChangeGuard(check:()=>Promise<void>) {
    return new ForumAgent(this.rest,this,this.now,check);
  }

  private inForum(thread: ForumThread) {
    return thread.type === ChannelType.PublicThread && thread.guild_id === this.guild && thread.parent_id === this.forum;
  }

  async threads(archived: boolean, only?: string) {
    if (only) return [await this.scopedThread(only)].filter(t => archived || !t.thread_metadata?.archived);
    const all = new Map<string, ForumThread>();
    for await (const thread of forumThreads(this.rest, this, archived)) {
      if (this.inForum(thread) && !all.has(thread.id)) all.set(thread.id, thread);
    }
    return [...all.values()].toSorted((a, b) => compareIds(a.id, b.id));
  }

  private async scopedThread(id: string, known?: ForumThread) {
    const thread = known ?? await getPost(this.rest, id);
    if (thread?.id !== id || !this.inForum(thread)) throw new MissingPost('Post outside the configured Discord forum.');
    return thread;
  }

  async taskOpening(thread: ForumThread, includeChats = false, lead?:Lead) {
    await this.scopedThread(thread.id,thread);
    const root = await getMessage(this.rest,thread.id,thread.id);
    if (lead) return leadCandidate(thread,root,lead,()=>this.messages(thread));
    return taskCandidate(thread,root,this.chatTags,includeChats);
  }

  private async starter(id: string) {
    const thread = await this.scopedThread(id);
    return addressedStarter({ rest: this.rest, tags: this.chatTags, thread });
  }

  private messages(thread: ForumThread, since?: string) {
    return readDiscussion({ rest: this.rest, tags: this.chatTags, thread }, since);
  }

  async discussion(id: string, known?: ForumThread) {
    const thread = await this.scopedThread(id, known);
    return { thread, messages: await this.messages(thread) };
  }

  // A post and its dependents can be read at the same time. Each scan shares their in-flight history.
  snapshot(exclude?: (id: string) => boolean, beforeRead?: (id: string) => Promise<void>, requireHistory = false) {
    const discussion = boundedReader(async (id, known) => {
      if (beforeRead) await beforeRead(id);
      try { return await this.discussion(id, known); }
      catch (error) {
        if (requireHistory && missing(error)) throw new Error('Plan review history is unavailable.', { cause:error });
        throw error;
      }
    });
    return graph(async (id, known) => {
      if (exclude?.(id)) throw new SessionPost();
      return discussion(id, known);
    }, this.now);
  }

  async inspect(id: string, after = '0') {
    const cursor = numeric(after);
    const view = await this.snapshot()(id);
    const messages = view.messages.filter(m => compareIds(m.id, cursor) > 0).map(m => entry(m, view.thread, view.accepted));
    const prerequisiteResults = cursor === '0' ? view.prerequisiteResults : undefined;
    const preview = cursor === '0' && view.task.state === 'discussion' ? { starterVersion: starterVersion(view) } : {};
    return { ...summary(view), ...preview, ...view.guidance && { operatorGuidance:view.guidance }, ...cursor === '0' ? decisions(view) : {}, prerequisiteResults,
      ...view.prerequisiteDecisions && cursor === '0' && { prerequisiteDecisions:view.prerequisiteDecisions }, messages };
  }

  async collect(threads: ForumThread[], after?: string, exclude?: (id: string) => boolean) {
    const changed = threads.filter(t => !after || !t.last_message_id || compareIds(t.last_message_id, after) > 0);
    const bounds = changed.map(t => t.last_message_id ?? t.id);
    const read = this.snapshot(exclude);
    const views = await Promise.all(changed.map(thread => read(thread.id, thread).catch(error => {
      if (!missing(error)) throw error;
      return error instanceof SessionPost ? null : undefined;
    })));
    return { changed, bounds, views };
  }

  async scan(filter: Filter = {}) {
    const after = filter.after === undefined ? undefined : numeric(filter.after);
    const { changed, bounds, views } = await this.collect(await this.threads(filter.archived ?? false), after);
    const checkpoint = bounds.reduce((high, id, i) => views[i] === null ? high : newest(high, id), after ?? '0');
    const items = [];
    const unavailable = [];
    for (const [index, thread] of changed.entries()) {
      const view = views[index];
      if (view === null) continue;
      if (!view) { unavailable.push(thread.id); continue; }
      const item = scanItem(view, this.me, filter, checkpoint);
      if (item) items.push(item);
    }
    return { me: this.me, checkpoint, items, unavailable };
  }

  async *requests(options: import('./forum-publish.js').Discovery) {
    yield* (await import('./forum-publish.js')).requests(this, this.rest, options);
  }

  async publish(options: import('./forum-publish.js').PublishOptions) {
    const { publishRequest } = await import('./forum-publish.js');
    return publishRequest(this, this.rest, options);
  }

  async plan(file: string, options: import('./forum-plan.js').PlanOptions) {
    const { importPlan } = await import('./forum-plan.js');
    return importPlan(this, this.rest, file, options);
  }

  async create(title: string, brief: string, options: CreateOptions = {}) {
    return createTask(this, this.rest, { title, brief, options });
  }

  async adopt(post: string, options: Opening & { version?: string }, check = ordinaryStarter) {
    const { needs = [], version } = options;
    if (!version) throw new Error('Supply --version with starterVersion from show.');
    const read = this.snapshot();
    const view = await read(post);
    if (view.thread.owner_id !== this.me) throw new Error('Only the creator can adopt a post.');
    check(view);
    const content = taskHeader(options, this.me) + starterLine(version);
    if (matchesAdoption(view, content)) return summary(view);
    if (view.task.state !== 'discussion') throw new Error('This post is already a task.');
    if (needs.some(id => compareIds(id, post) >= 0)) throw new Error('Choose older task posts as prerequisites.');
    if (!await validNeeds(post, needs, id => read(id))) throw new Error('Choose eligible prerequisites without cycles.');
    return this.change(post, content, { expected: post, owner: this.me, check: fresh => {
      check(fresh);
      if (starterVersion(fresh) !== version) throw new Error('The starter changed. Check the post again.');
    } });
  }

  async changeNeeds(post: string, needs: string[], expected?: string) {
    const read = this.snapshot();
    const view = await read(post);
    if (view.thread.owner_id !== this.me) throw new Error('Only the creator can change prerequisites.');
    const content = '!needs ' + (needs.map(id => '<#' + id + '>').join(' ') || 'none');
    if (expected && expected !== view.task.revision) {
      if (!matchesEdit(view, expected, content)) throw new Error('The task changed. Check its current prerequisites.');
      return summary(view);
    }
    if (!control(view.task, view.thread, { actor: this.me, bot: true, content, now:this.now(), ready: true }))
      {throw new Error('Changing prerequisites is unavailable for this task.');}
    if (!await validNeeds(post, needs, id => read(id))) throw new Error('Use tasks that are not cancelled and do not form a cycle.');
    return this.change(post, content, { expected: view.task.revision, owner: this.me });
  }

  async notes(id: string, options: { version?: string; history?: boolean; file?: string }) {
    const { forumNotes } = await import('./forum-notes.js');
    return forumNotes(this, this.rest, id, options);
  }

  async post(id: string, text: string, file?: string, request?: string) {
    if (controlText(text) || isNote(text)) throw new Error('Use a task command for the first line of this reply.');
    if (request !== undefined && (!file || !/^[A-Za-z0-9_.-]{1,128}$/.test(request)))
      {throw new Error('Use --request KEY with --file PATH.');}
    const body = messageBody(text);
    await this.starter(id);
    const upload = file ? await readUpload(file) : undefined;
    if (request && upload) {
      const saved = await uploadFile(this.rest, () => this.discussion(id),
        { me: this.me, post: id, key: request, body, ...upload });
      return { ...entry(saved.message, { id, guild_id: this.guild }), sha256: saved.sha256 };
    }
    const files = upload && [{ name: upload.name, data: upload.bytes }];
    const sent = messageSchema.parse(await this.rest.post(Routes.channelMessages(id), { body, files }));
    return entry(sent, { id, guild_id: this.guild });
  }

  async answer(post: string, input: string, text: string, check?: Check) {
    if (controlText(text) || isNote(text)) throw new Error('Use a task command for the first line of this reply.');
    const target = discordId(input);
    const version = typeof check === 'string' ? check : undefined;
    const read = async () => {
      if (typeof check !== 'function') return this.messages(await this.scopedThread(post), target);
      const view = await this.discussion(post);
      await check(view);
      return view.messages;
    };
    const { content, full } = prepareReply(text);
    const result = await answer(this.rest, read, { post, guild: this.guild, input: target, me: this.me, version, body: messageBody(content), full });
    return { ...entry(result, { id: post, guild_id: this.guild }), ...full && { sha256: full.hash } };
  }

  async download(id: string, message: string, attachment: string, destination: string | FileTarget) {
    const options = typeof destination === 'string' ? { output: destination } : destination;
    return saveAttachment(attachment, options, async () => {
      const starter = await this.starter(id);
      const target = message === id ? starter : await getMessage(this.rest, id, message);
      return { starter, target };
    });
  }

  async change(id: string, command: string | ((view: RecordView) => string), proof: ChangeProof = {}) {
    const view = await this.snapshot(proof.exclude)(id);
    const content = typeof command === 'string' ? command : command(view);
    const check = checkChange(view, this.me, content, proof);
    if (check) await check;
    if (this.beforeChange && content!=='!release') await this.beforeChange();
    const {thread, task, readyAfter} = view;
    if (!control(task, thread, { actor: this.me, bot: true, content, now:this.now(), ready: readyAfter !== null }))
      {throw new Error('Task control unavailable for this agent or task state.');}
    const payload = changePayload(id,task,content,proof);
    const sent = await this.rest.post(Routes.channelMessages(id),payload).then(
      reply => ({ id: postReceipt.parse(reply).id }), (error: unknown) => ({ error }));
    const fresh = await this.snapshot(proof.exclude)(id);
    const confirmation = confirmChange(fresh, this.me, { prior: task, content, proof }, sent);
    if (proof.full) await verifyDelivery(this, fresh, proof.full.hash);
    return { ...summary(fresh), ...confirmation };
  }
}
