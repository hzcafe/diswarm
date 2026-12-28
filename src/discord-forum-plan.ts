import type { PublicationControl } from './discord-forum-preview.js';
import { planHistory } from './discord-forum-history.js';
import { checkLabel, type PlanCheck } from './forum-checks.js';
import { queueButton, queueControl, queuePanel } from './discord-forum-queue.js';
import type { QueueFilter } from './forum-queue.js';
import { manageButtons, manageControl, managePanel, type ManageControl } from './discord-forum-manage.js';
import { addButton, addControl, addPanel, type AddControl } from './discord-forum-add.js';
import { discussionPanel, joinPanel, workerPanel } from './discord-forum-workers.js';
import { ButtonBuilder, ButtonStyle, MessageFlags, type InteractionEditReplyOptions } from 'discord.js';
import { buttonRows, discordButton, displayText, pageButtons } from './components.js';
import type { PanelInput } from './discord-board-interaction.js';
import { connect, link, questionOwner, readable, type Reader } from './discord-forum-inbox.js';
import { guidancePanel, guideButtons, guideControl, type GuideControl } from './discord-forum-guidance.js';
import { taskDestination, taskPeople, taskStatus } from './discord-forum-tasks.js';
import { stopButton, pickupButton, operatorPanel, type Plan, type RunControl } from './discord-forum-stop.js';
import type { ForumAgent, RecordView } from './forum-agent.js';
import { taskKind } from './forum-publication.js';
import { originalPlan, planProgress, readPlan, unfinished } from './forum-plan-scope.js';
import type { ReportReceipt } from './forum-report.js';
import { discordId } from './forum-task.js';
import { planStarter } from './session-post.js';
import { pageOf } from './pagination.js';

type Request = { kind: 'plan'; publish?: PublicationControl; guide?: GuideControl; add?:AddControl; manage?:ManageControl; run?: RunControl; workers?:boolean; decisions?:boolean; queue?:QueueFilter; entry?:'join'|'discussion'; focus: boolean; page: number };

function privateButton(input: PanelInput) {
  return input.isButton() && input.message.flags.has(MessageFlags.Ephemeral);
}

export function planPage(input: PanelInput, prefix: string, channel=input.channelId): Request | null | undefined {
  if (input.isChatInputCommand()) {
    if (input.options.getSubcommand() === 'inbox' && input.options.getString('view') === 'plan')
      {return { kind:'plan', focus:false, page:0 };}
    return undefined;
  }
  if (!input.customId.startsWith(prefix)) return undefined;
  const key = input.customId.slice(prefix.length);
  return planAction(input,key,channel);
}

function planAction(input:PanelInput,key:string,channel:string|null):Request | null | undefined {
  if (key.startsWith('plan-queue:')) {
    const queue = privateButton(input) && queueControl(key,channel);
    return queue ? {kind:'plan',focus:false,...queue} : null;
  }
  const manage = manageControl(input,key);
  if (manage!==undefined) return manage && { kind:'plan',focus:false,page:0,manage };
  const add = addControl(input,key);
  if (add!==undefined) return add && { kind:'plan',focus:false,page:0,add };
  const guide = guideControl(input,key);
  if (guide !== undefined) return guide && { kind:'plan', focus:false, page:0, guide };
  return planControl(input,key,channel);
}

function planControl(input: PanelInput, key: string, channel:string|null): Request | null | undefined {
  if (!/^(?:plan-stop|plan-pickup|publish|plan):/.test(key)) return undefined;
  if (!privateButton(input)) return null;
  const run = /^plan-(stop|pickup):(ask|yes):([a-f0-9]{32})$/.exec(key);
  if (run?.[3]) {
    return { kind:'plan', focus:false, page:0, run:{ action:run[1]==='stop'?'stop':'pickup', confirm:run[2] === 'yes', token:run[3] } };
  }
  const publish = /^publish:([a-f0-9]{32})(?::(0|[1-9]\d{0,2}))?$/.exec(key);
  if (publish?.[1]) {
    const page=publish[2]===undefined ? undefined : Number(publish[2]);
    return { kind:'plan', focus:false, page:0, publish:{token:publish[1],page} };
  }
  return navigation(channel,key);
}

