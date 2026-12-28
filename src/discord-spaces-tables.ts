import type { SpacePost } from './board-spaces.js';
import { z } from 'zod';
import type { PanelInput } from './discord-board-interaction.js';
import { button, buttonsFor, row, choiceMenu, field, on, panelValue, channelButton, type ChannelView } from './discord-space-controls.js';
import { type ButtonBuilder, escapeMarkdown } from 'discord.js';
import { channelSettings } from './discord-channel-settings.js';
import { channelAutomations } from './discord-channel-automation.js';
import type { SpacePanel } from './discord-spaces.js';
import { compact, countLabel } from './render.js';

export const mentionChoice = z.tuple([z.string(), z.string(), z.number()]);

function historyImportDraft(digest: string, document: string) {
  if (!['', 'keep', 'import'].includes(document)) throw new Error('Choose import or keep for the channel document.');
  return { digest, expected: undefined, keepDoc: document === 'keep' };
}

export function threadCounts(view: { replies: number; participants: number }) {
  return countLabel(view.replies, 'reply', 'replies') + ' · ' + countLabel(view.participants, 'participant');
}

export const channelBack = (nav: string) => row(channelButton(nav), button('Channels', 'channels', nav));
export const messageOption = (m: { id: string; author: string }) => ({ id: m.id, label: m.id + ' · ' + m.author });
export const referenceLabel = (r: { path: string; message?: string }) =>
  r.message ? 'Message ' + r.message + ' in #' + r.path : '#' + r.path;

export function buttonGroups(buttons: ButtonBuilder[]) {
  return Array.from({ length: Math.ceil(buttons.length / 5) }, (_, i) => buttons.slice(i * 5, i * 5 + 5));
}

function importStatus(report: { applied?: boolean; alreadyImported?: boolean }) {
  if (report.applied) return 'History imported';
  return report.alreadyImported ? 'Previously imported' : 'Preview history import';
}

export const unreadActions = new Set(['unread', 'read-channel', 'read-thread', 'mark-read', 'more-unread', 'follow-thread', 'mute-thread']);
export const channelViews = new Map<string, ChannelView>([
  ...channelAutomations, ...channelSettings,
  ...on(['submit-prepare-import', 'apply-import'], async ({ spaces, channel, panel, value, nav, save, jsonFile, show }, action) => {
    const apply = action === 'apply-import';
    const { digest, expected, keepDoc } = apply
      ? panelValue(panel.transfer, 'Preview the history import first.')
      : historyImportDraft(value('digest').trim(), value('document').trim().toLowerCase());
    const report = await spaces.transferHistory({ ...channel, digest, confirmation: expected, keepDoc });
    const controls = [channelButton(nav)];
    if (!apply && !report.blockers.length && !report.alreadyImported) {
      const token = save({ transfer: { digest, expected: report.expected, keepDoc } });
      controls.unshift(button('Import this history', 'apply-import', token));
    }
    const counts = report.counts;
    const summary = [
      importStatus(report),
      escapeMarkdown(report.source.channel_name) + ' → ' + escapeMarkdown(channel.path),
      `${counts.messages} messages · ${counts.authors} historical authors · ${counts.reactions} reactions`,
      `${counts.attachments + counts.storageFiles} files · ${counts.bytes} bytes · ${report.document}`,
      'History is visible to channel readers. Imported authors receive no access or notifications.'
    ];
    if (report.blockers.length) summary.push(report.blockers.join(' '));
    return show(summary.join('\n'), [row(...controls)], [], [jsonFile('history-import.json', report)]);
  }),
  ...on(['submit-search-archive', 'more-archive'], async ({ spaces, channel, panel, value, cursorFor, nav, save, show }, action) => {
    const query = action === 'more-archive' ? panelValue(panel.search, 'Reopen the history search.') : value('query');
    const matches = await spaces.searchHistory({ ...channel, query, after: cursorFor('more-archive') });
    const { token, rows } = choiceMenu('Open a message', 'pick-message', matches.items.map(messageOption), { state: { search: query }, save, next: matches.next });
    rows.push(matches.next ? row(button('More results', 'more-archive', token), channelButton(nav)) : channelBack(nav));
    return show(matches.items.length ? 'Imported history' : 'No matching imported messages.', rows,
      matches.items.map(m => ({ title: m.id, description: compact(m.text, 1100) })));
  }),
  ...on(['threads', 'threads-next'], async ({ spaces, channel: { name, path }, contextReader, cursorFor, nav, save, show }, action) => {
    const page = await spaces.threads({ reader: contextReader, name, path, after: cursorFor('threads-next') });
    const { token, rows } = choiceMenu('Choose a thread', 'pick-thread',
      page.items.map(i => ({ id: i.id, label: '#' + i.id + ' · ' + compact(i.text, 70) })), { state: {}, save, next: page.next });
    rows.push(row(channelButton(nav), ...buttonsFor(token, ['Older threads', 'threads-next', !!page.next],
      ['Latest threads', 'threads', action === 'threads-next'])));
    return show('Threads · ' + escapeMarkdown(compact(path, 180)) + (page.items.length ? '' : ' · No threads'), rows,
      page.items.map(i => ({ title: '#' + i.id + ' · ' + threadCounts(i), description: compact(i.text || '(file attachment)', 1100) })));
  })
]);

