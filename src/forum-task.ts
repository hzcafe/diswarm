import { references } from './forum-reference.js';
export { addressed, directReason, references, replyTo } from './forum-reference.js';
import { inboxTarget, mention } from './forum-delegation.js';
import type { ForumMessage, ForumThread } from './forum-api.js';

export function discordId(value: string | undefined) {
  if (!value || !/^[1-9]\d{16,19}$/.test(value)) throw Error('Supply a Discord ID.');
  return value;
}

export const compareIds = (a: string, b: string) => a.length - b.length || a.localeCompare(b);
const postedAt = (id: string) => 1420070400000 + Number(BigInt(id) >> 22n);
const channel = /^<#([1-9]\d{16,19})>$/;
const firstLine = (text: string) => (text.split('\n', 1)[0] ?? '').trim();
export function controlText(text: string) {
  const [word = ''] = firstLine(text).split(/\s+/);
  return word === '!task' || word === '!plan' || word === '!stop-plan' || controls.has(word);
}

export const projectName = /^[a-z][a-z0-9_-]{0,47}$/;
export const gitCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export const patchName = 'candidate.patch';
export const textLimit = 65536;
export const fileLimit = 10 * 1024 * 1024;
type Candidate = { reviewer: string; base: string; hash: string; message: string };
type Review = Candidate & { requeue?: true };
type Lease = { id: string; seconds: number; expiresAt: number };
type Status = 'discussion' | 'ready' | 'claimed' | 'blocked' | 'review' | 'done' | 'cancelled' | 'failed';
export type ForumTask = {
  state: Status;
  plan?: string;
  operator?: string;
  stopped?: { id: string; by: string };
  assignee?: string;
  inboxBot?: string;
  inboxFor?: string;
  adoption?: { message: string; version: string };
  holder?: string;
  lease?: Lease;
  expired?: { id: string; holder: string; at: number };
  needs: string[];
  revision: string;
  commit?: string;
  project?: string;
  review?: Review;
  approved?: Candidate;
  result?: string;
  question?: string;
  questionId?: string;
  hold?: { id: string; reason: string; viaInbox?: true };
};

function source(args: string[]) {
  const kind = args[0];
  if (kind !== 'at' && kind !== 'in') return {};
  args.shift();
  const value = args.shift();
  if (kind === 'at') return validBase(value) ? { commit: value } : undefined;
  return value && projectName.test(value) ? { project: value } : undefined;
}

function assignment(args: string[], author: Command) {
  const assignee = assigneeId(args);
  if (assignee) args.shift();
  const origin = source(args);
  const inbox = inboxTarget(args, author);
  return origin && inbox && { assignee, ...origin, ...inbox };
}

function opening(args: string[], id: string, author: Command) {
  const target = assignment(args, author);
  if (!target) return undefined;
  const relation = args.shift();
  const governed = relation === 'under' && author.bot;
  if (relation && ((!governed && relation !== 'after') || !args.length)) return undefined;
  const needs = referencesBefore(args, id);
  return needs && { ...target, needs, ...governed && { plan:needs[0] } };
}

function referencesBefore(args: string[], before?: string) {
  const needs = args.map(value => value.match(channel)?.[1]);
  if (!needs.every((need): need is string => !!need && (!before || compareIds(need, before) < 0))) return undefined;
  return [...new Set(needs)];
}

export function commandTarget(task: ForumTask, content: string) {
  if (firstLine(content) === '!resume' && task.hold) return task.hold.id;
  if (/^!clarify(?:\s|$)/.test(content.trimStart()) && task.questionId) return task.questionId;
  return task.revision;
}

function resumeReply(task: ForumTask, thread: ForumThread, message: ForumMessage) {
  if (task.hold) return references(message, thread, task.hold.id);
  if (!message.message_reference) return !message.author.bot;
  return references(message, thread, task.revision) || (!!task.questionId && references(message, thread, task.questionId));
}