function navigation(channel:string|null, key:string):Request | null | undefined {
  const match = /^plan:(\d+):([012345]):(\d{1,9})$/.exec(key);
  if (!match) return undefined;
  if (channel !== match[1]) return null;
  const view = match[2];
  return { kind:'plan', entry:view === '4' ? 'discussion' : view === '3' ? 'join' : undefined,
    decisions:view === '5', workers:view === '2', focus:view === '1', page:Number(match[3]) };
}

export function planAudience(reader: Reader) {
  const { board, owner, channel:origin } = reader;
  const version = board.memberAccess.status(owner).version;
  const seen = new Set<string>();
  function check(ids: string[]) {
    const member = board.memberAccess.status(owner);
    if (member.suspended || member.version !== version || board.transferred() || ids.some(reader.exclude)) throw new Error();
  }
  async function allow(ids: string[]) {
    check(ids);
    const visible = await readable(reader, ids.map(post => ({ post })));
    if (visible.length !== ids.length) throw new Error();
    check(ids);
    for (const id of ids) seen.add(id);
  }
  async function beforeRead(id: string) {
    if (!seen.has(id)) await allow([id]);
    check([id]);
  }
  return { origin, version, allow, beforeRead, recheck: () => allow([...seen]) };
}

function attention({ task, thread, evidenceIssue }: RecordView) {
  if (evidenceIssue) return true;
  if (task.state === 'done' || task.state === 'cancelled') return false;
  return thread.thread_metadata?.archived || task.state === 'blocked' || task.state === 'review' || task.state === 'failed';
}

function jump(reader: Reader, label: string, post: string, message: string) {
  return new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(label).setURL(link(reader, { post }, message));
}

export const phaseLabel = {
  paused:'Pickup paused', completed:'Completed', timedOut:'Time limit reached', stopped:'Stopped', cancelled:'Cancelled', ready:'Ready for pickup', running:'Work claimed',
  review:'Awaiting review', blocked:'Blocked', failed:'Failed', waiting:'Waiting on prerequisites'
};

function planHeading(progress: ReturnType<typeof planProgress>, pending: number, conflict?: string) {
  const { done, total, cancelled, phase, deadline, terminal, evidenceIssues } = progress;
  const counts = ['**Forum plan** · ' + done + '/' + total + ' done', conflict ? 'Needs integration' : phaseLabel[phase]];
  if (evidenceIssues) counts.push('Check evidence (' + evidenceIssues + ')');
  if (deadline) counts.push((terminal ? 'Deadline ' : 'Ends ') + '<t:' + Math.floor(deadline / 1000) + (terminal ? ':f>' : ':R>'));
  if (cancelled) counts.push(cancelled + ' cancelled');
  if (pending) counts.push('Needs attention (' + pending + ')');
  return counts.join(' · ');
}

function rows(plan: Plan, reader: Reader, request: Request, conflict?: string) {
  const { views,mixed } = plan;
  const items = views.map((view, i) => ({ view, number:i + 1 }));
  const steps = new Map(items.map(item => [item.view.thread.id, item.number]));
  const progress = planProgress(plan);
  const cancelledIds = new Set(views.filter(v => v.task.state === 'cancelled').map(v => v.thread.id));
  const stranded = (view: RecordView) => view.task.state === 'ready' && view.waitingFor.some(id => cancelledIds.has(id));
  const pending = items.filter(({ view }) => view.thread.id === conflict || attention(view) || stranded(view) || (progress.phase === 'waiting' && view.task.state === 'ready'));
  const page = pageOf(request.focus ? pending : items, 3, request.page);
  const lines = [planHeading(progress, pending.length, conflict)];
  if (!page.items.length) lines.push('Nothing needs attention.');
  const links = page.items.map(({ view, number }) => {
    const title = displayText(view.thread.name, 72).toWellFormed();
    lines.push('', '**' + number + ' · ' + taskStatus(view) + '** · ' + title);
    const labels = taskPeople(view, steps);
    if (view.guidance?.length) labels.push('Guidance ('+view.guidance.length+')');
    if (mixed) labels.unshift(taskKind(view.task) === 'text' ? 'Text' : 'Code');
    if (view.thread.id === conflict) labels.push('Git conflict');
    if (stranded(view)) labels.push('Prerequisite cancelled');
    if (view.thread.thread_metadata?.archived) labels.push('Archived');
    if (labels.length) lines.push('-# ' + labels.join(' · '));
    return jump(reader, 'Open ' + number, view.thread.id, taskDestination(view.task));
  });
  if (page.pages > 1) lines.push('', '-# Page ' + (page.index + 1) + '/' + page.pages);
  return { page, lines, links };
}

