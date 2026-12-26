import { ButtonBuilder, ButtonStyle, MessageFlags, type InteractionEditReplyOptions } from 'discord.js';
import { buttonRows, discordButton, displayText, pageButtons } from './components.js';
import { deferPanel, type PanelInput } from './discord-board-interaction.js';
import {
  access, connect, current, deliveries, forumVersion, link, loadItems, operated, replyOnce, type ForumItems, type ForumTarget, type Reader
} from './discord-forum-inbox.js';
import type { RecordView } from './forum-agent.js';
import { interactReviewer, reviewerVersion } from './discord-forum-reviewer.js';
import { readQuestion } from './forum-question.js';
import { inboxResume, type ForumTask } from './forum-task.js';
import { taskUsage } from './forum-workers.js';
import { pageOf } from './pagination.js';

export type ForumResume = ForumTarget & { kind: 'forumResume'; hold: string; revision: string; previewed: boolean };
const unavailable = 'Resume unavailable. Check the post and refresh Forum tasks.';
const states = { ready: 'Ready', claimed: 'Claimed', review: 'In review', done: 'Done', cancelled: 'Cancelled',
  failed: 'Failed', blocked: 'Question', discussion: 'Discussion' };

export function taskStatus({ task, waitingFor, evidenceIssue }: RecordView) {
  if (task.timedOut) return 'Timed out';
  if (evidenceIssue) return 'Check evidence';
  if (task.hold) return 'Paused';
  if (task.state === 'ready' && waitingFor.length) return 'Waiting';
  if (task.state === 'ready' && task.pickup?.paused) return 'Pickup paused';
  return states[task.state];
}

function assignments(task: ForumTask) {
  if (!task.assignee) return [];
  if (!task.holder) return ['Assigned to <@' + task.assignee + '>'];
  return task.review && task.assignee !== task.holder ? ['Rework <@' + task.assignee + '>'] : [];
}

function prerequisites(waiting: string[], steps?: Map<string, number>) {
  if (!steps) return 'Pending prerequisites · ' + waiting.length;
  const names = waiting.slice(0, 4).map(id => steps.has(id) ? '#' + steps.get(id) : 'external task');
  if (waiting.length > names.length) names.push('+' + (waiting.length - names.length));
  return 'Waiting for ' + names.join(', ');
}

const evidenceLabels = {inputs:'Answer inputs changed', instructions:'Instructions changed', results:'Prerequisite results changed', source:'Evidence unavailable'};

function evidenceLabelsFor({ task, evidenceIssue }: RecordView) {
  if (!evidenceIssue) return [];
  if (evidenceIssue.scope === 'dependency') return ['Check prerequisite'];
  return [evidenceLabels[evidenceIssue.reason], task.review ? 'Reject to request a new patch' : 'Restore evidence or replan'];
}

export function taskPeople(view: RecordView, steps?: Map<string, number>) {
  const { task, waitingFor } = view;
  const labels = evidenceLabelsFor(view);
  if (task.holder) labels.push('Worker <@' + task.holder + '>');
  if (task.lease) labels.push('Lease ends <t:' + Math.floor(task.lease.expiresAt / 1000) + ':R>');
  if (task.review) labels.push('Reviewer <@' + task.review.reviewer + '>');
  if (task.approved) labels.push('Approved by <@' + task.approved.reviewer + '> · ' + task.approved.hash.slice(0, 12));
  labels.push(...assignments(task));
  if (task.expired) labels.push('Lease expired');
  if (waitingFor.length) labels.push(prerequisites(waitingFor, steps));
  return labels;
}

function detail(view: RecordView) {
  const { task } = view;
  if (task.question) {
    try { return readQuestion(view).question; }
    catch { return 'Open the original question to check the evidence.'; }
  }
  return task.hold?.reason ?? task.result;
}

function hintFor(task: ForumTask, resume: boolean) {
  if (task.hold && !resume) return 'Reply with !resume';
  if (task.question) return 'See Forum questions';
  return task.state === 'failed' ? 'Use !reopen to retry' : undefined;
}

export function taskDestination(task: ForumTask) {
  return task.hold?.id ?? task.questionId ?? task.review?.message ?? task.approved?.message ?? task.revision;
}

function delegated(view: RecordView, bot: string) {
  const { task } = view;
  if (!task.hold?.viaInbox || task.inboxBot !== bot) return undefined;
  return { hold: task.hold.id, version: forumVersion(view), reason: task.hold.reason };
}