// Bot commands reply to the transition they observed. Two competing claims can share a parent.
function current(task: ForumTask, thread: ForumThread, message: ForumMessage) {
  if (firstLine(message.content) === '!resume') return resumeReply(task, thread, message);
  const directed = /^!(ask|clarify|stop-plan)(?:\s|$)/.test(message.content.trimStart());
  if (message.id === thread.id || (!directed && !message.author.bot && (!task.lease || task.holder !== message.author.id))) return true;
  return references(message, thread, commandTarget(task, message.content));
}

function invalidSubmission(m: ForumMessage) {
  if (!/^!submit(?:\s|$)/.test(m.content.trimStart())) return false;
  const [file] = m.attachments;
  return m.attachments.length !== 1 || file?.filename !== patchName || file.size < 1 || file.size > fileLimit;
}

export function transition(task: ForumTask, thread: ForumThread, message: ForumMessage, readyAfter: string | null) {
  if (message.webhook_id || message.edited_timestamp || !controlText(message.content)) return undefined;
  const active = task.lease ? taskAt(task, postedAt(message.id)) : task;
  if (!current(active, thread, message)) return undefined;
  if (invalidSubmission(message)) return undefined;
  const ready = readyAfter !== null && compareIds(message.id, readyAfter) > 0;
  const next = control(active, thread, { actor: message.author.id, bot: message.author.bot, content: message.content, ready, receipt: message.id });
  return next && { ...next, revision: next.stopped ? task.revision : message.id };
}

type Command = { actor: string; bot?: boolean; content: string; ready: boolean; receipt?: string };
type Context = Command & {
  task: ForumTask; creator: string; owner: boolean; holder: boolean; args: string[]; target?: string;
};

export const inboxReply = (owner: string, text: string) => '!clarify <@' + owner + '> via Inbox\n' + text;

export const inboxResume = (owner: string, revision: string) => '!resume\n-# Resumed by <@' + owner + '> via Inbox · ' + revision;

function canResume({ task, owner, holder, creator, actor, bot, content }: Context) {
  if (owner || holder) return true;
  return bot && task.hold?.viaInbox && actor === task.inboxBot && content === inboxResume(creator, task.revision);
}

function canClarify({ task, owner, creator, actor, bot, content }: Context) {
  if (owner) return !task.inboxFor && !!content.slice(8).trim();
  const prefix = inboxReply(task.inboxFor ?? creator, '');
  return bot && actor === task.inboxBot && content.startsWith(prefix) && !!content.slice(prefix.length).trim();
}
const validBase = (value?: string): value is string => !!value && gitCommit.test(value);
const validDigest = (value?: string): value is string => !!value && /^[a-f0-9]{64}$/.test(value);
const free = (task: ForumTask) => ({
  ...task, holder: undefined, lease: undefined, expired: undefined, hold: undefined, question: undefined, questionId: undefined, review: undefined
});

export function taskAt(task: ForumTask, now: number): ForumTask {
  const { lease, holder } = task;
  if (!lease || !holder || now < lease.expiresAt) return task;
  return { ...free(task), state: 'ready', expired: { id: lease.id, holder, at: lease.expiresAt } };
}

export function leaseLength(value?: string) {
  if (!value || !/^[1-9]\d{1,3}$/.test(value)) return undefined;
  const seconds = Number(value);
  return seconds >= 30 && seconds <= 3600 ? seconds : undefined;
}

function leased(task: ForumTask, seconds: number, receipt?: string): ForumTask {
  if (!receipt) return task;
  const id = task.lease?.id ?? receipt;
  const expiresAt = postedAt(receipt) + seconds * 1000;
  return { ...task, lease: { id, seconds, expiresAt } };
}

function projectClaim(held: ForumTask, { args, receipt }: Context) {
  const [length, where, project, at, commit, key] = args;
  const seconds = leaseLength(length);
  if (!seconds || args.length !== 6 || where !== 'in' || project !== held.project || at !== 'at') return undefined;
  if (!validBase(commit) || !validDigest(key) || (held.commit && held.commit !== commit)) return undefined;
  return leased({ ...held, commit }, seconds, receipt);
}