function checkLink(reader:Reader, checks:PlanCheck[]) {
  const check=checks.find(c=>c.status==='failed') ?? checks.find(c=>c.status==='unverified') ?? checks[0];
  if (!check || check.status==='unverified') return '';
  return ' · [Reviewer]('+link(reader,{post:reader.channel},check.message)+')';
}

function receiptDetails(reader:Reader, report?: ReportReceipt): { message?:string; conflict?:string; line?:string } {
  if (!report) return {};
  if ('invalid' in report) return { line:'Could not verify the publisher’s report.' };
  const line = report.combined ? 'Publisher built `' + report.combined + '` · tests not run.' : undefined;
  const label = checkLabel(report.checks);
  if (!report.combined || !label) return { ...report,line };
  const ref = checkLink(reader,report.checks ?? []);
  return { ...report,line:'Publisher built `'+report.combined+'` · '+label+ref };
}

function stopDetails(reader: Reader, result: Plan, lines: string[], stop?: ButtonBuilder) {
  if (result.stopped) {
    const label = result.views.some(v => v.task.stopped) ? 'Stopped by' : 'Late stop request from';
    lines.splice(1,0,label + ' <@' + result.stopped.by + '>.');
  }
  else if (reader.owner === result.operator && result.views.some(unfinished))
    {lines.splice(1,0, stop ? 'Use **Stop plan** or reply `!stop-plan` to the release.' :
      'To cancel all unfinished tasks, open the plan and reply `!stop-plan` to the release.');}
}

function followUpStatus(result:Plan, lines:string[]) {
  if (result.gate.task.projectBase) lines.splice(1,0,'Project base · `'+result.gate.task.projectBase+'`');
  if (result.pending) lines.splice(1,0,'Waiting for the publisher to add a '+result.pending.kind+' task.');
  else if (result.extra?.rejection) lines.splice(1,0,'Last task declined because a prerequisite was cancelled.');
}

function pickupLinks(ctx:Parameters<typeof stopButton>[0], result:Plan, links:ButtonBuilder[], stop?:ButtonBuilder) {
  const pickup = stop && pickupButton(ctx,result);
  if (pickup) links.push(pickup);
  const receipt = result.gate.task.pickup;
  if (receipt?.via) links.push(jump(ctx.reader,'Pickup receipt',result.post,receipt.id));
}

function planActions(ctx:Parameters<typeof stopButton>[0], result:Plan, id:string, stop?:ButtonBuilder) {
  const {reader} = ctx;
  const inbox = reader.selection?.inbox ?? reader.prefix;
  const actions = [jump(reader,'Open plan',result.post,result.release),discordButton(inbox+'forum:0','Forum questions')];
  if (result.invitation) actions.push(discordButton(id+'3:0','Join plan'));
  if (result.discussion && (!result.invitation || (result.report && !result.stopped))) actions.push(discordButton(id+'4:0','Discuss results'));
  const add = addButton(ctx,result);
  if (add) actions.push(add);
  if (stop) actions.push(stop);
  return actions;
}

function panel(ctx:Parameters<typeof stopButton>[0], result: Plan, request: Request): InteractionEditReplyOptions {
  const { reader } = ctx;
  const stop = stopButton(ctx,result);
  const receipt = receiptDetails(reader,result.report);
  const { page, lines, links } = rows(result, reader, request, receipt.conflict);
  const id = reader.prefix + 'plan:' + reader.channel + ':';
  const navigate = (label: string, target: number) => discordButton(id + Number(request.focus) + ':' + target, label);
  const buttons = pageButtons(page.index, page.more, navigate);
  buttons.push(navigate('Refresh', page.index), discordButton(id + Number(!request.focus) + ':0', request.focus ? 'All tasks' : 'Needs attention'));
  buttons.push(discordButton(id + '2:0','Workers & usage'));
  stopDetails(reader, result, lines, stop);
  pickupLinks(ctx,result,links,stop);
  const actions = planActions(ctx,result,id,stop);
  followUpStatus(result,lines);
  if (receipt.line) lines.splice(1,0,receipt.line);
  if (receipt.message) actions.push(jump(reader, 'View report', reader.channel, receipt.message));
  if (result.stopped) actions.push(jump(reader, 'Stop receipt', result.post, result.stopped.id));
  const manage = manageButtons(ctx,result,page.items);
  manage.push(queueButton(reader));
  if (reader.selection) manage.push(discordButton(reader.selection.back,'Back to plans'));
  const guides = guideButtons(ctx,result,page.items);
  if (result.views.some(view => questionOwner(reader,view,ctx.agent.me))) guides.push(discordButton(id+'5:0','Plan decisions'));
  return { content:lines.join('\n'), components:buttonRows(links,manage,guides,buttons,actions), embeds:[],
    flags:MessageFlags.SuppressEmbeds, allowedMentions:{ parse:[] } };
}