function listed(view:RecordView,history:boolean,reader:Reader,operator:boolean) {
  const {thread,task,messages} = view;
  if (task.state==='discussion' || messages[0]?.webhook_id) return false;
  if (thread.owner_id!==reader.owner && !operator) return false;
  return history===(!!thread.thread_metadata?.archived || ['done','cancelled'].includes(task.state));
}

function controls(view:RecordView,bot:string,history:boolean,operator:boolean) {
  const {thread} = view;
  const manage = operator && !history && !thread.thread_metadata?.locked
    ? {publisher:thread.owner_id,version:forumVersion(view)} : undefined;
  const resume = history || operator ? undefined : delegated(view, bot);
  return {manage,resume,reviewer:reviewerVersion(view,bot)};
}

function limits(view:RecordView) {
  const {task} = view;
  const labels:string[] = [];
  if (task.deadline && !task.plan && !task.operator && task.state!=='cancelled')
    {labels.push('Deadline <t:'+Math.floor(task.deadline/1000)+':R>');}
  const {usageTotals} = taskUsage(view);
  if (usageTotals) {
    const {tokens,measured,turns,missing} = usageTotals;
    labels.push(tokens ? tokens.toLocaleString('en-US')+' tokens measured' : 'No measurements');
    if (missing || measured<turns) labels.push('Incomplete usage');
  }
  return labels;
}

function taskItem(view:RecordView,bot:string,history:boolean,reader:Reader) {
  const {thread,task} = view;
  const operator = operated(reader,view,bot);
  if (!listed(view,history,reader,operator)) return [];
  const buttons = controls(view,bot,history,operator);
  const labels = [...taskPeople(view), ...limits(view)];
  if (operator) labels.push('Lead <@'+thread.owner_id+'>');
  const hint = thread.thread_metadata?.archived ? 'Archived' : hintFor(task,!!buttons.resume);
  if (hint && (!operator || task.question || thread.thread_metadata?.archived)) labels.push(hint);
  return [{
    id:task.revision, post:thread.id, name:thread.name, status:taskStatus(view), text:detail(view), labels,
    message:taskDestination(task), ...buttons
  }];
}

type Item = ReturnType<typeof taskItem>[number];

function taskRows(reader: Reader, data: ForumItems<Item>, requested: number, history: boolean) {
  const page = pageOf(data.items, 3, requested);
  const lines = ['**Forum tasks** · ' + data.items.length + (history ? ' closed or archived' : ' active')];
  if (page.pages > 1) lines.push('-# Page ' + (page.index + 1) + ' of ' + page.pages);
  const actions: ButtonBuilder[] = [];
  const links = page.items.map((item, i) => {
    const number = i + 1;
    lines.push('', '**' + number + ' · ' + item.status + '** · ' + displayText(item.name, 68));
    if (item.text) lines.push(displayText(item.text, 180));
    if (item.labels.length) lines.push('-# ' + item.labels.join(' · '));
    if (item.manage) {
      const token = reader.board.browser.save(reader.owner,reader.channel,{
        kind:'forumOperator',post:item.post,...item.manage,bot:data.bot,revision:item.id,
        memberVersion:data.memberVersion,number,tasksPage:page.index
      });
      actions.push(discordButton(reader.prefix+'op:open:'+token,'Manage '+number,ButtonStyle.Primary));
    }
    if (item.reviewer) {
      const token = reader.board.browser.save(reader.owner,reader.channel,{
        kind:'forumReviewer',post:item.post,version:item.reviewer,bot:data.bot,revision:item.id,
        memberVersion:data.memberVersion,number,page:page.index
      });
      actions.push(discordButton(reader.prefix+'fSwitch:'+token,'Change reviewer '+number,ButtonStyle.Primary));
    }
    if (item.resume) {
      const token = reader.board.browser.save(reader.owner, reader.channel, {
        kind: 'forumResume', post: item.post, hold: item.resume.hold, version: item.resume.version, bot: data.bot, revision: item.id, previewed: false,
        memberVersion: data.memberVersion, number, page: page.index
      });
      actions.push(discordButton(reader.prefix + 'fResume:' + token, 'Resume ' + number, ButtonStyle.Primary));
    }
    return new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Open ' + number).setURL(link(reader, item, item.message));
  });
  if (data.partial) lines.push('', 'Some posts could not be checked. Refresh to retry.');
  return { lines, links, actions, page };
}

