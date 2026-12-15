import { ButtonBuilder, ButtonStyle, MessageFlags, type InteractionEditReplyOptions } from 'discord.js';
import { buttonRows, discordButton, displayText, pageButtons } from './components.js';
import type { PanelInput } from './discord-board-interaction.js';
import { link, loadItems, questionOwner, type Reader } from './discord-forum-inbox.js';
import type { RecordView } from './forum-agent.js';
import { decisions } from './forum-question.js';
import { pageOf } from './pagination.js';

type Tab = 'forum' | 'fAnswered' | 'fArchived';
const labels = { forum: 'Forum questions', fAnswered: 'Answered', fArchived: 'Archived questions' };

export function questionNavigation({ prefix }: Reader, tab: Tab, page: { index: number; more: boolean }) {
  const go = (label: string, index: number) => discordButton(prefix + tab + ':' + index, label);
  const paging = [...pageButtons(page.index, page.more, go), go('Refresh', page.index)];
  const tabs = Object.entries(labels).flatMap(([key, label]) => key === tab ? [] : [discordButton(prefix + key + ':0', label)]);
  return buttonRows(paging, [...tabs, discordButton(prefix + 'tasks:0', 'Forum tasks'), discordButton(prefix + 'resume', 'Private Inbox')]);
}

function records(reader: Reader, view: RecordView, bot: string, answered: boolean) {
  const { thread, task, messages } = view;
  if (!questionOwner(reader, view, bot) || messages[0]?.webhook_id) return [];
  const archived = !!thread.thread_metadata?.archived;
  if (!answered && (!archived || task.state !== 'blocked' || !task.questionId)) return [];
  return (decisions(view).decisions ?? []).flatMap(item => {
    if (answered ? !item.answer : !item.pending) return [];
    return [{
      post: thread.id, title: thread.name, archived, id: item.answer?.id ?? item.id, question: item.id,
      asker: item.author, text: item.question ?? 'Evidence changed or unavailable.', answer: item.answer
    }];
  });
}

function destination(reader: Reader, post: string, id: string, title: string) {
  return new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(link(reader, { post }, id)).setLabel(title);
}

export async function questionHistory(input: PanelInput, reader: Reader, tab: Exclude<Tab, 'forum'>, requested: number): Promise<InteractionEditReplyOptions> {
  const answered = tab === 'fAnswered';
  const data = await loadItems(input, reader, (view, bot) => records(reader, view, bot, answered), answered ? 'all' : 'archived');
  const page = pageOf(data.items, 3, requested);
  const lines = [answered ? '**Forum questions** · ' + data.items.length + ' answered' : '**Archived questions** · ' + data.items.length + ' waiting'];
  if (page.pages > 1) lines.push('-# Page ' + (page.index + 1) + ' of ' + page.pages);
  if (!page.items.length) lines.push('No matching questions found.');
  else if (!answered) lines.push('Reopen the post in Discord, then return to Forum questions to answer.');
  const links = page.items.map((item, i) => {
    const n = i + 1;
    const { answer } = item;
    lines.push('', '**' + n + ' · ' + displayText(item.title, 60) + '**' + (answered && item.archived ? ' · Archived' : ''),
      '<@' + item.asker + '> · ' + displayText(item.text, 140));
    const buttons = [destination(reader, item.post, item.question, 'Question ' + n)];
    if (answer) {
      const member = answer.member ?? answer.creator;
      const via = member === answer.author ? '' : ' via <@' + answer.author + '>';
      lines.push('↳ <@' + member + '>' + via + ' · ' + displayText(answer.text, 200));
      buttons.push(destination(reader, item.post, answer.id, 'Reply ' + n));
    }
    return buttons;
  });
  if (data.partial) lines.push('', 'Some posts could not be checked. Refresh to retry.');
  return { content: lines.join('\n'), embeds: [], components: [...buttonRows(...links), ...questionNavigation(reader, tab, page)],
    allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds };
}
