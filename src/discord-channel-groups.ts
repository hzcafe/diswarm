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
  if (!change) return undefined;
  const version = context.panel.layoutVersion;
  if (version === undefined) throw new Error('Reopen My channels to change your layout.');
  return { change: change(context), request: context.request, version };
}

type Layout = Awaited<ReturnType<BoardSpaces['channelLayout']>>;
type Group = Layout['groups'][number];
type State = { groupId: string | undefined; path: string | undefined; layoutVersion: Layout['version'] };
interface View { context: Context; layout: Layout; state: State; token: string; rows: Rows; home: ReturnType<typeof button>; label: (path: string) => string }
interface Paging { placeholder: string; pick: string; pageAction: string; preferred?: number }

function paged<T extends Choice>({ context, state, rows }: View, items: T[], { placeholder, pick, pageAction, preferred }: Paging) {
  const { action, panel, save } = context;
  const start = preferred ?? (action === pageAction ? panel.page ?? 0 : 0);
  const { index: page, pages, items: choices, more } = pageOf(items, pageSize, start);
  if (choices.length) rows.push(...choiceMenu(placeholder, pick, choices, { state, save }).rows);
  const buttons = pageButtons(page, more, (label, target) => button(label, pageAction, save({ ...state, page: target })));
  if (buttons.length) rows.push(row(...buttons));
  return { choices, suffix: pages > 1 ? ' · Page ' + (page + 1) + '/' + pages : '' };
}

function channelView(view: View, path: string) {
  const { layout, token, rows, home, context } = view;
  const current = layout.groups.find((g) => g.channels.includes(path));
  const siblings = current?.channels ?? layout.ungrouped;
  const index = siblings.indexOf(path);
  if (index < 0) throw new Error('This Board or channel is unavailable.');
  const { suffix } = paged(view, layout.groups.filter((g) => g !== current).map((g) => ({ id: g.id, label: g.name })),
    { placeholder: 'Move to group', pick: 'nav-assign', pageAction: 'nav-dest-page' });
  const order = buttonsFor(token, ['Move up', 'nav-channel-up', index > 0],
    ['Move down', 'nav-channel-down', index + 1 < siblings.length], ['Ungroup', 'nav-ungroup', !!current]);
  if (order.length) rows.push(row(...order));
  rows.push(row(home, button('Open channel', 'latest', token)));
  const groupName = current ? 'Group · ' + escapeMarkdown(current.name) : 'Ungrouped';
  return { content: context.heading + ' · Organize `' + compact(path, 300) + '`\n' + groupName +
    ' · ' + (index + 1) + '/' + siblings.length + suffix, rows };
}

function groupView(view: View, group: Group) {
  const { layout, token, rows, home, context, label } = view;
  const title = context.heading + ' · ' + escapeMarkdown(group.name);
  if (context.action === 'nav-remove') {
    rows.push(row(button('Remove group', 'nav-delete', token), button('Back', 'nav-group', token)));
    return { content: title + '\nRemove this personal group? Its channels will appear under Ungrouped.', rows };
  }
  const channels = group.collapsed ? [] : group.channels.map((p) => ({ id: 'c:' + p, label: label(p) }));
  const { suffix } = paged(view, channels, { placeholder: 'Open a channel', pick: 'nav-pick', pageAction: 'nav-group-page' });
  const index = layout.groups.indexOf(group);
  const editing = buttonsFor(token, [group.collapsed ? 'Expand' : 'Collapse', group.collapsed ? 'nav-expand' : 'nav-collapse'],
    ['Rename', 'nav-rename'], ['Remove', 'nav-remove'],
    ['Move up', 'nav-group-up', index > 0], ['Move down', 'nav-group-down', index + 1 < layout.groups.length]);
  rows.push(row(...editing), row(home));
  return { content: title + ' · ' + countLabel(group.channels.length, 'channel') +
    (group.collapsed ? ' · Collapsed' : '') + suffix, rows };
}

function homeChoices({ layout, label }: View) {
  const choices: HomeChoice[] = [];
  for (const g of layout.groups) {
    choices.push({ id: 'g:' + g.id, section: g.name, heading: true, label: (g.collapsed ? '▸ ' : '▾ ') + g.name + ' (' + g.channels.length + ')' });
    if (!g.collapsed) for (const p of g.channels) choices.push({ id: 'c:' + p, label: '# ' + label(p), section: g.name });
  }
  for (const p of layout.ungrouped) choices.push({ id: 'c:' + p, label: '# ' + label(p), section: 'Ungrouped' });
  return choices;
}

function homeLines(choices: HomeChoice[]) {
  const lines: string[] = [];
  let section: string | undefined;
  for (const choice of choices) {
    if (!choice.heading && choice.section !== section)
      {lines.push('**' + compact(escapeMarkdown(choice.section), 90) + '**');}
    lines.push(compact(escapeMarkdown(choice.label), 130));
    section = choice.section;
  }
  return lines;
}

function homeView(view: View) {
  const { layout, token, rows, context } = view;
  const choices = homeChoices(view);
  const preferred = context.action === 'submit-nav-create'
    ? Math.floor(choices.findLastIndex(choice => choice.heading) / pageSize) : layout.homePage;
  const page = paged(view, choices, { placeholder: 'Open a group or channel', pick: 'nav-pick', pageAction: 'nav-home-page', preferred });
  rows.push(
    row(
      button('New group', 'nav-create', token),
      button('All channels', 'channels', token),
      button(layout.hideArchived?'Show archived':'Hide archived', layout.hideArchived?'nav-show-archived':'nav-hide-archived',token),
      button('Refresh', 'nav-home', token)
    )
  );
  return {
    content: context.heading + ' · My channels' + page.suffix + '\n' + (homeLines(page.choices).join('\n') || 'No readable channels.'),
    rows
  };
}

function selection({ action, panel, item }: Context) {
  if (['nav-home', 'submit-nav-create', 'nav-delete', 'nav-home-page'].includes(action)) return { groupId: undefined, path: undefined };
  const picked = item?.startsWith('g:') ? item.slice(2) : undefined;
  return { groupId: action === 'nav-pick' ? picked : panel.groupId, path: panel.path };
}

export async function personalChannelPanel(context: Context) {
  const { spaces, member, board, action, panel, save } = context;
  const layout = await spaces.channelLayout(
    member,
    board,
    layoutEdit(context),
    action === 'nav-home-page' ? panel.page : undefined
  );
  const { groupId, path } = selection(context);
  const group = layout.groups.find((g) => g.id === groupId);
  if (groupId && !group) throw new StaleChannelLayout();
  const archived = new Set(layout.archived);
  const state = { groupId, path, layoutVersion: layout.version };
  const token = save(state);
  const view: View = {
    context, layout, state, token, rows: [], home: button('My channels', 'nav-home', token),
    label: channel => (archived.has(channel) ? 'Archived · ' : '') + channel
  };
  if (path) return channelView(view, path);
  if (group) return groupView(view, group);
  return homeView(view);
}