async function participation(agent:ForumAgent, result:Awaited<ReturnType<typeof readPlan>>,
  fresh:Parameters<typeof import('./forum-join.js').invitation>[1], report?:ReportReceipt) {
  if (report && 'invalid' in report) return {};
  const { invitation, canDiscuss, resultCommand } = await import('./forum-join.js');
  return {
    invitation:report?.combined || (!report && !planProgress(result).terminal) ? invitation(agent,fresh) : undefined,
    discussion:canDiscuss(result,agent.now()) ? resultCommand(agent,fresh) : undefined
  };
}

async function loadPlan(agent: ForumAgent, reader: Reader, request: Request, access: ReturnType<typeof planAudience>) {
  const post = reader.channel;
  await access.allow([post]);
  const source = await agent.snapshot(id => id !== post || reader.exclude(id))(post);
  if (planStarter(source.messages[0]?.content ?? '')) {
    const { publishPanel, checkSource } = await import('./discord-forum-publish.js');
    await access.recheck();
    const draft = await publishPanel(agent, reader, source, request.publish);
    if (!('published' in draft)) return draft;
    const { plan, release } = draft.published;
    await access.allow([plan]);
    const result = await readPlan(agent, plan, new Set([draft.publisher]), {
      audience:{ ...access, origin:plan }, release, expected:draft.expected
    });
    const fresh = await checkSource(agent, reader, draft);
    const { reportReceipt } = await import('./forum-report.js');
    const report = reportReceipt(agent, fresh, result);
    await access.recheck();
    const actions = await participation(agent,result,fresh,report);
    return { ...result, post:plan, report, ...actions,proposalReceipt:draft.published.receipt };
  }
  if (request.publish || reader.selection) throw new Error();
  const plan = originalPlan(source) ?? post;
  if (plan !== post) await access.allow([plan]);
  const result = await readPlan(agent, plan, new Set([source.thread.owner_id]), { audience:access });
  await access.recheck();
  return { ...result, post:plan };
}

function inspect(ctx:Parameters<typeof stopButton>[0],initial:Plan,request:Request) {
  if (request.entry) return ({join:joinPanel, discussion:discussionPanel})[request.entry](ctx.reader,initial);
  if (request.queue) return queuePanel(ctx,initial,request.queue,request.page);
  if (request.decisions) return planHistory(ctx.reader,initial.views,ctx.agent.me,request.page);
  if (request.workers) return workerPanel(ctx.reader,initial,request.page);
  return undefined;
}

function withBack(reader:Reader, response:InteractionEditReplyOptions) {
  if (reader.selection) response.components = [...response.components ?? [], ...buttonRows([discordButton(reader.selection.back,'Back to plans')])];
  return response;
}

export async function planPanel(input: PanelInput, reader: Reader, request: Request) {
  const post = discordId(reader.channel);
  if (post === reader.board.tasks.forum) throw new Error();
  const access = planAudience(reader);
  const agent = await connect(input, reader, reader.selection?.bot);
  const ctx = { agent, reader, memberVersion:access.version, recheck:access.recheck };
  const initial = await loadPlan(agent, reader, request, access);
  if (!('gate' in initial)) return withBack(reader,initial);
  const reload = async () => {
    const next = await loadPlan(agent, reader, request, access);
    if (!('gate' in next) || next.post !== initial.post || next.release !== initial.release) throw new Error();
    return next;
  };
  const inspection = inspect(ctx,initial,request);
  if (inspection) return inspection;
  if (request.manage) return managePanel(ctx,initial,{ input,control:request.manage,reload });
  if (request.add) return addPanel(ctx,initial,{ input, control:request.add, reload });
  if (request.guide) return guidancePanel(ctx,initial,{ input, control:request.guide, reload });
  const result = request.run ? await operatorPanel(ctx, initial, request.run, reload) : initial;
  if (!('gate' in result)) return result;
  return panel(ctx,result,request);
}