export async function tasksPanel(input: PanelInput, reader: Reader, requested: number, history: boolean): Promise<InteractionEditReplyOptions> {
  const data = await loadItems(input, reader, (view, bot) => taskItem(view, bot, history,reader), history ? 'all' : 'active');
  const { lines, links, actions, page } = taskRows(reader, data, requested, history);
  const { prefix } = reader;
  const navigate = (title: string, n: number) => discordButton(prefix + (history ? 'history:' : 'tasks:') + n, title);
  const buttons = pageButtons(page.index, page.more, navigate);
  buttons.push(navigate('Refresh', page.index), history ? discordButton(prefix + 'tasks:0', 'Active') : discordButton(prefix + 'history:0', 'History'));
  const views = [discordButton(prefix + 'forum:0', 'Forum questions'), discordButton(prefix + 'resume', 'Private Inbox')];
  return { content: lines.join('\n'), embeds: [], components: buttonRows(links, actions, buttons, views),
    allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds };
}

function validate(view: RecordView, reader: Reader, draft: ForumResume) {
  const { thread, task, messages } = view;
  if (thread.owner_id !== reader.owner || thread.thread_metadata?.archived || messages[0]?.webhook_id) throw new Error(unavailable);
  const grant = delegated(view, draft.bot);
  if (!grant || grant.hold !== draft.hold || grant.version !== draft.version || task.revision !== draft.revision) throw new Error(unavailable);
  return grant.reason;
}

function preview(reader: Reader, draft: ForumResume, view: RecordView) {
  const reason = validate(view, reader, draft);
  const token = reader.board.browser.save(reader.owner, reader.channel, { ...draft, previewed: true });
  const info = taskPeople(view);
  return {
    content: '**Resume ' + displayText(view.thread.name, 120) + '?**\n' + displayText(reason, 800) +
      '\n' + info.join(' · ') + '\n\n<@' + draft.bot + '> will post a public [reply to this hold](' + link(reader, draft, draft.hold) +
      ') in <#' + draft.post + '> crediting <@' + reader.owner + '>. Workers can claim it once prerequisites finish.',
    components: buttonRows([
      discordButton(reader.prefix + 'fConfirm:' + token, 'Confirm resume', ButtonStyle.Primary),
      discordButton(reader.prefix + 'tasks:' + draft.page, 'Back')
    ])
  };
}

function back(reader: Reader, draft: ForumResume) {
  return buttonRows([discordButton(reader.prefix + 'tasks:' + draft.page, 'Forum tasks')]);
}

async function respond(input: PanelInput, reader: Reader, draft: ForumResume) {
  await access(reader, draft, draft.hold);
  const agent = await connect(input, reader, draft.bot);
  const view = await agent.snapshot(reader.exclude)(draft.post);
  if (!draft.previewed) {
    await access(reader, draft, draft.hold);
    return preview(reader, draft, view);
  }
  const receipt = await replyOnce(agent, reader, view, {
    draft, expected: draft.hold, content: inboxResume(reader.owner, draft.revision), validate: fresh => validate(fresh, reader, draft)
  });
  return { content: '[Hold lifted](' + receipt + ') in <#' + draft.post + '>.', components: back(reader, draft) };
}

export function taskControl(input: PanelInput, prefix: string) {
  if (input.isChatInputCommand() || !input.customId.startsWith(prefix)) return undefined;
  return /^(fResume|fConfirm|fSwitch|fCheck|fApply):([\da-f-]{36})$/.exec(input.customId.slice(prefix.length));
}

export async function interactTask(input: PanelInput, reader: Reader, match: RegExpExecArray) {
  if (match[1]!=='fResume' && match[1]!=='fConfirm') return interactReviewer(input,reader,match);
  let draft: ForumResume;
  try {
    const [, action, token] = match;
    if (!input.isButton() || !input.message.flags.has(MessageFlags.Ephemeral) || !token) throw new Error(unavailable);
    draft = reader.board.browser.load(reader.owner, reader.channel, token, unavailable, 'forumResume');
    if (draft.previewed !== (action === 'fConfirm')) throw new Error(unavailable);
    current(reader, draft);
  } catch {
    await input.reply({ content: unavailable, flags: MessageFlags.Ephemeral });
    return;
  }
  await deferPanel(input);
  const response = await deliveries.run(draft.post, () => respond(input, reader, draft))
    .catch(() => ({ content: unavailable, components: back(reader, draft) }));
  await input.editReply({ embeds: [], ...response, flags: MessageFlags.SuppressEmbeds, allowedMentions: { parse: [] } });
}
