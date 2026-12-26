import { ButtonBuilder, ButtonStyle, MessageFlags, escapeMarkdown, type InteractionEditReplyOptions } from 'discord.js';
import type { Config } from './config.js';
import type { BoardService } from './board-service.js';
import { buttonRows } from './components.js';
import { deferPanel, type PanelInput } from './discord-board-interaction.js';
import { interactDecisions } from './discord-decisions.js';
import { answerButton, answerControl, interactAnswer } from './discord-forum-answers.js';
import type { RecordView } from './forum-agent.js';
import { readQuestion } from './forum-question.js';
import { access, forumVersion, loadItems, questionOwner, type ForumItems, type Reader } from './discord-forum-inbox.js';
import { findControl, findDialog, questionHistory, questionNavigation } from './discord-forum-history.js';
import { composeControl } from './discord-forum-manage.js';
import { composeTask } from './discord-forum-add.js';
import { composeGuide } from './discord-forum-guidance.js';
import { isSelection, plansPanel, selectedPlan } from './discord-forum-plans.js';
import { planPage, planPanel } from './discord-forum-plan.js';
import { notesPage, notesPanel } from './discord-forum-notes.js';
import { interactOperator } from './discord-forum-operator.js';
import { interactTask, taskControl, tasksPanel } from './discord-forum-tasks.js';
import { discordId } from './forum-task.js';
import { pageOf } from './pagination.js';
import type { Store } from './store.js';

const unavailable = 'Forum Inbox unavailable. Check your access and refresh the Inbox.';

function question(view: RecordView, bot: string, reader: Reader) {
  const { task, thread, messages } = view;
  if (!questionOwner(reader, view, bot)) return [];
  if (task.state !== 'blocked' || !task.question || messages[0]?.webhook_id) return [];
  const source = messages.find(m => m.id === task.questionId);
  if (!source || !view.accepted.has(source.id)) return [];
  return [{
    post: thread.id, name: thread.name, id: discordId(source.id), author: discordId(source.author.id),
    publisher: task.inboxFor ? thread.owner_id : undefined,
    kind: task.review ? 'Review' : 'Work', ...details(view, bot)
  }];
}

function details(view: RecordView, bot: string) {
  try {
    const info = readQuestion(view);
    return { text: info.question, detailed: info.detailed, version: view.task.inboxBot === bot ? forumVersion(view) : undefined };
  } catch {
    return { text: 'Evidence unavailable. Check the original question.', detailed: false, version: undefined };
  }
}

type Question = ReturnType<typeof question>[number];

function label(value: string, size: number) {
  const plain = value.replace(/\s+/g, ' ').replaceAll('<', '‹').replaceAll('>', '›').trim();
  const text = Array.from(plain);
  return escapeMarkdown(text.length > size ? text.slice(0, size).join('') + '…' : plain);
}

function panel(data: ForumItems<Question>, reader: Reader, requested: number): InteractionEditReplyOptions {
  const { guild } = reader;
  const page = pageOf(data.items, 3, requested);
  const lines = ['**Forum questions** · ' + data.items.length + ' waiting'];
  if (page.pages > 1) lines.push('-# Page ' + (page.index + 1) + ' of ' + page.pages);
  if (page.items.some(item => item.publisher)) lines.push('Use Answer for publisher questions. Replies are public and resume the task.');
  else if (page.items.length) lines.push('Use Answer where available or reply directly with `!clarify your answer`. Replies are public and resume the task.');
  else lines.push('No pending questions found in your active forum posts.');
  const links = page.items.map((item, i) => {
    const n = String(i + 1);
    lines.push('', '**' + n + ' · ' + label(item.name, 48) + '**', label(item.text, 150), '-# ' + item.kind + ' · <@' + item.author + '>');
    if (item.publisher) lines.push('-# Published by <@' + item.publisher + '>');
    return new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Open ' + n)
      .setURL('https://discord.com/channels/' + guild + '/' + item.post + '/' + item.id);
  });
  if (data.partial) lines.push('', 'Some posts could not be checked. Refresh to retry.');
  const answers = page.items.flatMap((item, i) => item.version ? [answerButton(reader, {
    kind: 'forumAnswer', publisher: item.publisher, post: item.post, question: item.id, version: item.version, bot: data.bot,
    memberVersion: data.memberVersion, number: i + 1, page: page.index
  }, item.detailed)] : []);
  return { content: lines.join('\n'), embeds: [], components: [...buttonRows(links, answers), ...questionNavigation(reader, 'forum', page)],
    allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds };
}

function inboxPage(input: PanelInput, prefix: string) {
  if (input.isChatInputCommand()) {
    if (input.options.getSubcommand() !== 'inbox') return undefined;
    const view = input.options.getString('view');
    return view === 'forum' || view === 'tasks' || view === 'plans' ? { view, page: 0 } : undefined;
  }
  if (!input.customId.startsWith(prefix)) return undefined;
  const match = /^(forum|fAnswered|fArchived|tasks|history|plans|pastPlans):(\d{1,9})$/.exec(input.customId.slice(prefix.length));
  if (!match) return undefined;
  if (!input.isButton() || !input.message.flags.has(MessageFlags.Ephemeral)) return null;
  return { view: match[1], page: Number(match[2]) };
}

