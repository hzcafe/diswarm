import { ButtonBuilder, ButtonStyle, MessageFlags, type ChatInputCommandInteraction, type InteractionEditReplyOptions } from 'discord.js';
import { buttonRows, discordButton, displayText, pageButtons, textInput, textModal } from './components.js';
import type { PanelInput } from './discord-board-interaction.js';
import { link, loadItems, questionOwner, type Reader } from './discord-forum-inbox.js';
import type { RecordView } from './forum-agent.js';
import { decisionQuery, matchesDecision, plainText, planDecisions, questionRows } from './forum-decisions.js';
import { pageOf } from './pagination.js';

type Tab = 'forum' | 'fAnswered' | 'fArchived';
type History = { tab: Exclude<Tab, 'forum'>; page: number; token?: string; text?: string };
type Question = ReturnType<typeof questionRows>[number];
const labels = { forum: 'Forum questions', fAnswered: 'Answered', fArchived: 'Archived questions' };

function findAction(input: Exclude<PanelInput, ChatInputCommandInteraction>, id: string, match: RegExpExecArray | null) {
  if (!input.message?.flags.has(MessageFlags.Ephemeral)) return null;
  const results = { kind: 'results', tab: 'fAnswered' } as const;
  if (id === 'fQuery') {
    if (!input.isModalSubmit() || !input.isFromMessage()) return null;
    return { ...results, page: 0, text: input.fields.getTextInputValue('text') };
  }
  if (!input.isButton()) return null;
  return match ? { ...results, token: match[1], page: Number(match[2]) } : { kind: 'find' as const };
}

export function findControl(input: PanelInput, prefix: string) {
  if (input.isChatInputCommand() || !input.customId.startsWith(prefix)) return undefined;
  const id = input.customId.slice(prefix.length);
  const match = /^fS:([\da-f-]{36}):(\d{1,9})$/.exec(id);
  if (match || id === 'fFind' || id === 'fQuery') return findAction(input, id, match);
  return undefined;
}

export async function findDialog(input: PanelInput, reader: Reader) {
  if (input.isButton()) {await input.showModal(textModal(reader.prefix + 'fQuery', 'Find an accepted answer',
    textInput('text', 'Post title, question or answer', 120)));}
}

export function questionNavigation({ prefix }: Reader, tab: Tab, page: { index: number; more: boolean }, token?: string) {
  const key = token ? 'fS:' + token : tab;
  const go = (label: string, index: number) => discordButton(prefix + key + ':' + index, label);
  const paging = [...pageButtons(page.index, page.more, go), go('Refresh', page.index), discordButton(prefix + 'fFind', 'Find answer')];
  if (token) paging.push(discordButton(prefix + 'fAnswered:0', 'Clear search'));
  const tabs = Object.entries(labels).flatMap(([id, label]) => id === tab ? [] : [discordButton(prefix + id + ':0', label)]);
  return buttonRows(paging, [...tabs, discordButton(prefix + 'tasks:0', 'Forum tasks'), discordButton(prefix + 'resume', 'Private Inbox')]);
}

function records(reader: Reader, view: RecordView, bot: string, tab: Tab) {
  if (!questionOwner(reader, view, bot)) return [];
  if (tab === 'fAnswered') return questionRows(view).filter(item => item.answer);
  if (!view.thread.thread_metadata?.archived || view.task.state !== 'blocked' || !view.task.questionId) return [];
  return questionRows(view).filter(item => item.pending);
}

function destination(reader: Reader, post: string, id: string, title: string) {
  return new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(link(reader, { post }, id)).setLabel(title);
}

function excerpt(text: string, size: number, query?: string) {
  if (!query) return displayText(text, size);
  const plain = plainText(text);
  const index = plain.toLowerCase().indexOf(query.toLowerCase());
  const start = index - Math.min(20, Math.floor(size / 4));
  if (start <= 0 || displayText(plain, size + 1).length <= size) return displayText(plain, size);
  return '…' + displayText(plain.slice(start), size - 1);
}

