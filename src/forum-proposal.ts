import { parseTeam, teamLine } from './forum-team.js';
import { deadlineLine, planMinutes } from './forum-deadline.js';
import { sha256Json } from './digest.js';
import type { Discussion } from './forum-agent.js';
import type { ForumMessage } from './forum-api.js';
import { mention, pauseLine, stopRelay } from './forum-delegation.js';
import { prepare } from './forum-plan.js';
import { projectBaseLine, type Management } from './forum-publication.js';
import { compareIds, controlText, discordId, gitCommit, projectName, references } from './forum-task.js';

export type Route = { from: string; via: string };
export const changed = 'Check the original plan post, its author and the confirmation from the bridge.';
export const released = '**Plan published** · ';
const publicationHeading = '**Plan requested** · ';
const header = /^!plan\s+(\S+)(?:\s+(in|at)\s+(\S+))?(?:\s+for ([1-9]\d{0,2})m)?(?:\s+with ([a-z-]+(?: and [a-z-]+)*))?(?:\s+workers (.+))?$/;
const fence = '```';
const heading = '**Plan draft** · Review in **Forum plan** before publishing.\n' + fence + 'json\n';
export const declined = '**Draft unavailable** · No tasks created. Start a new plan with a smaller goal or a JSON task list.';

function original(root: ForumMessage) {
  if (root.author.bot || root.webhook_id || root.edited_timestamp || root.message_reference ||
      root.attachments.length || root.components.length) throw new Error(changed);
}

function scope(kind?: string, value?: string) {
  if (!kind) return {};
  if (!value || !(kind === 'at' ? gitCommit : projectName).test(value)) throw new Error(changed);
  return kind === 'at' ? { base:value } : { project:value };
}

function options(value = '') {
  const keys = ['guidance','usage','follow-ups','controls','pause','pin'];
  const selected = new Set(value.split(' and '));
  if (keys.filter(key=>selected.has(key)).join(' and ')!==value) throw new Error(changed);
  return { pin:selected.has('pin'), guidance:selected.has('guidance'), usage:selected.has('usage'), additions:selected.has('follow-ups'), manage:selected.has('controls'), pausable:selected.has('pause') };
}

function document(root: ForumMessage) {
  original(root);
  const [first, ...lines] = root.content.trim().split('\n');
  const match = header.exec(first?.trim() ?? '');
  if (!match) throw new Error(changed);
  const publisher = discordId(mention.exec(match[1] ?? '')?.[1]);
  const body = lines.join('\n').trim();
  if (!body) throw new Error(changed);
  return { publisher, roster:match[6], minutes:planMinutes(match[4]), ...options(match[5]), ...scope(match[2], match[3]), body };
}

function direct(view: Discussion, bot: string, target: string) {
  const matches = view.messages.filter(m => m.author.id === bot && !m.webhook_id && references(m, view.thread, target));
  const [reply] = matches;
  if (matches.length > 1 || (reply && (!reply.author.bot || reply.edited_timestamp || reply.attachments.length || reply.components.length))) throw new Error(changed);
  return reply;
}

type Result = {plan:string;release:string;receipt:string;projectBase?:string};

export function sameRelease(a:Result|undefined, b:Result|undefined) {
  return !!a && !!b && a.receipt===b.receipt && a.plan===b.plan && a.release===b.release && a.projectBase===b.projectBase;
}

function published(view: Discussion, publisher: string, confirmation: string, pin:boolean):Result|undefined {
  const reply = direct(view, publisher, confirmation);
  if (!reply) return undefined;
  const prefix = released + 'https://discord.com/channels/' + view.thread.guild_id + '/';
  const [link, footer] = reply.content.split('\n');
  const [plan,release] = (link ?? '').slice(prefix.length).split('/');
  const projectBase = pin ? footer?.split('`')[1] : undefined;
  if (pin && !projectBase) throw new Error(changed);
  if (reply.content !== prefix + discordId(plan) + '/' + discordId(release) + projectBaseLine(projectBase)) throw new Error(changed);
  return { plan:discordId(plan), release:discordId(release), receipt:reply.id, ...projectBase && {projectBase} };
}

function starter(view: Discussion, from: string) {
  const { thread, messages } = view;
  const root = messages[0];
  if (!root || root.id !== thread.id || thread.owner_id !== from || root.author.id !== from) throw new Error(changed);
  if (messages.slice(1).some(m => m.author.id === from && controlText(m.content))) throw new Error(changed);
  return root;
}

