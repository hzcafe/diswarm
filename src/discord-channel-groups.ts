import { escapeMarkdown } from 'discord.js';
import { StaleChannelLayout, type LayoutChange } from './board-channel-groups.js';
import type { BoardSpaces } from './board-spaces.js';
import { button, row, select, type Rows } from './discord-space-controls.js';
import type { SpacePanel } from './discord-spaces.js';
import { compact } from './render.js';

type Context = {
  spaces: BoardSpaces;
  member: string;
  board: string;
  heading: string;
  action: string;
  panel: SpacePanel;
  item?: string;
  request: string;
  name: string;
  save: (state: Partial<SpacePanel>) => string;
};
type Choice = { id: string; label: string; section?: string };
const pageSize = 10;

export async function personalChannelPanel({
  spaces,
  member,
  board,
  heading,
  action,
  panel,
  item,
  request,
  name,
  save
}: Context) {
  let groupId = panel.groupId,
    path = panel.path;
  if (action === 'nav-pick') groupId = item?.startsWith('g:') ? item.slice(2) : undefined;
  let change: LayoutChange | undefined;
  switch (action) {
    case 'nav-hide-archived':
    case 'nav-show-archived':
      change = { action:'archive-filter', hide:action === 'nav-hide-archived' };
      break;
    case 'submit-nav-create':
      change = { action: 'create', name };
      break;
    case 'submit-nav-rename':
      change = { action: 'rename', group: groupId!, name };
      break;
    case 'nav-delete':
      change = { action: 'remove', group: groupId! };
      break;
    case 'nav-expand':
    case 'nav-collapse':
      change = { action: 'collapse', group: groupId!, collapsed: action === 'nav-collapse' };
      break;
    case 'nav-group-up':
    case 'nav-group-down':
      change = { action: 'move-group', group: groupId!, direction: action === 'nav-group-up' ? -1 : 1 };
      break;
    case 'nav-assign':
      change = { action: 'assign', path: path!, destination: item! };
      break;
    case 'nav-ungroup':
      change = { action: 'assign', path: path!, destination: null };
      break;
    case 'nav-channel-up':
    case 'nav-channel-down':
      change = { action: 'move-channel', path: path!, direction: action === 'nav-channel-up' ? -1 : 1 };
      break;
  }
  if (change && panel.layoutVersion === undefined) throw Error('Reopen My channels to change your layout.');
  const layout = await spaces.channelLayout(
    member,
    board,
    change && { change, request, version: panel.layoutVersion! },
    action === 'nav-home-page' ? panel.page : undefined
  );
  if (['nav-home', 'submit-nav-create', 'nav-delete', 'nav-home-page'].includes(action)) {
    groupId = undefined;
    path = undefined;
  }
  const group = layout.groups.find((g) => g.id === groupId);
  if (groupId && !group) throw new StaleChannelLayout();
  const archived = new Set(layout.archived);
  const channelLabel = (path: string) => (archived.has(path) ? 'Archived · ' : '') + path;
  const state = { groupId, path, layoutVersion: layout.version },
    token = save(state);
  const home = button('My channels', 'nav-home', token);
  const rows: Rows = [];
  const paged = (items: Choice[], placeholder: string, pick: string, pageAction: string) => {
    const pages = Math.max(1, Math.ceil(items.length / pageSize));
    let preferred = action === pageAction ? (panel.page ?? 0) : 0;
    if (pageAction === 'nav-home-page') {
      preferred = layout.homePage;
      if (action === 'submit-nav-create') {
        const created = layout.groups.at(-1)!;
        preferred = Math.floor(items.findIndex((choice) => choice.id === 'g:' + created.id) / pageSize);
      }
    }
    const page = Math.max(0, Math.min(preferred, pages - 1));
    const choices = items.slice(pageSize * page, pageSize * (page + 1));
    if (choices.length)
      rows.push(
        select(
          placeholder,
          pick,
          save({ ...state, choices: choices.map((c) => c.id) }),
          choices.map((c) => c.label)
        )
      );
    const buttons = [];
    if (page) buttons.push(button('Previous', pageAction, save({ ...state, page: page - 1 })));
    if (page + 1 < pages) buttons.push(button('Next', pageAction, save({ ...state, page: page + 1 })));
    if (buttons.length) rows.push(row(...buttons));
    return { choices, suffix: pages > 1 ? ' · Page ' + (page + 1) + '/' + pages : '' };
  };
  if (path) {
    const current = layout.groups.find((g) => g.channels.includes(path));
    const siblings = current?.channels ?? layout.ungrouped,
      index = siblings.indexOf(path);
    if (index < 0) throw Error('This Board or channel is unavailable.');
    const { suffix } = paged(
      layout.groups.filter((g) => g !== current).map((g) => ({ id: g.id, label: g.name })),
      'Move to group',
      'nav-assign',
      'nav-dest-page'
    );
    const order = [];
    if (index > 0) order.push(button('Move up', 'nav-channel-up', token));
    if (index + 1 < siblings.length) order.push(button('Move down', 'nav-channel-down', token));
    if (current) order.push(button('Ungroup', 'nav-ungroup', token));
    if (order.length) rows.push(row(...order));
    rows.push(row(home, button('Open channel', 'latest', token)));
    return {
      content:
        heading +
        ' · Organize `' +
        compact(path, 300) +
        '`\n' +
        (current ? 'Group · ' + escapeMarkdown(current.name) : 'Ungrouped') +
        ' · ' +
        (index + 1) +
        '/' +
        siblings.length +
        suffix,
      rows
    };
  }
  if (group) {
    const title = heading + ' · ' + escapeMarkdown(group.name);
    if (action === 'nav-remove') {
      rows.push(row(button('Remove group', 'nav-delete', token), button('Back', 'nav-group', token)));
      return { content: title + '\nRemove this personal group? Its channels will appear under Ungrouped.', rows };
    }
    const channels = group.collapsed ? [] : group.channels.map((p) => ({ id: 'c:' + p, label: channelLabel(p) }));
    const { suffix } = paged(channels, 'Open a channel', 'nav-pick', 'nav-group-page');
    const index = layout.groups.indexOf(group);
    const editing = [
      button(group.collapsed ? 'Expand' : 'Collapse', group.collapsed ? 'nav-expand' : 'nav-collapse', token),
      button('Rename', 'nav-rename', token),
      button('Remove', 'nav-remove', token)
    ];
    if (index > 0) editing.push(button('Move up', 'nav-group-up', token));
    if (index + 1 < layout.groups.length) editing.push(button('Move down', 'nav-group-down', token));
    rows.push(row(...editing), row(home));
    return {
      content:
        title +
        ' · ' +
        group.channels.length +
        (group.channels.length === 1 ? ' channel' : ' channels') +
        (group.collapsed ? ' · Collapsed' : '') +
        suffix,
      rows
    };
  }
  const choices: Choice[] = [];
  for (const g of layout.groups) {
    choices.push({ id: 'g:' + g.id, label: (g.collapsed ? '▸ ' : '▾ ') + g.name + ' (' + g.channels.length + ')' });
    if (!g.collapsed) for (const p of g.channels) choices.push({ id: 'c:' + p, label: '# ' + channelLabel(p), section: g.name });
  }
  for (const p of layout.ungrouped) choices.push({ id: 'c:' + p, label: '# ' + channelLabel(p), section: 'Ungrouped' });
  const page = paged(choices, 'Open a group or channel', 'nav-pick', 'nav-home-page');
  rows.push(
    row(
      button('New group', 'nav-create', token),
      button('All channels', 'channels', token),
      button(layout.hideArchived?'Show archived':'Hide archived', layout.hideArchived?'nav-show-archived':'nav-hide-archived',token),
      button('Refresh', 'nav-home', token)
    )
  );
  const lines: string[] = [];
  let section: string | undefined;
  for (const choice of page.choices) {
    if (choice.section !== undefined && choice.section !== section)
      lines.push('**' + compact(escapeMarkdown(choice.section), 90) + '**');
    lines.push(compact(escapeMarkdown(choice.label), 130));
    section = choice.id.startsWith('g:') ? layout.groups.find((g) => 'g:' + g.id === choice.id)?.name : choice.section;
  }
  return {
    content: heading + ' · My channels' + page.suffix + '\n' + (lines.join('\n') || 'No readable channels.'),
    rows
  };
}
