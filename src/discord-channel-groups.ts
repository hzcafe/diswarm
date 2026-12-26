import { escapeMarkdown } from 'discord.js';
import { pageOf } from './pagination.js';
import { pageButtons } from './components.js';
import { StaleChannelLayout, type LayoutChange } from './board-channel-groups.js';
import type { BoardSpaces } from './board-spaces.js';
import { button, buttonsFor, row, choiceMenu, panelValue, type Rows } from './discord-space-controls.js';
import type { SpacePanel } from './discord-spaces.js';
import { compact, countLabel } from './render.js';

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
type Choice = { id: string; label: string };
type HomeChoice = Choice & { section: string; heading?: true };
const pageSize = 10;
const groupIdOf = ({ panel }: Context) => {
  if (!panel.groupId) throw new StaleChannelLayout();
  return panel.groupId;
};
const pathOf = ({ panel }: Context) => panelValue(panel.path, 'This Board or channel is unavailable.');
const changes = new Map(Object.entries<(context: Context) => LayoutChange>({
  'nav-hide-archived': () => ({ action: 'archive-filter', hide: true }),
  'nav-show-archived': () => ({ action: 'archive-filter', hide: false }),
  'submit-nav-create': ({ name }) => ({ action: 'create', name }),
  'submit-nav-rename': ctx => ({ action: 'rename', group: groupIdOf(ctx), name: ctx.name }),
  'nav-delete': ctx => ({ action: 'remove', group: groupIdOf(ctx) }),
  'nav-expand': ctx => ({ action: 'collapse', group: groupIdOf(ctx), collapsed: false }),
  'nav-collapse': ctx => ({ action: 'collapse', group: groupIdOf(ctx), collapsed: true }),
  'nav-group-up': ctx => ({ action: 'move-group', group: groupIdOf(ctx), direction: -1 }),
  'nav-group-down': ctx => ({ action: 'move-group', group: groupIdOf(ctx), direction: 1 }),
  'nav-assign': ctx => ({ action: 'assign', path: pathOf(ctx), destination: panelValue(ctx.item, 'Reopen the destination group.') }),
  'nav-ungroup': ctx => ({ action: 'assign', path: pathOf(ctx), destination: null }),
  'nav-channel-up': ctx => ({ action: 'move-channel', path: pathOf(ctx), direction: -1 }),
  'nav-channel-down': ctx => ({ action: 'move-channel', path: pathOf(ctx), direction: 1 })
}));

function layoutEdit(context: Context) {
  const change = changes.get(context.action);
  if (!change) return;
  const version = context.panel.layoutVersion;
  if (version === undefined) throw new Error('Reopen My channels to change your layout.');
  return { change: change(context), request: context.request, version };
}

export async function personalChannelPanel(context: Context) {
  const { spaces, member, board, heading, action, panel, item, save } = context;
  const layout = await spaces.channelLayout(
    member,
    board,
    layoutEdit(context),
    action === 'nav-home-page' ? panel.page : undefined
  );
  const homeView = ['nav-home', 'submit-nav-create', 'nav-delete', 'nav-home-page'].includes(action);
  const groupId = homeView ? undefined : action === 'nav-pick'
    ? (item?.startsWith('g:') ? item.slice(2) : undefined) : panel.groupId;
  const path = homeView ? undefined : panel.path;
  const group = layout.groups.find((g) => g.id === groupId);
  if (groupId && !group) throw new StaleChannelLayout();
  const archived = new Set(layout.archived);
  const channelLabel = (path: string) => (archived.has(path) ? 'Archived · ' : '') + path;
  const state = { groupId, path, layoutVersion: layout.version };
    const token = save(state);
  const home = button('My channels', 'nav-home', token);
  const rows: Rows = [];
  const paged = <T extends Choice>(items: T[], placeholder: string, pick: string, pageAction: string,
    preferred = action === pageAction ? panel.page ?? 0 : 0) => {
    const { index: page, pages, items: choices, more } = pageOf(items, pageSize, preferred);
    if (choices.length) rows.push(...choiceMenu(placeholder, pick, choices, state, save).rows);
    const buttons = pageButtons(page, more, (label, target) => button(label, pageAction, save({ ...state, page: target })));
    if (buttons.length) rows.push(row(...buttons));
    return { choices, suffix: pages > 1 ? ' · Page ' + (page + 1) + '/' + pages : '' };
  };
  if (path) {
    const current = layout.groups.find((g) => g.channels.includes(path));
    const siblings = current?.channels ?? layout.ungrouped;
      const index = siblings.indexOf(path);
    if (index < 0) throw new Error('This Board or channel is unavailable.');
    const { suffix } = paged(
      layout.groups.filter((g) => g !== current).map((g) => ({ id: g.id, label: g.name })),
      'Move to group',
      'nav-assign',
      'nav-dest-page'
    );
    const order = buttonsFor(token, ['Move up', 'nav-channel-up', index > 0],
      ['Move down', 'nav-channel-down', index + 1 < siblings.length], ['Ungroup', 'nav-ungroup', !!current]);
    if (order.length) rows.push(row(...order));
    rows.push(row(home, button('Open channel', 'latest', token)));
    const groupName = current ? 'Group · ' + escapeMarkdown(current.name) : 'Ungrouped';
    return { content: heading + ' · Organize `' + compact(path, 300) + '`\n' + groupName +
      ' · ' + (index + 1) + '/' + siblings.length + suffix, rows };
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
    const editing = buttonsFor(token, [group.collapsed ? 'Expand' : 'Collapse', group.collapsed ? 'nav-expand' : 'nav-collapse'],
      ['Rename', 'nav-rename'], ['Remove', 'nav-remove'],
      ['Move up', 'nav-group-up', index > 0], ['Move down', 'nav-group-down', index + 1 < layout.groups.length]);
    rows.push(row(...editing), row(home));
    return { content: title + ' · ' + countLabel(group.channels.length, 'channel') +
      (group.collapsed ? ' · Collapsed' : '') + suffix, rows };
  }
  const choices: HomeChoice[] = [];
  for (const g of layout.groups) {
    choices.push({ id: 'g:' + g.id, section: g.name, heading: true, label: (g.collapsed ? '▸ ' : '▾ ') + g.name + ' (' + g.channels.length + ')' });
    if (!g.collapsed) for (const p of g.channels) choices.push({ id: 'c:' + p, label: '# ' + channelLabel(p), section: g.name });
  }
  for (const p of layout.ungrouped) choices.push({ id: 'c:' + p, label: '# ' + channelLabel(p), section: 'Ungrouped' });
  const preferred = action === 'submit-nav-create'
    ? Math.floor(choices.findLastIndex(choice => choice.heading) / pageSize) : layout.homePage;
  const page = paged(choices, 'Open a group or channel', 'nav-pick', 'nav-home-page', preferred);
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
    if (!choice.heading && choice.section !== section)
      {lines.push('**' + compact(escapeMarkdown(choice.section), 90) + '**');}
    lines.push(compact(escapeMarkdown(choice.label), 130));
    section = choice.section;
  }
  return {
    content: heading + ' · My channels' + page.suffix + '\n' + (lines.join('\n') || 'No readable channels.'),
    rows
  };
}
