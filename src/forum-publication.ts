import { releasedTeam } from './forum-team.js';
import { additions } from './forum-additions.js';
import { Routes } from 'discord.js';
import { planMinutes, postedAt } from './forum-deadline.js';
import { sha256Json } from './digest.js';
import { stopRelay } from './forum-delegation.js';
import type { Discussion } from './forum-agent.js';
import type { ForumMessage, Transport } from './forum-api.js';
import { compareIds, discordId, gitCommit, type ForumTask } from './forum-task.js';

type Gate = Discussion & { task: ForumTask };

export const starterLine = (version: string) => '\n-# Starter SHA-256 `' + version + '`';

export function draftBrief(message: ForumMessage) {
  if (!message.author.bot || message.id !== message.channel_id) return undefined;
  return /^-# Task request · [a-f0-9]{24} · [a-f0-9]{64}\n([\s\S]+)$/.exec(message.content)?.[1];
}

export const unavailable = 'Missing or inconsistent plan index. Check the published plan and its task posts.';
const pageSize = 70;
const heading = (receipt: string) => '-# Plan index · ' + receipt + ' · ';

export function publication(digest: string, tasks: Array<{ key?: string; id: string }>) {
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

function indexMessages({ messages, thread, task }: Gate) {
  return new Set(messages.filter(m => m.author.id === thread.owner_id && m.author.bot && !m.webhook_id &&
    !m.edited_timestamp && (task.state !== 'done' || compareIds(m.id, task.revision) < 0)).map(m => m.content));
}

export function checkPages(view: Gate, pages: string[]) {
  const present = indexMessages(view);
  if (pages.some(page => !present.has(page))) throw new Error(unavailable);
}

// Longer releases used to retain only the digest. Keeping the result unchanged lets older publishers replay it.
export async function stagePages(rest: Transport, view: Gate, pages: string[]) {
  const present = indexMessages(view);
  for (const content of pages) {
    if (present.has(content)) continue;
    const nonce = sha256Json([view.thread.id, content]).slice(0, 24);
    await rest.post(Routes.channelMessages(view.thread.id), { body: {
      content, allowed_mentions: { parse: [], replied_user: false }, nonce, enforce_nonce: true
    } });
  }
}

function pageLinks(view: Gate, receipt: string) {
  const prefix = heading(receipt);
  const pages = new Map<number, string[]>();
  for (const text of indexMessages(view)) {
    if (!text.startsWith(prefix)) continue;
    const [number, links] = text.slice(prefix.length).split('\n');
    if (!links || !number || pages.has(Number(number))) throw new Error(unavailable);
    pages.set(Number(number), links.split(' '));
  }
  return Array.from({ length: pages.size }, (_, i) => pages.get(i + 1) ?? []).flat();
}

export function taskKind(task: Pick<ForumTask, 'project' | 'commit'>) {
  return task.project || task.commit ? 'code' : 'text';
}

export function mixedDigest(kinds: Array<'code' | 'text'>) {
  return kinds.includes('text') && kinds.includes('code') ? sha256Json(kinds) : undefined;
}

export type Management = boolean | 'reviewers';

export function controlLine(manage?:Management) {
  if (!manage) return '';
  return '\n-# Task controls · operator' + (manage==='reviewers' ? ' can change reviewers' : '');
}

export function projectBaseLine(base?:string) {
  if (base===undefined) return '';
  if (!gitCommit.test(base)) throw new Error(unavailable);
  return '\n-# Project base · `'+base+'`';
}

function planOpening(view: Gate) {
  const { task, thread, messages } = view;
  const [root] = messages;
  const brief = root && draftBrief(root);
  const start = brief && /^Preparing ([1-9]\d*) tasks\. Publication releases them together\.\n-# Plan SHA-256 ([a-f0-9]{64})(?:\n-# Stop access · <@([1-9]\d{16,19})>)?(?:\n-# Task kinds SHA-256 ([a-f0-9]{64}))?(?:\n-# Stop via <@([1-9]\d{16,19})>(\n-# Guidance · next pickup)?(?:\n-# Time limit · ([1-9]\d{0,2}) minutes from release)?(\n-# Usage · public worker tokens)?(\n-# Follow-ups · operator)?(\n-# Task controls · operator(?: can change reviewers)?)?(\n-# Operator can pause new claims)?(\n-# Worker bots · .+(?:\n-# Reviewer bots · .+)?)?(?:\n-# Project base · `([a-f0-9]{40}|[a-f0-9]{64})`)?)?$/.exec(brief);
  const adoption = task.adoption;
  const opened = messages.find(m => m.id === adoption?.message);
  if (!start || !adoption || task.state !== 'done' || task.holder !== thread.owner_id ||
      opened?.content !== '!task <@' + thread.owner_id + '>' + starterLine(adoption.version))
    {throw new Error('Choose a released plan post.');}
  const operator = start[3]; const stopVia = start[5];
  stopRelay(thread.owner_id, operator, stopVia);
  const team = releasedTeam(start[12],[thread.owner_id,operator,stopVia]);
  const minutes = planMinutes(start[7]);
  const deadline = minutes && postedAt(task.revision) + minutes * 60000;
  return { projectBase:start[13], count:start[1], digest:start[2], operator, kinds:start[4], stopVia, guidance:!!start[6], usage:!!start[8], expandable:!!start[9], manage:!!start[10], pausable:!!start[11], reviewChanges:start[10]===controlLine('reviewers'), team, deadline };
}

export function checkKinds(gate: Gate, members: Array<{ task:ForumTask }>) {
  const digest = mixedDigest(members.map(view => taskKind(view.task)));
  if (planOpening(gate).kinds !== digest) throw new Error(unavailable);
  return !!digest;
}

export function releasedIds(view: Gate) {
  const { count, digest } = planOpening(view);
  const [description, proof, ...lines] = (view.task.result ?? '').split('\n');
  const receipt = proof?.match(/^-# Plan receipt ([a-f0-9]{64})$/)?.[1];
  if (!receipt || description !== 'Published ' + count + ' tasks.') throw new Error(unavailable);
  const links = lines.length ? lines : pageLinks(view, receipt);
  const ids = links.map(line => discordId(line.match(/^(?:[\w.-]+ · )?<#(\d+)>$/)?.[1]));
  if (ids.length !== Number(count) || new Set(ids).size !== ids.length || sha256Json([digest, ids]) !== receipt)
    {throw new Error(unavailable);}
  return ids;
}

export function governedRelease(log: Discussion, task: ForumTask) {
  if (!task.adoption || !log.messages[0]?.content.includes('-# Stop access · ')) return undefined;
  const view = { ...log, task };
  try {
    const { operator, stopVia, guidance, usage, deadline, expandable, manage, reviewChanges, pausable, team, projectBase } = planOpening(view);
    if (!operator) return undefined;
    const ids = releasedIds(view);
    const extra = expandable && additions({ ...view,task:{ ...task,operator,stopVia,deadline,team } },ids);
    return { operator, stopVia, guidance, usage, deadline, expandable, manage, reviewChanges, pausable, team, projectBase, members:new Set(ids), extra:extra || undefined };
  } catch {
    // Discord can briefly return a partial history during publication.
  }
  return undefined;
}