type Compose = (path: string, panel: SpacePanel, value: (id: string) => string, input: PanelInput) => SpacePost | undefined;
type Composer = { title: string; command: Compose };
export const composers = {
  write: { title: 'Post to this Board channel', command: (path, _, value) => ['post', path, value('body')] },
  'write-recipient': { title: 'Write to selected recipient', command: (path, panel, value) =>
    ['mention', path, panelValue(panel.recipient, 'Choose a channel recipient.'), value('body')] },
  'write-reply': { title: 'Reply to this Board message', command: (path, panel, value, input) =>
    input.isModalSubmit() && panel.message ? ['reply', path, panel.message, value('body')] : undefined }
} satisfies Record<string, Composer>;
export const postActions = new Map<string, Composer>(Object.entries(composers).map(([key, composer]) => ['submit-' + key, composer]));

type Navigation = (input: { item?: string; value: (id: string) => string; panel: SpacePanel }) =>
  Partial<Pick<SpacePanel, 'board' | 'path' | 'prefix' | 'after' | 'message'>>;
const channelList = { path: undefined, after: '' };
export const navigation = new Map(Object.entries<Navigation>({
  boards: () => ({ ...channelList, board: undefined }),
  'pick-board': ({ item }) => ({ ...channelList, board: item, prefix: '' }),
  channels: () => channelList,
  'submit-filter': ({ value }) => ({ ...channelList, prefix: value('prefix') }),
  'pick-message': ({ item }) => ({ message: panelValue(item, 'Select an item from the displayed page.') }),
  'pick-thread': ({ item }) => ({ message: item }),
  'archive-doc': () => ({ message: 'hdoc' }),
  'read-channel': ({ item }) => ({ path: item, message: undefined }),
  'read-thread': ({ item }) => ({ message: item }),
  'pick-channel': ({ item }) => ({ path: item, after: '' }),
  first: () => ({ after: '0' }),
  next: ({ panel }) => ({ after: panel.next }),
  latest: () => ({ after: '' })
}));

const long = { long: true };
const optional = { required: false };
type SpaceForm = [title: string, ...fields: Array<Parameters<typeof field>>];
export const spaceForms = new Map(Object.entries<SpaceForm>({
  'find-recipient': ['Search channel recipients', ['query', 'Name, handle or ID', 100]],
  'write-recipient': [composers['write-recipient'].title, ['body', 'Message', 4000, long]],
  'add-member': ['Add a channel member', ['target', 'Discord user ID or paired agent:ID', 100]],
  'nav-create': ['New personal group', ['name', 'Group name', 80]],
  'nav-rename': ['Rename personal group', ['name', 'Group name', 80]],
  create: ['Create a named Board', ['name', 'Board name', 64]],
  filter: ['Filter channels', ['prefix', 'Path prefix (empty for all)', 500, optional]],
  channel: [
    'Create a logical channel',
    ['path', 'Immutable path', 2048],
    ['audience', 'Inherited or private (both allow observers)', 9]
  ],
  'new-watcher': [
    'Preview a managed watcher',
    ['id', 'Watcher ID', 32],
    ['event', 'Event (e.g. message.posted)', 24],
    ['label', 'Optional label, e.g. stage=ready', 165, optional],
    ['reply', 'Reply in the source thread', 2000, long]
  ],
  'wake-watcher': [
    'Schedule a watcher reminder',
    ['delay', 'Delay, e.g. 30m', 24],
    ['body', 'Reminder text', 2000, long]
  ],
  'prepare-import': [
    'Preview msgboard history',
    ['digest', 'Digest from diswarm board prepare-history', 64],
    ['document', 'Document handling (import or keep)', 6, optional]
  ],
  'search-archive': ['Find in imported history', ['query', 'Text to find', 300]],
  write: [composers.write.title, ['body', 'Message', 4000, long]],
  rule: [
    'Preview a posting rule',
    ['id', 'Rule ID (existing ID replaces it)', 32],
    ['source', 'all, api, sync, schedule, watcher or client', 8],
    ['prefix', 'Match this literal prefix', 100],
    ['action', 'Action: reject, strip, or label', 8],
    ['value', 'Explanation, key=value, or empty for strip', 256, optional]
  ],
  'rule-sample': [
    'Try a message',
    ['source', 'Origin: api, sync, schedule, watcher, client', 8],
    ['kind', 'Write type: post or edit', 4],
    ['body', 'Sample text', 4000, long]
  ],
  schedule: [
    'Schedule a message',
    ['body', 'Message', 4000, long],
    ['first', 'First send: 30m or ISO time with offset', 50, optional],
    ['every', 'Repeat, e.g. 1d (optional)', 20, optional],
    ['end', 'End: 3 sends, for 2d, or until ISO time', 70, optional],
    ['delivery', 'Delivery: board (default) or synced', 8, optional]
  ],
  install: [
    'Approve an integration',
    ['key', 'Unique installation key', 32],
    ['platform', 'Provider platform', 32],
    ['agent', 'Paired agent enrollment ID', 80],
    ['destination', 'Outbound key:target, key:* or -', 300]
  ],
  schema: [
    'Register a Board schema',
    ['id', 'Schema ID, e.g. review@1', 86],
    ['json', 'Object definition (JSON Schema)', 4000, long]
  ],
  grant: [
    'Preview a grant',
    ['target', 'discord:USER_ID or agent:ENROLLMENT_ID', 90],
    ['pattern', 'Exact path, subtree ending in /, or *', 2049],
    ['rights', 'reader, writer, manager or comma-separated', 80]
  ]
}));