function active(view: Discussion) {
  const meta = view.thread.thread_metadata;
  if (meta?.archived || meta?.locked) throw new Error(changed);
}

function context(view: Discussion, { from, via }: Route) {
  const { thread } = view;
  const root = starter(view, from);
  const { publisher, project, base, body, guidance, usage, additions, manage, pausable, pin, minutes, roster } = document(root);
  if (pin && !project) throw new Error(changed);
  const team = parseTeam(roster,[from,via,publisher]);
  if (team && (project || base) && !team.reviewers.length) throw new Error(changed);
  const forum = discordId(thread.parent_id ?? undefined);
  const identity = [thread.guild_id, forum, thread.id, root.content, publisher, via, from];
  return { publisher, project, base, body, guidance, usage, additions, manage, pausable, pin, minutes, team, forum, identity, source:thread.id, from, via };
}

type Context = ReturnType<typeof context>;

function management(ctx:Context, reply?:ForumMessage):Management {
  if (!ctx.manage || !(ctx.project || ctx.base)) return ctx.manage;
  if (ctx.team && ctx.team.reviewers.length<2) return true;
  // An existing confirmation pins the operator's original authority through upgrades.
  return reply && !reply.content.includes(managementLine('reviewers')) ? true : 'reviewers';
}

function preparePlan(ctx: Context, rows: unknown, stopVia?: string, grant:{manage?:Management;projectBase?:string}={}) {
  const { publisher, forum, from, via, project, base, source } = ctx;
  const plan = prepare({ me:publisher, forum }, rows, { stopVia, projectBase:grant.projectBase, team:ctx.team, manage:grant.manage ?? management(ctx), pausable:ctx.pausable, additions:ctx.additions, minutes:ctx.minutes, usage:ctx.usage, guidance:ctx.guidance, via, inbox:from, operator:from, project, base, request:'discord-' + source });
  if (plan.external.size) throw new Error('Use keys in this plan for prerequisites.');
  return plan;
}

function draftIdentity(draft?: ForumMessage) {
  return draft ? [draft.message_reference?.message_id, draft.id, draft.content] : [];
}

function stopBridge(reply: ForumMessage | undefined, via: string) {
  return !reply || reply.content.includes('\n-# Stop via ') ? via : undefined;
}

const usageLine = (usage:boolean) => usage ? '\n-# Public worker and review token counts' : '';

function managementLine(enabled:Management) {
  if (!enabled) return '';
  return '\n-# Operator can manage individual tasks' + (enabled==='reviewers' ? ' and change reviewers' : '');
}
const additionsLine = (enabled:boolean) => enabled ? '\n-# Operator can add tasks' : '';

function releaseScope(ctx:Context, plan:ReturnType<typeof prepare>, bind:(base:string)=>typeof plan, result?:Result) {
  if (!result?.projectBase) return { base:ctx.base,plan };
  return { base:result.projectBase,plan:bind(result.projectBase) };
}

const pinLine = (pin:boolean)=>pin ? '\n-# Publisher pins one project commit for this release' : '';

function publication(view: Discussion, ctx: Context, rows: unknown, draft?: ForumMessage) {
  const { publisher, via, from, source, identity } = ctx;
  const target = draft?.id ?? source;
  const reply = direct(view, via, target);
  const stopVia = stopBridge(reply, via);
  const relay = stopRelay(publisher, from, stopVia);
  const manage = management(ctx,reply);
  const bind = (projectBase?:string)=>preparePlan(ctx,rows,stopVia,{manage,projectBase});
  const plan = bind();
  if (draft && formatDraft(plan, rows) !== draft.content) throw new Error(changed);
  const digest = sha256Json([...identity, ...draftIdentity(draft), plan.digest]);
  const usage = usageLine(ctx.usage);
  const grant = ctx.guidance ? '\n-# Guidance for the next pickup via <@' + via + '>' : '';
  const content = publicationHeading + '<@' + from + '> confirmed ' + plan.steps.length + ' tasks for <@' + publisher + '>.' + relay + grant + usage + additionsLine(ctx.additions) + managementLine(manage) + pauseLine(ctx.pausable) + teamLine(ctx.team) + deadlineLine(ctx.minutes) + pinLine(ctx.pin) + '\n-# SHA-256 ' + digest;
  if (reply && reply.content !== content) throw new Error(changed);
  const result = reply && published(view, publisher, reply.id, ctx.pin);
  const report = () => direct(view, publisher, source);
  const replies = (targetId:string) => view.messages.filter(m=>m.author.id!==publisher && m.author.id!==via &&
    m.channel_id===source && references(m,view.thread,targetId));
  return { ...ctx, ...releaseScope(ctx,plan,bind,result), bind, manage, target, digest, content, confirmation:reply?.id, result, report, replies, generated:!!draft };
}

