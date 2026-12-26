import { pageOf } from './pagination.js';
import { pageButtons } from './components.js';
import { button, row, choiceMenu, channelLabel, type Rows } from './discord-space-controls.js';
import { type ButtonBuilder, escapeMarkdown } from 'discord.js';
import type { BoardSpaces } from './board-spaces.js';
import { compact, countLabel, textPages } from './render.js';
import { buttonGroups, referenceLabel } from './discord-spaces-tables.js';
import type { ChannelContext } from './discord-spaces-channel.js';

type SpaceMessage = Awaited<ReturnType<BoardSpaces['message']>>;
type MessageToken = (page?: number, filePage?: number) => string;

async function messageButtons(c: ChannelContext, m: SpaceMessage, messageToken: MessageToken): Promise<ButtonBuilder[]> {
  const { panel, saveChannel } = c;
  const buttons = [button('Channel','latest',c.nav),c.sourceButton(c.nav)];
  const imported = 'history' in m;
  if (!imported) {
    const current=messageToken();
    buttons.push(button('Thread unread','unread',current),button('Schedules','schedules',current));
  }
  else if (m.replyTo)
    {buttons.push(button('Parent message', 'message-page', saveChannel({ message: m.replyTo })));}
  const [firstLink, secondLink] = m.references.items;
  if (firstLink) {
    const token = saveChannel({ message: m.id, page: panel.page, filePage: panel.filePage,
      reference: secondLink ? undefined : firstLink.key });
    buttons.push(secondLink ? button('Links in message', 'references', token)
      : button(compact('Open ' + referenceLabel(firstLink), 80), 'open-reference', token));
  }
  if (m.id !== 'hdoc') {
    buttons.push(button('Open thread', 'thread-page', messageToken()));
    if (!imported && c.canPost) buttons.unshift(await c.composeButton(m.id));
  }
  return buttons;
}

function fileControls(c: ChannelContext, m: SpaceMessage, messageToken: MessageToken) {
  const files = pageOf<{ id: string; name: string }>(m.attachments, 25, c.action === 'message-page' ? c.panel.filePage ?? 0 : 0);
  const rows = choiceMenu('Download a file', 'file', files.items.map(f => ({ id: f.id, label: f.name })),
    { state: { message: m.id }, save: c.saveChannel }).rows;
  const browse = pageButtons(files.index, files.more, (direction, filePage) =>
    button(direction === 'Previous' ? 'Previous files' : 'More files', 'message-page', messageToken(c.panel.page, filePage)));
  return { rows, browse };
}

function messageDetail(m: SpaceMessage) {
  const detail = [m.author, 'Message ' + m.id];
  if ('history' in m) {
    detail.push('<t:' + Math.floor(m.createdAt) + ':d>');
    if (m.editedAt !== null) detail.push('edited');
    if (m.reactions.length) detail.push(countLabel(m.reactions.length, 'reaction'));
  }
  if (m.schedule) detail.push(`scheduled ${m.schedule.id} · send ${m.schedule.n + 1}`);
  const labels = 'labels' in m ? Object.entries(m.labels).map(([k, v]) => k + '=' + v) : [];
  return detail.join(' · ') + (labels.length ? '\n-# ' + compact(escapeMarkdown(labels.join(' · ')), 480) : '');
}

export async function showMessagePage(c: ChannelContext, message: string) {
  const { panel, saveChannel } = c;
  const m = c.opened?.kind === 'message' ? c.opened.message : await c.spaces.message({ reader: c.reader, name: c.name, path: c.path, id: message });
  const messageToken: MessageToken = (page, filePage) => saveChannel({ message: m.id, page, filePage });
  const groups = buttonGroups(await messageButtons(c, m, messageToken));
  const controls: Rows = [];
  if (m.blocks.length)
    {groups.push([button('Structured data (' + m.blocks.length + ')', 'blocks', messageToken())]);}
  if (m.attachments.length) {
    const files = fileControls(c, m, messageToken);
    controls.push(...files.rows);
    if (files.browse.length) groups.push(files.browse);
  }
  // A native post can contain 10,000 characters. Keep Discord's combined embed text below 6,000.
  const pages = textPages(m.text, 3800);
  const text = pageOf(pages, 1, panel.page ?? 0);
  const browse = pageButtons(text.index, text.more, (_, page) =>
    button('Page ' + (page + 1), 'message-page', messageToken(page, panel.filePage)));
  if (browse.length) groups.push(browse);
  const layout = controls.length + groups.length > 5 ? buttonGroups(groups.flat()) : groups;
  controls.push(...layout.map(group => row(...group)));
  await c.showMessages(
    channelLabel(c.path) + '\n' + messageDetail(m),
    controls,
    [{ ...m, text: text.items[0] || '(file attachment)' }]
  );
}