function request(input: PanelInput, prefix: string) {
  const operator = prefix+'op:';
  if (!input.isChatInputCommand() && input.customId.startsWith(operator))
    {return {kind:'operator' as const,key:input.customId.slice(operator.length)};}
  const plan = planPage(input, prefix);
  if (plan !== undefined) return plan;
  const notes = notesPage(input, prefix);
  if (notes !== undefined) return notes;
  const find = findControl(input, prefix);
  if (find !== undefined) return find;
  const page = inboxPage(input, prefix);
  if (page !== undefined) return page && { kind: 'page' as const, ...page };
  const task = taskControl(input, prefix);
  if (task) return { kind: 'task' as const, task };
  const answer = answerControl(input, prefix);
  return answer ? { kind: 'answer' as const, answer } : undefined;
}

function location(input: PanelInput, board: BoardService | undefined, forum: string | undefined, store: Store) {
  const guild = input.guildId;
  const channel = input.channelId;
  if (!guild || !channel || !board || board.tasks.forum !== forum) return undefined;
  const exclude = (id: string) => !!store.byChannel(id) || !!board.inThread(id);
  return { board, guild, channel, exclude };
}

async function inboxList(input: PanelInput, reader: Reader, page: { view?: string; page: number }, questionOwners?: Reader['questionOwners']) {
  const questions = { ...reader, questionOwners };
  if (page.view === 'fAnswered' || page.view === 'fArchived') return questionHistory(input, questions, { tab: page.view, page: page.page });
  if (page.view !== 'forum') return tasksPanel(input, questions, page.page, page.view === 'history');
  const data = await loadItems(input, questions, (view, bot) => question(view, bot, questions));
  return panel(data, questions, page.page);
}

export async function interactInbox(input: PanelInput, board: BoardService | undefined,
  config: Pick<Config, 'boardForumId' | 'forumPlanPublishers' | 'forumQuestionOwners' | 'boardNotes'>, store: Store) {
  const forum = config.boardForumId;
  const owner = input.user.id;
  const prefix = 'dx:inbox:' + forum + ':' + owner + ':';
  if (isSelection(input)) {
    const site = location(input, board, forum, store);
    return openSelected(input,site && { ...site, owner, prefix, publishers:config.forumPlanPublishers, questionOwners:config.forumQuestionOwners },config);
  }
  const page = request(input, prefix);
  const site = location(input, board, forum, store);
  if (page === undefined) return interactDecisions(input, board?.decisions, forum);
  if (!site || page === null) {
    await input.reply({ content: unavailable, flags: MessageFlags.Ephemeral });
    return;
  }
  const reader = { ...site, owner, prefix };
  return respond(input,reader,page,config);
}

function respond(input:PanelInput,reader:Reader,page:NonNullable<ReturnType<typeof request>>,config:Parameters<typeof showInbox>[3]) {
  if (page.kind === 'find') return findDialog(input, reader);
  if (page.kind === 'answer') return interactAnswer(input, { ...reader, questionOwners: config.forumQuestionOwners }, page.answer);
  if (page.kind==='operator') return interactOperator(input,{...reader,questionOwners:config.forumQuestionOwners},page.key);
  if (page.kind === 'task') return interactTask(input, reader, page.task);
  return showInbox(input,reader,page,config);
}

async function openSelected(input: PanelInput, reader: Reader|undefined, config:Parameters<typeof showInbox>[3]) {
  try {
    if (!reader) throw new Error();
    const {page,reader:source} = selectedPlan(input,reader);
    if (page.manage?.action==='write'||page.add?.action==='write'||page.guide?.action==='write')
      {await access(source,source.selection,source.channel);}
    return showInbox(input,source,page,config);
  } catch {
    await input.reply({ content:unavailable,flags:MessageFlags.Ephemeral });
  }
}

type Page = Exclude<NonNullable<ReturnType<typeof request>>,{ kind:'task'|'answer'|'find'|'operator' }>;

function composePlan(input:PanelInput, plans:Reader, page:Extract<Page,{kind:'plan'}>) {
  if (page.manage?.action==='write') return composeControl(input,plans,page.manage.token);
  if (page.add?.action==='write') return composeTask(input,plans,page.add.token);
  if (page.guide?.action === 'write') return composeGuide(input,plans,page.guide.token);
  return undefined;
}

async function showInbox(input:PanelInput, reader:Reader, page:Page, config:Pick<Config,'forumPlanPublishers'|'forumQuestionOwners'|'boardNotes'>) {
  const plans = { ...reader, publishers:config.forumPlanPublishers, questionOwners:config.forumQuestionOwners };
  if (page.kind==='plan') {
    const dialog = composePlan(input,plans,page);
    if (dialog) return dialog;
  }
  await deferPanel(input);
  let response: InteractionEditReplyOptions;
  try {
    if (page.kind === 'plan') response = await planPanel(input,plans,page);
    else if (page.kind === 'notes') response = await notesPanel(input, reader, page.version, config.boardNotes);
    else if (page.kind === 'results') response = await questionHistory(input, plans, page);
    else if (page.view==='plans' || page.view==='pastPlans') response = await plansPanel(input,plans,page.page,page.view==='pastPlans');
    else response = await inboxList(input, reader, page, config.forumQuestionOwners);
  } catch {
    response = { content: unavailable, embeds: [], components: [], allowedMentions: { parse: [] } };
  }
  await input.editReply(response);
}
