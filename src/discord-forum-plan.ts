import { ButtonBuilder, ButtonStyle, MessageFlags, type InteractionEditReplyOptions } from 'discord.js';
import { buttonRows, discordButton, displayText, pageButtons } from './components.js';
import type { PanelInput } from './discord-board-interaction.js';
import { connect, link, readable, type Reader } from './discord-forum-inbox.js';
import { taskDestination, taskPeople, taskStatus } from './discord-forum-tasks.js';
import type { RecordView } from './forum-agent.js';
import { taskKind } from './forum-publication.js';
import { originalPlan, planProgress, readPlan } from './forum-plan-scope.js';
import type { ReportReceipt } from './forum-report.js';
import { discordId } from './forum-task.js';
import { planStarter } from './session-post.js';
import { pageOf } from './pagination.js';

type Request = { kind: 'plan'; publish?: string; focus: boolean; page: number };

function privateButton(input: PanelInput) {
  return input.isButton() && input.message.flags.has(MessageFlags.Ephemeral);
}

export function planPage(input: PanelInput, prefix: string): Request | null | undefined {
  if (input.isChatInputCommand()) {
    if (input.options.getSubcommand() === 'inbox' && input.options.getString('view') === 'plan')
      return { kind:'plan', focus:false, page:0 };
    return undefined;
  }
  if (!input.customId.startsWith(prefix)) return undefined;
  const publish = /^publish:([a-f0-9]{32})$/.exec(input.customId.slice(prefix.length));
  if (publish) {
    if (!privateButton(input)) return null;
    return { kind:'plan', focus:false, page:0, publish:publish[1] };
  }
  const match = /^plan:(\d+):([01]):(\d{1,9})$/.exec(input.customId.slice(prefix.length));
  if (!match) return undefined;
  if (!privateButton(input) || input.channelId !== match[1]) return null;
  return { kind:'plan', focus:match[2] === '1', page:Number(match[3]) };
}

function audience(reader: Reader) {
  const { board, owner, channel:origin } = reader;
  const version = board.memberAccess.status(owner).version;
  const seen = new Set<string>();
  function check(ids: string[]) {
    const member = board.memberAccess.status(owner);
    if (member.suspended || member.version !== version || board.transferred() || ids.some(reader.exclude)) throw Error();
  }
  async function allow(ids: string[]) {
    check(ids);
    const visible = await readable(reader, ids.map(post => ({ post })));
    if (visible.length !== ids.length) throw Error();
    check(ids);
    for (const id of ids) seen.add(id);
  }
  async function beforeRead(id: string) {
    if (!seen.has(id)) await allow([id]);
    check([id]);
  }
  return { origin, allow, beforeRead, recheck: () => allow([...seen]) };
}

function attention({ task, thread }: RecordView) {
  if (task.state === 'done' || task.state === 'cancelled') return false;
  return thread.thread_metadata?.archived || task.state === 'blocked' || task.state === 'review' || task.state === 'failed';
}

function jump(reader: Reader, label: string, post: string, message: string) {
  return new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(label).setURL(link(reader, { post }, message));
}

const phaseLabel = {
  completed:'Completed', stopped:'Stopped', cancelled:'Cancelled', ready:'Ready for pickup', running:'Work claimed',
  review:'Awaiting review', blocked:'Blocked', failed:'Failed', waiting:'Waiting on prerequisites'
};

function rows({ views, mixed }: Plan, reader: Reader, request: Request, conflict?: string) {
  const items = views.map((view, i) => ({ view, number:i + 1 }));
  const steps = new Map(items.map(item => [item.view.thread.id, item.number]));
  const { done, cancelled, phase } = planProgress(views);
  const cancelledIds = new Set(views.filter(v => v.task.state === 'cancelled').map(v => v.thread.id));
  const stranded = (view: RecordView) => view.task.state === 'ready' && view.waitingFor.some(id => cancelledIds.has(id));
  const pending = items.filter(({ view }) => view.thread.id === conflict || attention(view) || stranded(view) || (phase === 'waiting' && view.task.state === 'ready'));
  const page = pageOf(request.focus ? pending : items, 3, request.page);
  const counts = ['**Forum plan** · ' + done + '/' + items.length + ' done', conflict ? 'Needs integration' : phaseLabel[phase]];
  if (cancelled) counts.push(cancelled + ' cancelled');
  if (pending.length) counts.push('Needs attention (' + pending.length + ')');
  const lines = [counts.join(' · ')];
  if (!page.items.length) lines.push('Nothing needs attention.');
  const links = page.items.map(({ view, number }) => {
    const title = displayText(view.thread.name, 72).toWellFormed();
    lines.push('', '**' + number + ' · ' + taskStatus(view) + '** · ' + title);
    const labels = taskPeople(view, steps);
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

function receiptDetails(report?: ReportReceipt): { message?:string; conflict?:string; line?:string } {
  if (!report) return {};
  if ('invalid' in report) return { line:'Could not verify the publisher’s report.' };
  const line = report.combined ? 'Publisher built `' + report.combined + '` · tests not run.' : undefined;
  return { ...report, line };
}

type Plan = Awaited<ReturnType<typeof readPlan>> & { post: string; report?: ReportReceipt };
function panel(reader: Reader, result: Plan, request: Request): InteractionEditReplyOptions {
  const receipt = receiptDetails(result.report);
  const { page, lines, links } = rows(result, reader, request, receipt.conflict);
  const id = reader.prefix + 'plan:' + reader.channel + ':';
  const navigate = (label: string, target: number) => discordButton(id + Number(request.focus) + ':' + target, label);
  const buttons = pageButtons(page.index, page.more, navigate);
  buttons.push(navigate('Refresh', page.index), discordButton(id + Number(!request.focus) + ':0', request.focus ? 'All tasks' : 'Needs attention'));
  if (result.stopped) {
    const label = result.views.some(v => v.task.stopped) ? 'Stopped by' : 'Late stop request from';
    lines.splice(1,0,label + ' <@' + result.stopped.by + '>.');
  }
  else if (reader.owner === result.operator && result.views.some(v => !['done','cancelled'].includes(v.task.state)))
    lines.splice(1,0,'To cancel all unfinished tasks, open the plan and reply `!stop-plan` to the release.');
  const actions = [jump(reader, 'Open plan', result.post, result.release), discordButton(reader.prefix + 'forum:0', 'Forum questions')];
  if (receipt.line) lines.splice(1,0,receipt.line);
  if (receipt.message) actions.push(jump(reader, 'View report', reader.channel, receipt.message));
  if (result.stopped) actions.push(jump(reader, 'Stop receipt', result.post, result.stopped.id));
  return { content:lines.join('\n'), components:buttonRows(links, buttons, actions), embeds:[],
    flags:MessageFlags.SuppressEmbeds, allowedMentions:{ parse:[] } };
}

export async function planPanel(input: PanelInput, reader: Reader, request: Request) {
  const post = discordId(reader.channel);
  if (post === reader.board.tasks.forum) throw Error();
  const access = audience(reader);
  await access.allow([post]);
  const agent = await connect(input, reader);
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
    return panel(reader, { ...result, post:plan, report }, request);
  }
  if (request.publish) throw Error();
  const plan = originalPlan(source) ?? post;
  if (plan !== post) await access.allow([plan]);
  const result = await readPlan(agent, plan, new Set([source.thread.owner_id]), { audience:access });
  await access.recheck();
  return panel(reader, { ...result, post:plan }, request);
}