function entry(reader: Reader, item: Question, n: number | string, query?: string) {
  const lines = ['**' + n + ' · ' + excerpt(item.title, 60, query) + '**' + (item.answer && item.archived ? ' · Archived' : ''),
    '<@' + item.asker + '> · ' + excerpt(item.text ?? 'Evidence changed or unavailable.', 140, query)];
  const buttons = [destination(reader, item.post, item.question, 'Question ' + n)];
  const { answer } = item;
  if (answer) {
    const member = answer.member ?? answer.creator;
    const via = member === answer.author ? '' : ' via <@' + answer.author + '>';
    lines.push('↳ <@' + member + '>' + via + ' · ' + excerpt(answer.text, 200, query));
    buttons.push(destination(reader, item.post, answer.id, 'Reply ' + n));
  }
  return { lines, buttons };
}

export function planHistory(reader: Reader, views: RecordView[], bot: string, index: number): InteractionEditReplyOptions {
  const answers = planDecisions(views, view => questionOwner(reader, view, bot));
  const page = pageOf(answers, 3, index);
  const lines = ['**Plan decisions** · ' + answers.length + ' answered · Newest first'];
  if (!answers.length) lines.push('No answers in your Inbox for this plan.');
  if (page.pages > 1) lines.push('-# Page ' + (page.index + 1) + ' of ' + page.pages);
  const links = page.items.map((item, i) => {
    const row = entry(reader, item, (i + 1) + ' · Task ' + item.number);
    lines.push('', ...row.lines);
    return row.buttons;
  });
  const id = reader.prefix + 'plan:' + reader.channel + ':';
  const go = (label: string, target: number) => discordButton(id + '5:' + target, label);
  const actions = pageButtons(page.index, page.more, go);
  actions.push(go('Refresh', page.index), discordButton(id + '0:0', 'All tasks'),
    discordButton((reader.selection?.inbox ?? reader.prefix) + 'forum:0', 'Forum questions'));
  return { content: lines.join('\n').toWellFormed(), embeds: [], components: buttonRows(...links, actions),
    allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds };
}

function search(reader: Reader, request: History) {
  if (request.text !== undefined) return { query: decisionQuery(request.text) };
  if (!request.token) return {};
  const { board, owner, channel } = reader;
  const saved = board.browser.load(owner, channel, request.token, 'Search again.', 'forumSearch');
  if (board.memberAccess.status(owner).version !== saved.memberVersion) throw new Error('Search again.');
  return { query: saved.query, bot: saved.bot };
}

async function historyPage(input: PanelInput, reader: Reader, request: History) {
  const { query, bot } = search(reader, request);
  const { tab } = request;
  const answered = tab === 'fAnswered';
  const data = await loadItems(input, reader, (view, me) => {
    const rows = records(reader, view, me, tab);
    return query ? rows.filter(item => matchesDecision(item, query)) : rows;
  }, answered ? 'all' : 'archived');
  if (bot && data.bot !== bot) throw new Error('Search again.');
  const token = request.token ?? (query ? reader.board.browser.save(reader.owner, reader.channel,
    { kind: 'forumSearch', query, memberVersion: data.memberVersion, bot: data.bot }) : undefined);
  return { answered, query, token, page: pageOf(data.items, 3, request.page), partial: data.partial, count: data.items.length };
}

export async function questionHistory(input: PanelInput, reader: Reader, request: History): Promise<InteractionEditReplyOptions> {
  if (request.text !== undefined && !request.text.trim()) {
    return { content: 'Enter a post title, question or answer.', embeds: [], allowedMentions: { parse: [] },
      components: questionNavigation(reader, 'fAnswered', { index: 0, more: false }) };
  }
  const { answered, query, token, page, partial, count } = await historyPage(input, reader, request);
  const lines = [answered ? '**Forum questions** · ' + count + ' answered' : '**Archived questions** · ' + count + ' waiting'];
  if (query) lines.push('Matching **' + displayText(query, 120) + '**');
  if (page.pages > 1) lines.push('-# Page ' + (page.index + 1) + ' of ' + page.pages);
  if (!page.items.length) lines.push('No matching questions found.');
  else if (!answered) lines.push('Reopen the post in Discord, then return to Forum questions to answer.');
  const links = page.items.map((item, i) => {
    const row = entry(reader, item, i + 1, query);
    lines.push('', ...row.lines);
    return row.buttons;
  });
  if (partial) lines.push('', 'Some posts could not be checked. Refresh to retry.');
  return { content: lines.join('\n'), embeds: [], components: [...buttonRows(...links), ...questionNavigation(reader, request.tab, page, token)],
    allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds };
}