function claim(input: Context): ForumTask | undefined {
  const { task, actor, ready } = input;
  if (!ready || task.state !== 'ready' || (task.assignee && task.assignee !== actor)) return undefined;
  const held: ForumTask = { ...free(task), state: 'claimed', holder: actor };
  if (task.project) return input.bot ? projectClaim(held, input) : undefined;
  return ordinaryClaim(held, input);
}

function ordinaryClaim(held: ForumTask, { args, receipt }: Context) {
  if (!args.length) return held;
  const seconds = leaseLength(args[0]);
  if (!seconds || args.length > 2 || (args[1] && !validDigest(args[1]))) return undefined;
  return leased(held, seconds, receipt);
}

function submit(task: ForumTask, review: Review): ForumTask {
  if (task.lease) review.requeue = true;
  return { ...task, lease: undefined, state: 'review', review };
}

function relinquish(task: ForumTask): ForumTask {
  if (task.state === 'blocked' && !task.review)
    return { ...task, holder: undefined, lease: undefined, expired: undefined };
  return { ...free(task), state: 'ready' };
}

function resume(task: ForumTask): ForumTask {
  return { ...task, state: task.holder ? 'claimed' : 'ready', hold: undefined, question: undefined, questionId: undefined };
}

const controls = new Map<string, (input: Context) => ForumTask | undefined>([
  ['!claim', claim],
  ['!needs', ({ task, owner, args, content, receipt }) => {
    if (!owner || task.holder || !args.length || content.trim().includes('\n')) return undefined;
    const needs = args.length === 1 && args[0] === 'none' ? [] : referencesBefore(args, receipt);
    return needs && { ...task, needs: task.plan ? [...new Set([task.plan, ...needs])] : needs, expired: undefined };
  }],
  ['!renew', ({ task, holder, args, receipt }) => {
    if (!holder || !task.lease || args.length > 1) return undefined;
    const seconds = args.length ? leaseLength(args[0]) : task.lease.seconds;
    return seconds ? leased(task, seconds, receipt) : undefined;
  }],
  ['!fail', ({ task, holder, content }) => {
    const result = content.slice(5).trim();
    if (!holder || task.state !== 'claimed' || !result) return undefined;
    return { ...free(task), state: 'failed', result };
  }],
  ['!reopen', ({ task, owner, args }) => {
    if (!owner || task.state !== 'failed' || args.length) return undefined;
    return { ...task, state: 'ready', result: undefined };
  }],
  ['!handoff', ({ task, holder, args, target }) => {
    if (task.review || !holder || !target || args.length !== 1) return undefined;
    return { ...relinquish(task), assignee: target };
  }],
  ['!assign', ({ task, owner, args, target }) => {
    if (!owner || args.length > 1 || (args.length && !target)) return undefined;
    if (task.review) return { ...task, assignee: target, review: { ...task.review, requeue: true } };
    return { ...relinquish(task), assignee: target };
  }],
  ['!release', ({ task, args, holder, owner }) => {
    if (args.length || !(holder || owner) || !task.holder) return undefined;
    return relinquish(task);
  }],
  ['!hold', ({ task, owner, content, receipt }) => {
    const reason = content.slice(5).trim();
    if (!owner || task.state !== 'ready' || !reason) return undefined;
    const id = receipt ?? task.revision;
    const via = /^!hold via <@!?([1-9]\d{16,19})>\r?\n([\s\S]+)$/.exec(content.trimEnd());
    if (via?.[2] && via[1] === task.inboxBot)
      return { ...free(task), state: 'blocked', hold: { id, reason: via[2].trim(), viaInbox: true } };
    return { ...free(task), state: 'blocked', hold: { id, reason } };
  }],
  ['!block', ({ task, holder, content, receipt }) => {
    const question = content.slice(6).trim();
    if (!holder || task.state !== 'claimed' || !question) return undefined;
    return { ...(task.lease ? free(task) : task), state: 'blocked', question, questionId: receipt };
  }],
  ['!resume', context => {
    const { task, args } = context;
    if (args.length || task.review || task.state !== 'blocked' || !canResume(context)) return undefined;
    return resume(task);
  }],
  ['!submit', ({ task, holder, actor, target, args, receipt }) => {
    const [, base, hash] = args;
    if (!task.commit || !holder || task.state !== 'claimed') return undefined;
    if (!target || target === actor) return undefined;
    if (args.length !== 3 || !validBase(base) || !validDigest(hash)) return undefined;
    return receipt ? submit(task, { reviewer: target, base, hash, message: receipt }) : task;
  }],
  ['!ask', ({ task, actor, content, receipt }) => {
    const question = content.slice(4).trim();
    if (!question || task.state !== 'review' || task.review?.reviewer !== actor) return undefined;
    return { ...task, state: 'blocked', question, questionId: receipt };
  }],
  ['!clarify', context => {
    const { task } = context;
    if (!task.question || task.state !== 'blocked' || !canClarify(context)) return undefined;
    return task.review ? { ...task, state: 'review', question: undefined, questionId: undefined } : resume(task);
  }],
  ['!accept', ({ task, actor, args, content }) => {
    if (task.state !== 'review' || task.review?.reviewer !== actor) return undefined;
    if (args.length !== 2 || args[0] !== task.revision || args[1] !== task.review.hash) return undefined;
    const { reviewer, base, hash, message } = task.review;
    const approved = { reviewer, base, hash, message };
    return { ...task, state: 'done', review: undefined, approved, result: content.split('\n').slice(1).join('\n').trim() };
  }],
  ['!reject', ({ task, actor, args }) => {
    if (task.state !== 'review' || task.review?.reviewer !== actor || args[0] !== task.revision || args.length < 2) return undefined;
    if (task.review.requeue) return { ...free(task), state: 'ready' };
    return { ...task, state: 'claimed', review: undefined };
  }],
  ['!done', ({ task, holder, content }) => {
    if (task.commit || !holder || task.state !== 'claimed') return undefined;
    return { ...task, lease: undefined, state: 'done', result: content.slice(5).trim() };
  }],
  ['!cancel', ({ task, owner, content }) => {
    if (!owner) return undefined;
    return { ...free(task), state: 'cancelled', result: content.slice(7).trim() };
  }]
]);

