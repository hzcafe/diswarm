import { setTimeout as sleep } from 'node:timers/promises';
import { sha256Json } from './digest.js';
import { ForumAgent, type Discussion } from './forum-agent.js';
import type { Source } from './forum-assembly.js';
import { getMessage, type ForumMessage, type ForumThread, type Transport } from './forum-api.js';
import { mention, stopRelay } from './forum-delegation.js';
import { missing } from './forum-discussion.js';
import { planStarter } from './session-post.js';
import { prepare, releasePlan } from './forum-plan.js';
import { controlText, discordId, references } from './forum-task.js';

export type PublishOptions = { report?: boolean; source?: Source; from: string; via: string; post?: string; seconds: number };
type Route = Pick<PublishOptions, 'from' | 'via'>;
const changed = 'Check the original plan post, its author and the confirmation from the bridge.';
const released = '**Plan published** · ';
const header = /^!plan\s+(\S+)(?:\s+(in|at)\s+(\S+))?$/;

function original(root: ForumMessage) {
  if (root.author.bot || root.webhook_id || root.edited_timestamp || root.message_reference ||
      root.attachments.length || root.components.length) throw Error(changed);
}

function document(root: ForumMessage) {
  original(root);
  const [first, ...lines] = root.content.trim().split('\n');
  const match = header.exec(first?.trim() ?? '');
  if (!match) throw Error(changed);
  const publisher = discordId(mention.exec(match[1] ?? '')?.[1]);
  const project = match[2] === 'in' ? match[3] : undefined;
  const base = match[2] === 'at' ? match[3] : undefined;
  const body = lines.join('\n').trim().replace(/^```(?:json)?\s*\n([\s\S]*)\n```$/, '$1');
  const rows: unknown = JSON.parse(body);
  return { publisher, project, base, rows };
}

function direct(view: Discussion, bot: string, target: string) {
  const matches = view.messages.filter(m => m.author.id === bot && !m.webhook_id && references(m, view.thread, target));
  const [reply] = matches;
  if (matches.length > 1 || (reply && (!reply.author.bot || reply.edited_timestamp || reply.attachments.length))) throw Error(changed);
  return reply;
}

function published(view: Discussion, publisher: string, confirmation: string) {
  const reply = direct(view, publisher, confirmation);
  if (!reply) return undefined;
  const prefix = released + 'https://discord.com/channels/' + view.thread.guild_id + '/';
  const [plan, release] = reply.content.slice(prefix.length).split('/');
  if (reply.content !== prefix + discordId(plan) + '/' + discordId(release)) throw Error(changed);
  return { plan:discordId(plan), release:discordId(release), receipt:reply.id };
}

function starter(view: Discussion, from: string) {
  const { thread, messages } = view;
  const root = messages[0];
  if (!root || root.id !== thread.id || thread.owner_id !== from || root.author.id !== from ||
      thread.thread_metadata?.archived || thread.thread_metadata?.locked) throw Error(changed);
  if (messages.slice(1).some(m => m.author.id === from && controlText(m.content))) throw Error(changed);
  return root;
}

export function planRequest(view: Discussion, route: Route) {
  const { thread } = view;
  const { via, from } = route;
  const root = starter(view, from);
  const { publisher, base, project, rows } = document(root);
  const forum = discordId(thread.parent_id ?? undefined);
  const reply = direct(view, via, thread.id);
  const stopVia = !reply || reply.content.includes('\n-# Stop via ') ? via : undefined;
  const relay = stopRelay(publisher, from, stopVia);
  const plan = prepare({ me:publisher, forum }, rows, { stopVia, via, inbox:from, operator:from, project, base, request:'discord-' + thread.id });
  if (plan.external.size) throw Error('Use keys in this plan for prerequisites.');
  const digest = sha256Json([thread.guild_id, forum, thread.id, root.content, publisher, via, from, plan.digest]);
  const content = '**Plan requested** · <@' + from + '> confirmed ' + plan.steps.length + ' tasks for <@' + publisher + '>.' + relay + '\n-# SHA-256 ' + digest;
  if (reply && reply.content !== content) throw Error(changed);
  const result = reply && published(view, publisher, reply.id);
  const report = () => direct(view, publisher, thread.id);
  return { source:thread.id, publisher, base, project, plan, digest, content, confirmation:reply?.id, result, report };
}

export type Confirmed = ReturnType<typeof planRequest> & { confirmation: string };

async function deliver(agent: ForumAgent, rest: Transport, route: Route, request: Confirmed) {
  const { source, confirmation, plan } = request;
  function check(view: Discussion) {
    const fresh = planRequest(view, route);
    if (fresh.digest !== request.digest || fresh.confirmation !== confirmation) throw Error(changed);
    return fresh;
  }
  const guarded: Transport = {
    get: (path, options) => rest.get(path, options),
    post: async (path, options) => {
      if (check(await agent.discussion(source)).result) throw Error(changed);
      return rest.post(path, options);
    }
  };
  const worker = await ForumAgent.connect(guarded, agent.forum, agent.now);
  if (worker.me !== request.publisher || worker.guild !== agent.guild) throw Error(changed);
  const result = await releasePlan(worker, guarded, plan);
  const content = released + 'https://discord.com/channels/' + agent.guild + '/' + result.plan + '/' + result.release;
  const receipt = await agent.answer(source, confirmation, content, view => { check(view); });
  return { source, confirmation, plan:result.plan, release:result.release, receipt:receipt.id };
}

function confirmed(view: Discussion, route: Route, bot: string) {
  try {
    const request = planRequest(view, route);
    if (request.publisher === bot && request.confirmation) return { ...request, confirmation:request.confirmation };
  } catch {
    // Older proposals may still be drafts when a later one is confirmed.
  }
  return undefined;
}

async function candidate(agent: ForumAgent, rest: Transport, id: string, route: Route) {
  try {
    const root = await getMessage(rest, id, id);
    if (!planStarter(root.content)) return undefined;
    return confirmed(await agent.discussion(id), route, agent.me);
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

export function planTitle(title: string) {
  return /^plan\b/i.test(title.trimStart());
}

function discoverable(thread: ForumThread) {
  return planTitle(thread.name) && thread.last_message_id !== thread.id;
}

export async function* proposals(agent: ForumAgent, rest: Transport, options: PublishOptions) {
  const threads = await agent.threads(false, options.post);
  for (const thread of threads) {
    if (thread.owner_id !== options.from || thread.thread_metadata?.locked) continue;
    if (!options.post && !discoverable(thread)) continue;
    const request = await candidate(agent, rest, thread.id, options);
    if (request) yield request;
  }
}

async function pending(agent: ForumAgent, rest: Transport, options: PublishOptions) {
  for await (const request of proposals(agent, rest, options))
    if (!request.result || options.post) return request;
  return undefined;
}

export async function publishRequest(agent: ForumAgent, rest: Transport, options: PublishOptions) {
  const { from, via, seconds } = options;
  if (new Set([agent.me, from, via]).size !== 3) throw Error('Use distinct publisher, member and bridge IDs.');
  if (options.report) {
    const { reportOutcome } = await import('./forum-report.js');
    return reportOutcome(agent, rest, options);
  }
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const request = await pending(agent, rest, options);
    if (request?.result) return { source:request.source, confirmation:request.confirmation, ...request.result };
    if (request) return deliver(agent, rest, options, request);
    if (Date.now() >= end) return { published:false };
    await sleep(Math.min(5000, end - Date.now()));
  }
}