function parse(body: string): unknown {
  return JSON.parse(body.trim().replace(/^```(?:json)?\s*\n([\s\S]*)\n```$/, '$1'));
}

export function draftPreview(plan: ReturnType<typeof prepare>) {
  return plan.order.map(i => {
    const row = plan.steps[i];
    if (!row?.key || row.for !== undefined) throw new Error(changed);
    const after = row.needs.length ? ' · after ' + row.needs.map(k => '`' + k + '`').join(', ') : '';
    const kind = plan.kinds[i] === 'code' ? 'Code' : 'Text';
    return '`' + row.key + '` · ' + kind + after + '\n' + fence + '\n' + row.title + '\n' + row.text + '\n' + fence;
  }).join('\n');
}

function formatDraft(plan: ReturnType<typeof prepare>, rows: unknown) {
  if (draftPreview(plan).length > 1600) throw new Error(changed);
  const json = JSON.stringify(rows);
  const content = heading + json + '\n' + fence;
  if (content.length > 2000 || json.includes(fence)) throw new Error(changed);
  return content;
}

export function draftReply(ctx: Context, text: string) {
  try {
    const rows = parse(text);
    const plan = preparePlan(ctx, rows, ctx.via);
    return { content:formatDraft(plan, rows), tasks:plan.steps.length };
  } catch {
    return { content:declined, tasks:0 };
  }
}

function stopped(view: Discussion, owner: string, ask: string, confirmed?: string) {
  return view.messages.some(m => m.author.id === owner && !m.author.bot && !m.webhook_id && !m.edited_timestamp &&
    m.content.trim() === '!stop' && references(m, view.thread, ask) && (!confirmed || compareIds(m.id, confirmed) < 0));
}

function orphaned(view: Discussion, ctx: Context, draft?: ForumMessage) {
  return view.messages.some(m => {
    if (m.webhook_id || !m.author.bot) return false;
    if (m.author.id === ctx.via) return !draft && m.content.startsWith(publicationHeading);
    if (m.author.id !== ctx.publisher) return false;
    if (m.content.startsWith(released)) return !draft;
    return m.id !== draft?.id && (m.content.startsWith(heading) || m.content === declined);
  });
}

function requests(view: Discussion, ctx: Context) {
  const { from, via, source, publisher, identity } = ctx;
  const digest = sha256Json(['draft', ...identity]);
  const content = '**Draft requested** · <@' + from + '> asked <@' + publisher + '> for a plan. Reply `!stop` here to withdraw before confirmation.\n-# SHA-256 ' + digest;
  const ask = direct(view, via, source);
  if (ask && ask.content !== content) throw new Error(changed);
  const draft = ask && direct(view, publisher, ask.id);
  if (orphaned(view, ctx, draft)) throw new Error(changed);
  const confirmation = draft && direct(view, via, draft.id);
  const cancelled = !!ask && stopped(view, from, ask.id, confirmation?.id);
  return { ...ctx, target:source, digest, content, confirmation:ask?.id, cancelled, declined:draft?.content === declined, draft };
}

function natural(view: Discussion, ctx: Context) {
  const pending = requests(view, ctx);
  const { draft, cancelled } = pending;
  if (!draft || cancelled || pending.declined) return pending;
  const rows = parse(draft.content.slice(heading.length, -(fence.length + 1)));
  return publication(view, ctx, rows, draft);
}

export function draftState(view: Discussion, route: Route) {
  active(view);
  return requests(view, context(view, route));
}

export function listedProposal(view: Discussion, route:Route) {
  const ctx = context(view,route);
  if (['[','{','`'].some(start => ctx.body.startsWith(start))) return publication(view, ctx, parse(ctx.body));
  return natural(view, ctx);
}

export function proposal(view:Discussion, route:Route) {
  active(view);
  return listedProposal(view,route);
}

export function planRequest(view: Discussion, route: Route) {
  const request = proposal(view, route);
  if (!('plan' in request)) throw new Error(changed);
  return request;
}

export type DraftRequest = Exclude<ReturnType<typeof proposal>, { plan:unknown }>;