function assigneeId(args: string[]) {
  return args[0]?.match(mention)?.[1];
}

function allowed(state: Status, command: string) {
  return state !== 'failed' || command === '!reopen' || command === '!cancel';
}

function stopPlan(task: ForumTask, publisher: string, input: Command) {
  if (!task.operator || task.stopped || input.content.trim() !== '!stop-plan') return undefined;
  if (input.bot ? input.actor !== publisher : input.actor !== task.operator) return undefined;
  return input.receipt ? { ...task, stopped: { id:input.receipt, by:input.actor } } : task;
}

export function stoppedTask(task: ForumTask, stopped: ForumTask['stopped']): ForumTask {
  if (!stopped || task.state === 'done' || task.state === 'cancelled') return task;
  return { ...free(task), state:'cancelled', stopped, result:'Plan stopped.' };
}

export function control(task: ForumTask, thread: ForumThread, input: Command): ForumTask | undefined {
  if (task.state === 'done') return stopPlan(task, thread.owner_id, input);
  if (task.state === 'cancelled') return undefined;
  const owner = input.actor === thread.owner_id;
  const content = input.content.trimStart();
  const [command = '', ...args] = firstLine(content).split(/\s+/);
  if (!allowed(task.state, command)) return undefined;
  if (task.state === 'discussion') {
    if (!owner || command !== '!task') return undefined;
    const start = opening(args, thread.id, input);
    return start && { ...task, ...start, state: 'ready' };
  }
  return controls.get(command)?.({ ...input, task, content, creator: thread.owner_id, owner, args,
    holder: task.holder === input.actor, target: assigneeId(args) });
}

export function initialTask(thread: ForumThread): ForumTask {
  return { state: 'discussion', revision: thread.id, needs: [] };
}
