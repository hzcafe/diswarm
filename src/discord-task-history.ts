import { threadIn, deferPanel } from './discord-board-interaction.js';
import { discordButton, entryDetail } from './components.js';
import { ActionRowBuilder, ButtonBuilder, type ButtonInteraction, type ChatInputCommandInteraction } from 'discord.js';
import { reactionDisplay } from './board-emoji.js';
import type { BoardService } from './board-service.js';
import { isBoardReply, type BoardHistoryEntry } from './board.js';
import { compact, inline } from './render.js';
import { correctionLink } from './discord-reply-corrections.js';

type EntryOf<K extends BoardHistoryEntry['type']> = BoardHistoryEntry & { type: K };
type Details = { [K in BoardHistoryEntry['type']]: (entry: EntryOf<K>) => string };

const replyDetail = (entry: EntryOf<'message.replied' | 'message.edited'>) => [
  entry.type === 'message.edited' && entry.revises ? 'Revision of #' + entry.revises : '',
  entry.text,
  ...(entry.files ?? []).map((file) => file.name + ' · SHA-256 ' + file.hash)
]
  .filter(Boolean)
  .join('\n');
const prerequisites = (entry: { needs: string[] }) => entry.needs.length ? 'Prerequisites ' + entry.needs.join(', ') : 'No prerequisites';
const lease = (entry: { until: number }) => 'Lease until ' + new Date(entry.until).toISOString();
const nothing = () => '';

const details: Details = {
  'message.replied': replyDetail,
  'message.edited': replyDetail,
  'message.posted': entry => entry.text,
  'message.deleted': entry => entry.source ? 'Message ' + entry.source.message : 'Reply #' + entry.revises + ' was withdrawn.',
  'message.labeled': entry => [
    'Entry #' + entry.entry,
    ...Object.entries(entry.changes).map(([k, v]) => (v === null ? 'Removed ' + k : k + '=' + v))
  ].join(' · '),
  'message.reacted': entry => (entry.change.on ? 'Added ' : 'Removed ') + reactionDisplay(entry.change.emoji) + ' on #' + entry.entry,
  'task.created': prerequisites,
  'task.needs_changed': prerequisites,
  'task.assigned': entry => entry.assignee ?? 'Shared pool',
  'task.blocked': entry => entry.question,
  'task.completed': entry => entry.result,
  'task.failed': entry => entry.reason,
  'task.canceled': entry => entry.reason,
  'task.renewed': lease,
  'task.claimed': lease,
  'task.reopened': entry => entry.state,
  'task.unblocked': entry => entry.state ?? '',
  'thread.linked': nothing,
  'thread.unlinked': nothing,
  'task.ready': nothing,
  'task.released': nothing,
  'task.expired': nothing,
};

function detailFor<K extends BoardHistoryEntry['type']>(type: K, entry: EntryOf<K>): string {
  return details[type](entry);
}

export function historyDetail(entry: BoardHistoryEntry): string {
  return detailFor(entry.type, entry);
}

type HistoryInput = ChatInputCommandInteraction | ButtonInteraction;
type HistoryPage = Awaited<ReturnType<BoardService['postHistory']>>;

function historyRequest(input: HistoryInput) {
  const [, , id, boundary, cursor] = input.isButton() ? input.customId.split(':') : [];
  if (input.isButton() && (!id || !boundary || !cursor)) throw new Error('Open task history again.');
  return { id, boundary, cursor, selected: selectedEntry(input) };
}

function selectedEntry(input: HistoryInput) {
  const selected = input.isChatInputCommand() ? input.options.getInteger('entry') : null;
  if (selected !== null && (!Number.isSafeInteger(selected) || selected < 1 || selected >= Number.MAX_SAFE_INTEGER))
    {throw new Error('Supply a recorded entry number from this post.');}
  return selected;
}

function startAt(selected: number | null, cursor?: string) {
  if (selected !== null) return selected + 1;
  return cursor ? Number(cursor) : undefined;
}

async function showEntry(input: HistoryInput, board: BoardService, { page, channel, selected }: { page: HistoryPage; channel: string; selected: number }) {
  const entry = page.entries[0];
  if (entry?.seq !== selected) throw new Error('That entry is unavailable in this task post.');
  const header = `**Entry #${selected}** · ${entry.type} · ${inline(entry.actor)} · <t:${Math.floor(entry.at / 1000)}:f>`;
  await input.editReply({
    ...entryDetail(header, historyDetail(entry), 'entry', selected),
    components: entry.actor==='discord:'+input.user.id && isBoardReply(entry)
      ? await correctionLink(board,input.user.id,{task:page.id,entry:entry.revises ?? selected,channel,boundary:page.boundary},selected)
      : [],
    allowedMentions: { parse: [] }
  });
}

function historyLine(entry: BoardHistoryEntry) {
  const label = entry.type.replace(/^(?:task|message|thread)\./, '').replaceAll('_', ' ');
  const detail = historyDetail(entry);
  return (
    '#' +
    entry.seq +
    ' · ' +
    label +
    ' · ' +
    inline(compact(entry.actor, 48)) +
    ' · <t:' +
    Math.floor(entry.at / 1000) +
    ':R>' +
    (detail ? '\n' + inline(compact(detail.replace(/\s+/g, ' '), 115)) : '')
  );
}

async function showPage(input: HistoryInput, page: HistoryPage, cursor?: string) {
  const rows = page.entries.map(historyLine);
  const nav = new ActionRowBuilder<ButtonBuilder>();
  const go = (label: string, before: number) =>
    discordButton(['dx', 'history', page.id, page.boundary, before].join(':'), label);
  const oldest = page.entries.at(-1);
  if (page.older && oldest) nav.addComponents(go('Older', oldest.seq));
  if (cursor && Number(cursor) !== Number.MAX_SAFE_INTEGER) nav.addComponents(go('Latest', Number.MAX_SAFE_INTEGER));
  await input.editReply({
    content: '**Task history**\n' + (rows.join('\n') || 'No entries on this page.'),
    components: nav.components.length ? [nav] : [],
    allowedMentions: { parse: [] }
  });
}

export async function interactTaskHistory(
  input: HistoryInput,
  board: BoardService | undefined,
  forum?: string
) {
  await deferPanel(input);
  try {
    const channel = input.channelId;
    if (!board || !channel || !threadIn(input.channel, forum))
      {throw new Error('Open history in a task post.');}
    const { id, boundary, cursor, selected } = historyRequest(input);
    const page = await board.postHistory({ member: input.user.id, channel, id, boundary, before: startAt(selected, cursor) });
    if (selected !== null) await showEntry(input, board, { page, channel, selected });
    else await showPage(input, page, cursor);
  } catch (error) {
    await input.editReply({ content: error instanceof Error ? error.message : String(error), components: [], allowedMentions: { parse: [] } });
  }
}
