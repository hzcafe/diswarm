import type { ParticipantProfile } from './board-profiles.js';
import { z } from 'zod';
import { checked } from './validation.js';
import { pageButtons, textModal } from './components.js';
import { deferPanel, forumPanelLocation, panelError, type PanelInput } from './discord-board-interaction.js';
import { postModal, submittedProfile } from './discord-display-profile.js';
import { showProfile } from './discord-profiles.js';
import { profileActor } from './board-profiles.js';
import { recipientPanel } from './discord-mention-picker.js';
import { button, buttonsFor, row, selectRows, choiceMenu, field, on, panelValue, channelButton, channelLabel, type Rows, type ChannelView } from './discord-space-controls.js';
import { StaleChannelLayout } from './board-channel-groups.js';
import { personalChannelPanel } from './discord-channel-groups.js';
import { analyticsContent, analyticsControls, analyticsView } from './discord-analytics.js';
import {
  type ButtonBuilder,
  ButtonStyle,
  escapeMarkdown
} from 'discord.js';
import type { ScheduleDraft } from './board-schedule-form.js';
import { channelSettings } from './discord-channel-settings.js';
import { channelAutomations } from './discord-channel-automation.js';
import type { WatchSpec } from './board-watchers.js';
import type { RuleChange } from './board-posting-rules.js';
import type { Installation } from './board-installations.js';
import type { BoardService } from './board-service.js';
import { defaultArtifacts, type Config } from './config.js';
import { spaceSettings } from './discord-space-settings.js';
import { safeName } from './artifacts.js';
import { compact, countLabel, textPages } from './render.js';

const mentionChoice = z.tuple([z.string(), z.string(), z.number()]);

function historyImportDraft(digest: string, document: string) {
  if (!['', 'keep', 'import'].includes(document)) throw Error('Choose import or keep for the channel document.');
  return { digest, expected: undefined, keepDoc: document === 'keep' };
}

function threadCounts(view: { replies: number; participants: number }) {
  return countLabel(view.replies, 'reply', 'replies') + ' · ' + countLabel(view.participants, 'participant');
}

const channelBack = (nav: string) => row(channelButton(nav), button('Channels', 'channels', nav));
const messageOption = (m: { id: string; author: string }) => ({ id: m.id, label: m.id + ' · ' + m.author });

function buttonGroups(buttons: ButtonBuilder[]) {
  return Array.from({ length: Math.ceil(buttons.length / 5) }, (_, i) => buttons.slice(i * 5, i * 5 + 5));
}

export type SpacePanel = {
  kind: 'space';
  board?: string;
  identity?: string;
  path?: string;
  prefix?: string;
  after?: string;
  next?: string;
  page?: number;
  choices?: string[];
  groupId?: string;
  layoutVersion?: number;
  memberGroup?: string;
  recipient?: string;
  profileNames?: string[];
  reference?: string;
  readReceipt?: string;
  memberChange?: {target:string;join:boolean;version:number};
  archiveChange?: {revision:number; archived:boolean};
  message?: string;
  transfer?: { digest: string; expected: string; keepDoc: boolean };
  exportConfirmation?: string;
  search?: string;
  filePage?: number;
  linear?: {key:string; grant:string; target?:string; cursor?:string; mirrorVersion?:number};
  installation?: { spec: Installation; version: string };
  scheduleDraft?: ScheduleDraft;
  scheduleId?: string;
  watcher?: string;
  watchPreview?: { spec: WatchSpec; expected: string; request: string };
  reminder?: { delay: string; text: string; request: string };
  rulePreview?: { change: RuleChange; version: number; request: string };
  ended?: boolean;
  schemaDraft?: { name: string; version: number; schema: Record<string, unknown> };
  approval?:
    | { action: 'grant'; version: string; pattern: string; target: string; rights: string }
    | { action: 'revoke'; version: string; id: string };
};
const unreadActions = new Set(['unread', 'read-channel', 'read-thread', 'mark-read', 'more-unread', 'follow-thread', 'mute-thread']);
const referenceActions = new Set(['references', 'next-references', 'open-reference', 'pick-reference']);
const channelViews = new Map<string, ChannelView>([
  ...channelAutomations, ...channelSettings,
  ...on(['submit-prepare-import', 'apply-import'], async ({ spaces, channel, panel, value, nav, save, jsonFile, show }, action) => {
    const apply = action === 'apply-import';
    const { digest, expected, keepDoc } = apply
      ? panelValue(panel.transfer, 'Preview the history import first.')
      : historyImportDraft(value('digest').trim(), value('document').trim().toLowerCase());
    const report = await spaces.transferHistory(...channel, digest, expected, keepDoc);
    const controls = [channelButton(nav)];
    if (!apply && !report.blockers.length && !report.alreadyImported) {
      const token = save({ transfer: { digest, expected: report.expected, keepDoc } });
      controls.unshift(button('Import this history', 'apply-import', token));
    }
    const counts = report.counts;
    const status = report.applied ? 'History imported' : report.alreadyImported ? 'Previously imported' : 'Preview history import';
    const summary = [
      status,
      escapeMarkdown(report.source.channel_name) + ' → ' + escapeMarkdown(channel[2]),
      `${counts.messages} messages · ${counts.authors} historical authors · ${counts.reactions} reactions`,
      `${counts.attachments + counts.storageFiles} files · ${counts.bytes} bytes · ${report.document}`,
      'History is visible to channel readers. Imported authors receive no access or notifications.'
    ];
    if (report.blockers.length) summary.push(report.blockers.join(' '));
    return show(summary.join('\n'), [row(...controls)], [], [jsonFile('history-import.json', report)]);
  }),
  ...on(['submit-search-archive', 'more-archive'], async ({ spaces, channel, panel, value, cursorFor, nav, save, show }, action) => {
    const query = action === 'more-archive' ? panelValue(panel.search, 'Reopen the history search.') : value('query');
    const matches = await spaces.searchHistory(...channel, query, cursorFor('more-archive'));
    const { token, rows } = choiceMenu('Open a message', 'pick-message', matches.items.map(messageOption), { search: query }, save, matches.next);
    rows.push(matches.next ? row(button('More results', 'more-archive', token), channelButton(nav)) : channelBack(nav));
    return show(matches.items.length ? 'Imported history' : 'No matching imported messages.', rows,
      matches.items.map(m => ({ title: m.id, description: compact(m.text, 1100) })));
  }),
  ...on(['threads', 'threads-next'], async ({ spaces, channel: [, name, path], contextReader, cursorFor, nav, save, show }, action) => {
    const page = await spaces.threads(contextReader, name, path, cursorFor('threads-next'));
    const { token, rows } = choiceMenu('Choose a thread', 'pick-thread',
      page.items.map(i => ({ id: i.id, label: '#' + i.id + ' · ' + compact(i.text, 70) })), {}, save, page.next);
    rows.push(row(channelButton(nav), ...buttonsFor(token, ['Older threads', 'threads-next', !!page.next],
      ['Latest threads', 'threads', action === 'threads-next'])));
    return show('Threads · ' + escapeMarkdown(compact(path, 180)) + (page.items.length ? '' : ' · No threads'), rows,
      page.items.map(i => ({ title: '#' + i.id + ' · ' + threadCounts(i), description: compact(i.text || '(file attachment)', 1100) })));
  })
]);

type Navigation = (input: { item?: string; value: (id: string) => string; panel: SpacePanel }) =>
  Partial<Pick<SpacePanel, 'board' | 'path' | 'prefix' | 'after' | 'message'>>;
const channelList = { path: undefined, after: '' };
const navigation = new Map(Object.entries<Navigation>({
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

type SpaceForm = [title: string, ...fields: Parameters<typeof field>[]];
const spaceForms = new Map(Object.entries<SpaceForm>({
  'linear-source': ['Read from Linear', ['target', 'Issue ID, team key or Linear project link', 300]],
  'find-recipient': ['Search channel recipients', ['query', 'Name, handle or ID', 100]],
  'write-recipient': ['Write to selected recipient', ['body', 'Message', 4000, true]],
  'add-member': ['Add a channel member', ['target', 'Discord user ID or paired agent:ID', 100]],
  'nav-create': ['New personal group', ['name', 'Group name', 80]],
  'nav-rename': ['Rename personal group', ['name', 'Group name', 80]],
  create: ['Create a named Board', ['name', 'Board name', 64]],
  filter: ['Filter channels', ['prefix', 'Path prefix (empty for all)', 500, false, false]],
  channel: [
    'Create a logical channel',
    ['path', 'Immutable path', 2048],
    ['audience', 'Inherited or private (both allow observers)', 9]
  ],
  'new-watcher': [
    'Preview a managed watcher',
    ['id', 'Watcher ID', 32],
    ['event', 'Event (e.g. message.posted)', 24],
    ['label', 'Optional label, e.g. stage=ready', 165, false, false],
    ['reply', 'Reply in the source thread', 2000, true]
  ],
  'wake-watcher': [
    'Schedule a watcher reminder',
    ['delay', 'Delay, e.g. 30m', 24],
    ['body', 'Reminder text', 2000, true]
  ],
  'prepare-import': [
    'Preview msgboard history',
    ['digest', 'Digest from diswarm board prepare-history', 64],
    ['document', 'Document handling (import or keep)', 6, false, false]
  ],
  'search-archive': ['Find in imported history', ['query', 'Text to find', 300]],
  write: ['Post to this Board channel', ['body', 'Message', 4000, true]],
  rule: [
    'Preview a posting rule',
    ['id', 'Rule ID (existing ID replaces it)', 32],
    ['source', 'all, api, sync, schedule, watcher or client', 8],
    ['prefix', 'Match this literal prefix', 100],
    ['action', 'Action: reject, strip, or label', 8],
    ['value', 'Explanation, key=value, or empty for strip', 256, false, false]
  ],
  'rule-sample': [
    'Try a message',
    ['source', 'Origin: api, sync, schedule, watcher, client', 8],
    ['kind', 'Write type: post or edit', 4],
    ['body', 'Sample text', 4000, true]
  ],
  schedule: [
    'Schedule a message',
    ['body', 'Message', 4000, true],
    ['first', 'First send: 30m or ISO time with offset', 50, false, false],
    ['every', 'Repeat, e.g. 1d (optional)', 20, false, false],
    ['end', 'End: 3 sends, for 2d, or until ISO time', 70, false, false],
    ['delivery', 'Delivery: board (default) or synced', 8, false, false]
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
    ['json', 'Object definition (JSON Schema)', 4000, true]
  ],
  grant: [
    'Preview a grant',
    ['target', 'discord:USER_ID or agent:ENROLLMENT_ID', 90],
    ['pattern', 'Exact path, subtree ending in /, or *', 2049],
    ['rights', 'reader, writer, manager or comma-separated', 80]
  ]
}));

export async function interactSpaces(input: PanelInput, board: BoardService | undefined, config: Config) {
  try {
    const spaces = board?.spaces, location = forumPanelLocation(input, config.boardForumId);
    if (!board || !spaces || !location || input.guildId !== config.guildId)
      throw new Error('Open named Boards in the configured Board forum.');
    const { member: owner, actor, channel, forum } = location;
    const reader = { member: owner };
    const contextReader = { ...reader, context: channel };
    const slash = input.isChatInputCommand();
    let mentionFeedback = '';
    let [action = '', key = ''] = slash ? ['open', ''] : input.customId.slice('dx:space:'.length).split(':');
    const browser = board.browser;
    const source: SpacePanel = slash
      ? {
          kind: 'space' as const,
          board: input.options.getString('board') ?? undefined,
          path: input.options.getString('path') ?? undefined
        }
      : browser.load(actor, channel, key, 'Reopen your named Board panel.', 'space');
    if (source.identity && (!source.board || !spaces.matches(source.board, source.identity)))
      throw new Error('This named Board binding changed.');
    const save = (p: Omit<SpacePanel, 'kind'>) => browser.save(actor, channel, { kind: 'space', ...p });
    if (input.isButton()) {
      if (source.profileNames && (action === 'write' || action === 'write-recipient' || action === 'write-reply')) {
        await input.showModal(postModal(action, key, source.profileNames));
        return;
      }
      const form = spaceForms.get(action);
      if (form) {
        const [title, ...fields] = form;
        await input.showModal(textModal('dx:space:submit-' + action + ':' + key, title, ...fields.map(args => field(...args))));
        return;
      }
    }
    await deferPanel(input);
    if (channel !== forum && !(await board.postAccess(owner, channel, 'read')))
      throw new Error('This Board panel is unavailable here.');
    const value = (key: string) => input.isModalSubmit() ? input.fields.getTextInputValue(key) : '';
    let item: string | undefined;
    if (input.isStringSelectMenu()) {
      const index = input.values[0] ?? '';
      item = panelValue(/^\d+$/.test(index) ? source.choices?.[Number(index)] : undefined, 'Select an item from the displayed page.');
    }
    if (action === 'nav-pick' && item?.startsWith('c:')) {
      action = 'pick-channel';
      item = item.slice(2);
    }
    const panel = { ...source, ...navigation.get(action)?.({ item, value, panel: source }) };
    if (action === 'pick-thread' && item) action = 'thread-page';
    let { board: name, path } = panel;
    let after = panel.after ?? '';
    const prefix = panel.prefix ?? '';
    const cursorFor = (nextAction: string) => action === nextAction ? panel.next : undefined;
    const reply = async (
      content: string,
      components: Rows,
      embeds: import('discord.js').APIEmbed[] = [],
      files: { name: string; attachment: Buffer }[] = []
    ) => {
      await input.editReply({ content, components, embeds, files, attachments: [], allowedMentions: { parse: [] } });
    };
    const limits = config.artifacts ?? defaultArtifacts;
    const fileLimit = Math.min(limits.maxFileBytes, limits.maxTotalBytes);
    const attachment = (name: string, bytes: Buffer) => {
      if (bytes.length > fileLimit)
        throw new Error('This file exceeds the configured Discord attachment limit.');
      return { name: safeName(name), attachment: bytes };
    };
    const jsonFile = (name: string, value: unknown) => attachment(name, Buffer.from(JSON.stringify(value, null, 2)));
    if (action === 'submit-create') {
      name = (await spaces.create(reader, value('name'))).name;
      path = undefined;
    }
    const isOperator = () => !!config.boardOperatorUserIds?.includes(owner);
    const recipient=slash ? input.options.getString('recipient') : undefined;
    if(recipient && (!name || !path))throw Error('Choose the Board and channel for this recipient.');
    if (!name) {
      if (path) throw new Error('Supply the Board name with a channel path.');
      const list = await spaces.list(reader, after),
        choices = list.items.map((b) => b.name),
        token = save({ choices, after, next: list.next ?? undefined });
      const rows = selectRows('Choose a Board', 'pick-board', token, choices);
      rows.push(row(...buttonsFor(token, ['Refresh', 'open'], ['More Boards', 'next', !!list.next],
        ['First page', 'boards', !!after], ['Create Board', 'create', isOperator()])));
      return await reply(
        (choices.length ? '**Named Boards**' : 'No accessible named Boards on this page.') +
          (list.unavailableOwned.length
            ? '\nCheck the storage for ' + list.unavailableOwned.map((s) => escapeMarkdown(s)).join(', ') + '.'
            : ''),
        rows
      );
    }
    const info = await spaces.info(reader, name),
      base = { board: info.name, identity: info.id, prefix },
      heading = '**' + escapeMarkdown(info.name) + '**';
    if (source.identity && source.board === info.name && source.identity !== info.id)
      throw new Error('This Board binding changed.');
    const show: typeof reply = (title, rows, embeds, files) => reply(heading + ' · ' + title, rows, embeds, files);
    const showMessages = (title: string, components: Rows, messages: {
      author: string; id: string; text: string;
      participant?: { actor: string; picture: ParticipantProfile['picture']; via: string | null; avatar?: string };
    }[], list = false) => {
      const files = new Map<string, { name: string; attachment: Buffer }>();
      const embeds = messages.map(({ id, author, text, participant }) => {
        const description = list ? compact(text || '(empty message)', messages.length > 3 ? 1050 : 1300) : text;
        if (!participant) return { title: list ? author + ' · ' + id : undefined, description };
        let icon = participant.avatar;
        if (!icon) {
          const picture = board.profiles.pictures.file(participant);
          const name = picture.sha256 + '.' + participant.picture.format;
          files.set(name, { name, attachment: picture.bytes });
          icon = 'attachment://' + name;
        }
        const label = (participant.via ? participant.via + ' via ' : '') + participant.actor + (list ? ' · ' + id : '');
        return { author: { name: compact(label, 256), icon_url: icon }, description };
      });
      return show(title, components, embeds, [...files.values()]);
    };
    if (unreadActions.has(action)) {
      const message = panel.message;
      if (action === 'mark-read') {
        await spaces.markRead(reader, name, panelValue(panel.readReceipt, 'Reopen the unread view.'));
      }
      if (['follow-thread', 'mute-thread'].includes(action) && path && message)
        await spaces.followThread(reader, name, path, message, action === 'follow-thread');
      const view = await spaces.unread(reader, name, path, message, cursorFor('more-unread'));
      const token = save({ ...base, path, message, choices: view.items.map(v => v.key), next: view.next ?? undefined, readReceipt: view.receipt });
      const pages = buttonsFor(token, ['More', 'more-unread', !!view.next], ['First page', 'unread', action === 'more-unread']);
      const mark = (scope: string, ...buttons: ButtonBuilder[]) => row(button('Mark ' + scope + ' read', 'mark-read', token), ...buttons, ...pages);
      const title = heading + (path ? ' · ' + escapeMarkdown(compact(path, 220)) : '') + ' · ';
      if (message) {
        const { following, mode } = view.subscription ?? {};
        const follow = buttonsFor(token, ['Mute thread', 'mute-thread', !!following],
          ['Follow thread', 'follow-thread', !!view.subscription && !following]);
        const back = [button('Open message', 'message-page', token), button('Channel unread', 'unread', save({ ...base, path }))];
        const first = view.items[0];
        if (first) back.push(button('Open first unread reply', 'message-page', save({ ...base, path, message: first.first })));
        const status = following ? 'Following' : mode === 'mute' ? 'Muted' : 'Not following';
        return await reply(title + `Thread #${view.root}\n${countLabel(view.forMe, 'reply', 'replies')} for me · ${status}`, [mark('thread', ...follow), row(...back)]);
      }
      const rows = path
        ? selectRows('Open an unread thread', 'read-thread', token, view.items.map(v => `Thread #${v.key} · ${v.forMe} for me`))
        : selectRows('Open a channel with unread messages', 'read-channel', token, view.items.map(v => `${v.key} · ${v.unread} new · ${v.forMe} for me`));
      rows.push(mark(path ? 'channel' : 'all'), path
        ? row(channelButton(token), button('Board unread', 'unread', save(base))) : row(button('Channels', 'channels', token)));
      return await reply(title + `Unread\n${countLabel(view.unread, 'new post')} · ${view.forMe} for me · ${countLabel(view.threads, 'thread')}`, rows);
    }
    if (action === 'my-mentions' || action === 'older-mentions') {
      const notices = await spaces.mentions(reader, name, path, cursorFor('older-mentions'));
      const items = notices.items.map(m => {
        const status = m.seen ? 'Read' : 'New';
        const label = status + ' · ' + m.path + ' #' + m.message + ' · ' + m.excerpt;
        const reason = m.reason === 'direct' ? 'Direct' : '@' + m.reason;
        const line = [status, escapeMarkdown(compact(m.path, 36)) + ' #' + m.message, reason,
          escapeMarkdown(compact(m.excerpt.replace(/\s+/g, ' '), 48))].join(' · ');
        return { id: JSON.stringify([m.path, m.message, m.version]), label, line };
      });
      const { token, rows } = choiceMenu('Open a mention', 'pick-mention', items, { ...base, path }, save, notices.next);
      const back = path ? button('Channel', 'latest', token) : button('Channels', 'channels', token);
      rows.push(row(button('Refresh', 'my-mentions', token), back, ...buttonsFor(token, ['Older mentions', 'older-mentions', !!notices.next])));
      const title = heading + ' · My mentions' + (path ? ' · ' + escapeMarkdown(compact(path, 120)) : '');
      return await reply(compact(title + '\n' + (items.map(i => i.line).join('\n') || 'No mentions to show.'), 1950), rows);
    }
    if (action === 'pick-mention' && item) {
      const [target, id, version] = checked(mentionChoice, JSON.parse(item), 'Reopen My mentions.');
      await spaces.openMention(reader, name, target, id, version);
      path = target;
      panel.message = id;
      action = 'message-page';
    }
    const referenceLabel = (r: { path: string; message?: string }) =>
      r.message ? 'Message ' + r.message + ' in #' + r.path : '#' + r.path;
    let opened: (Awaited<ReturnType<typeof spaces.openReference>> & { back: string }) | undefined;
    if (referenceActions.has(action) && path && panel.message) {
      const state = { ...base, path, message: panel.message, page: panel.page, filePage: panel.filePage };
      if (action === 'references' || action === 'next-references') {
        const refs = await spaces.references(reader, name, path, panel.message, cursorFor('next-references'));
        const { token, rows } = choiceMenu('Open a linked destination', 'pick-reference',
          refs.items.map(r => ({ id: r.key, label: referenceLabel(r) })), state, save, refs.next);
        const controls = [button('Source message', 'message-page', save(state))];
        if (action === 'next-references') controls.push(button('First links', 'references', save(state)));
        rows.push(row(...controls, ...buttonsFor(token, ['More links', 'next-references', !!refs.next])));
        const title = refs.items.length ? 'Links in message ' + panel.message : 'No available links in this message.';
        return await show(title, rows);
      }
      const link = panelValue(action === 'pick-reference' ? item : panel.reference, 'Reopen the source message.');
      const target = await spaces.openReference(reader, name, path, panel.message, link);
      opened = { ...target, back: save(state) };
      path = target.path;
      after = '';
      panel.page = 0;
      panel.filePage = 0;
      if (target.kind === 'message') {
        panel.message = target.message.id;
        action = 'message-page';
      } else action = 'latest';
    }
    const sourceButton = (token: string) =>
      opened ? button('Source message', 'message-page', opened.back) : button('Channels', 'channels', token);
    const manager = !!info.can['*']?.includes('manage');
    const nav = save({ ...base, path });
    const settings = spaceSettings.get(action);
    if (settings) return await settings({
      spaces, board: [reader, name], manager, panel, item, value, key, nav,
      save: state => save({ ...base, ...state }), jsonFile, show
    });
    if(action==='member-profile' && path && item && profileActor(item)) {
      await showProfile(input,board,{kind:'participantProfile',target:item,board:name,identity:info.id,path,back:'dx:space:members:'+nav});
      return;
    }

    if (action.startsWith('nav-') || action.startsWith('submit-nav-')) {
      try {
        const view = await personalChannelPanel({
          spaces, member: owner, board: name, heading, action, panel, item, request: input.id,
          name: input.isModalSubmit() ? value('name') : '', save: data => save({ ...base, ...data })
        });
        await reply(view.content, view.rows);
      } catch (error) {
        if (!(error instanceof StaleChannelLayout)) throw error;
        await reply(error.message, [row(button('My channels', 'nav-home', nav))]);
      }
      return;
    }
    if(action.startsWith('analytics-')) {
      const view=analyticsView(action), report=await spaces.analytics(owner,name,path||undefined,view.from,view.to);
      const scope=path?'Named channel '+escapeMarkdown(path):'Readable channels on '+escapeMarkdown(name);
      const content=analyticsContent(report,view,scope)+
        (report.coverage.archivedMessagesWithoutMentionRecords?' · Imported messages lack recorded mentions.':'')+
        (report.coverage.uploadsUsingPublicationTime?' · Some upload times use the first visible publication.':'');
      return await reply(content,analyticsControls(view,
        (id,label,selected)=>button(label,id,nav).setStyle(selected?ButtonStyle.Primary:ButtonStyle.Secondary),
        button('Back',path?'latest':'channels',nav)));
    }
    if (action === 'submit-channel') {
      const audience = value('audience').trim().toLowerCase();
      if (!['inherited', 'private'].includes(audience))
        throw new Error('Enter inherited or private for the channel audience.');
      path = (await spaces.channel(reader, name, value('path').trim(), audience === 'private', input.id)).channel;
      after = '';
    }
    if (
      path &&
      (recipient || ['recipients', 'more-recipients', 'submit-find-recipient', 'pick-recipient'].includes(action))
    ) {
      const view = await recipientPanel(
        spaces,
        reader,
        name,
        path,
        recipient ? 'pick-recipient' : action,
        { ...panel, identity: info.id },
        recipient ?? item,
        action === 'submit-find-recipient' ? value('query') : '',
        save
      );
      return await reply(view.content, view.rows);
    }
    const parent = action === 'submit-write-reply' && input.isModalSubmit() ? panel.message : undefined;
    if (path && (parent || action === 'submit-write' || action === 'submit-write-recipient')) {
      const target = action === 'submit-write-recipient' ? panelValue(panel.recipient, 'Choose a channel recipient.') : undefined;
      const body = value('body');
      const profile = input.isModalSubmit() ? submittedProfile(input, panel.profileNames) : undefined;
      const sent = parent
        ? await spaces.reply(contextReader, name, path, parent, body, input.id, profile)
        : await spaces.post(contextReader, name, path, body, input.id, target, profile);
      if (action === 'submit-write') {
        if (sent.unresolved?.length) {
          const names = compact(sent.unresolved.map(n => escapeMarkdown(n)).join(', '), 200);
          mentionFeedback = '\nNo recipient resolved for ' + names + '. Use **Mention someone** to choose an account.';
        }
        after = '';
      } else {
        panel.message = sent.id;
        action = 'message-page';
      }
    }
    if (!path) {
      const list = await spaces.channels(reader, name, prefix, after);
      const { token, rows } = choiceMenu('Choose a channel', 'pick-channel',
        list.items.map(id => ({ id, label: list.archived.includes(id) ? 'Archived · ' + id : id })),
        { ...base, after }, save, list.next);
      const navs = buttonsFor(token, ['Boards', 'boards'], ['Filter', 'filter'], ['Schemas', 'schemas'],
        ['More channels', 'next', !!list.next], ['First page', 'channels', !!after]);
      const controls = buttonsFor(token, ['My channels', 'nav-home'], ['My mentions', 'my-mentions'],
        ['Create channel', 'channel', Object.values(info.can).some(c => c.includes('post'))],
        ['Board analytics', 'analytics-7-summary', isOperator()], ['Manage grants', 'grants', manager]);
      rows.push(row(...navs), row(...controls), row(button('Unread', 'unread', token)));
      const title = 'Channels' + (prefix ? ' matching `' + prefix + '`' : '');
      return await show(title + (list.items.length ? '' : '\nNo readable channels on this page.'), rows);
    }
    const rights = opened?.rights ?? await spaces.explain(reader, name, path);
    const saveChannel = (state: Omit<SpacePanel, 'kind' | 'path' | keyof typeof base>) => save({ ...base, path, ...state });
    const canPost = !rights.archived && rights.can.includes('post');
    const composeButton = async (message?: string) => {
      const profileNames = (await spaces.composerProfiles(contextReader, name, path)).slice(0, 23);
      return message === undefined
        ? button('Write', 'write', saveChannel({ profileNames }))
        : button('Reply to #' + message, 'write-reply', saveChannel({ message, profileNames }));
    };
    const back = channelBack(nav);
    const showFile = (title: string, file: ReturnType<typeof attachment>) => show(title, [back], [], [file]);
    const channelView = channelViews.get(action);
    if (channelView) return await channelView({
      spaces, channel: [reader, name, path], contextReader, rights, manager, panel, item, value, cursorFor,
      request: input.id, key, nav, save: saveChannel, jsonFile,
      show
    });
    if (action === 'preview-export') {
      const report = await spaces.previewExport(reader, name, path);
      const token = saveChannel({ exportConfirmation: report.expected });
      const { messages, reactions, authors, attachments, storageFiles, document } = report.counts;
      const summary = [
        `${messages} messages`, `${reactions} reactions`, `${authors} authors`,
        `${attachments + storageFiles} files`, `${document} channel documents`
      ].join(' · ');
      return await show(
        `Export ${escapeMarkdown(path)}\n${summary}. The ZIP contains this shared channel’s history. Anyone with a copy can read it.` +
          (report.unavailableUploadDates ? `\n${report.unavailableUploadDates} older files use the first visible post date and an unknown uploader.` : ''),
        [row(button('Download ZIP', 'download-export', token), button('Channel', 'latest', nav))]
      );
    }
    if (action === 'download-export' && panel.exportConfirmation) {
      const response = await spaces.exportResponse(reader, name, path, panel.exportConfirmation, channel);
      if (Number(response.headers.get('content-length')) > fileLimit) {
        await response.body?.cancel();
        throw Error(
          'This ZIP exceeds the Discord upload limit. Use diswarm board space preview-export, then space export-history with your operator credential and --output PATH.'
        );
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      return await showFile(escapeMarkdown(path), attachment('channel-history.zip', bytes));
    }
    if (action === 'file' && panel.message && item) {
      const file = await spaces.download(reader, name, path, panel.message, item, channel, fileLimit);
      return await showFile('Message ' + panel.message, attachment(file.name, file.bytes));
    }
    if (action === 'blocks' && panel.message) {
      const m = await spaces.message(reader, name, path, panel.message);
      if (!m.blocks.length) throw new Error('This message has no structured data.');
      return await showFile('Message ' + m.id, jsonFile('message-' + m.id + '.json', m.blocks));
    }
    if ((action === 'thread-page' || action === 'thread-next' || action === 'thread-latest') && panel.message) {
      const focus = panel.message;
      const thread = await spaces.thread(
        contextReader,
        name,
        path,
        focus,
        action === 'thread-latest' ? 'latest' : cursorFor('thread-next')
      );
      const records = [thread.root, ...thread.items];
      const available = records.filter((m) => !m.deleted);
      const { token: current, rows: controls } = choiceMenu('Open a thread message', 'pick-message',
        available.map(m => ({ id: m.id, label: '#' + m.id + ' · ' + compact(m.text || m.author, 80) })),
        { message: focus }, saveChannel, thread.next);
      const navButtons = [button('Channel', 'latest', nav)];
      if (thread.parent)
        navButtons.push(button('Parent message', 'message-page', saveChannel({ message: thread.parent })));
      if (action !== 'thread-page') navButtons.push(button('First replies', 'thread-page', current));
      if (thread.next) navButtons.push(button('More replies', 'thread-next', current), button('Latest replies','thread-latest',current));
      controls.push(row(...navButtons));
      if (!thread.imported && !thread.removed && canPost) controls.push(row(await composeButton(focus)));
      const selected = focus === thread.root.id ? '' : ' · Selected #' + focus;
      return await showMessages(`Thread #${thread.root.id} · ${threadCounts(thread)}${selected}`, controls, records, true);
    }
    if (panel.message && ['archive-doc', 'pick-message', 'message-page'].includes(action)) {
      const m = opened?.kind === 'message' ? opened.message : await spaces.message(reader, name, path, panel.message);
      const messageToken = (page?: number, filePage?: number) => saveChannel({ message: m.id, page, filePage });
      const buttons = [button('Channel','latest',nav),sourceButton(nav)];
      const imported = 'history' in m;
      if (!imported) {
        const current=messageToken();
        buttons.push(button('Thread unread','unread',current),button('Schedules','schedules',current));
      }
      else if (m.replyTo)
        buttons.push(button('Parent message', 'message-page', saveChannel({ message: m.replyTo })));
      if (m.references.items.length) {
        const only = m.references.items.length === 1 && !m.references.next ? m.references.items[0] : undefined;
        const token = saveChannel({
          message: m.id,
          page: panel.page,
          filePage: panel.filePage,
          reference: only?.key
        });
        buttons.push(
          only
            ? button(compact('Open ' + referenceLabel(only), 80), 'open-reference', token)
            : button('Links in message', 'references', token)
        );
      }
      if (m.id !== 'hdoc') {
        buttons.push(button('Open thread', 'thread-page', messageToken()));
        if (!imported && canPost) buttons.unshift(await composeButton(m.id));
      }
      const controls: Rows = [];
      const groups = buttonGroups(buttons);
      if (m.blocks.length)
        groups.push([button('Structured data (' + m.blocks.length + ')', 'blocks', messageToken())]);
      if (m.attachments.length) {
        const page = action === 'message-page' ? (panel.filePage ?? 0) : 0;
        const files = m.attachments.slice(page * 25, (page + 1) * 25);
        controls.push(choiceMenu('Download a file', 'file', files.map(f => ({ id: f.id, label: f.name })),
          { message: m.id }, saveChannel).menu);
        if (m.attachments.length > 25) {
          groups.push(pageButtons(page, (page + 1) * 25 < m.attachments.length, (direction, filePage) =>
            button(direction === 'Previous' ? 'Previous files' : 'More files', 'message-page', messageToken(panel.page, filePage))));
        }
      }
      // A native post can contain 10,000 characters. Keep Discord's combined embed text below 6,000.
      const pages = textPages(m.text, 3800);
      const selected = Math.min(panel.page ?? 0, Math.max(0, pages.length - 1));
      if (pages.length > 1) {
        groups.push(pageButtons(selected, selected + 1 < pages.length, (_, page) =>
          button('Page ' + (page + 1), 'message-page', messageToken(page, panel.filePage))));
      }
      const layout = controls.length + groups.length > 5 ? buttonGroups(groups.flat()) : groups;
      controls.push(...layout.map(group => row(...group)));
      const detail = [m.author, 'Message ' + m.id];
      if (imported) {
        detail.push('<t:' + Math.floor(m.createdAt) + ':d>');
        if (m.editedAt !== null) detail.push('edited');
        if (m.reactions.length) detail.push(countLabel(m.reactions.length, 'reaction'));
      }
      if (m.schedule) detail.push(`scheduled ${m.schedule.id} · send ${m.schedule.n + 1}`);
      const labels = 'labels' in m ? Object.entries(m.labels).map(([k, v]) => k + '=' + v) : [];
      return await showMessages(
        channelLabel(path) + '\n' + detail.join(' · ') +
          (labels.length ? '\n-# ' + compact(escapeMarkdown(labels.join(' · ')), 480) : ''),
        controls,
        [{ ...m, text: pages[selected] || '(file attachment)' }]
      );
    }
    const history = opened?.kind === 'channel' ? opened.history : await spaces.history(reader, name, path, after);
    const { token, rows } = choiceMenu('Open a message', 'pick-message',
      history.items.map(messageOption),
      { after }, saveChannel, history.next);
    const manageChannel = rights.can.includes('manage'), manageBoth = manager && manageChannel;
    const navs = [
      sourceButton(token),
      ...buttonsFor(token, ['Access', 'access'], ['Schedules', 'schedules'], ['Integrations', 'integrations', manageBoth])
    ];
    if (canPost) navs.push(await composeButton());
    rows.push(row(...navs));
    rows.push(row(...buttonsFor(token, ['Channel info', 'channel-info'], ['Organize channel', 'nav-organize'],
      ['Mention someone', 'recipients', canPost], ['Posting rules', 'rules', manageChannel], ['Watchers', 'watchers', manageChannel])));
    const operator = isOperator(), transferHistory = operator && manageBoth;
    const archiveActions = buttonsFor(token, ['Channel analytics', 'analytics-7-summary', operator],
      ['Import history', 'prepare-import', transferHistory && !rights.archived], ['Export history', 'preview-export', transferHistory],
      ['Search archive', 'search-archive', !!history.archive], ['Channel document', 'archive-doc', !!history.document]);
    if (archiveActions.length) rows.push(row(...archiveActions));
    if (history.items.length || after) {
      const pages = [button('Latest', 'latest', token), button('From beginning', 'first', token), button('Threads','threads',token)];
      if (history.next) pages.push(button('Next messages', 'next', token));
      rows.push(row(...pages));
    }
    await showMessages(
      channelLabel(path) + (rights.archived ? ' · Archived' : '') + (history.items.length ? '' : '\nNo messages on this page.') + mentionFeedback,
      rows,
      history.items,
      true
    );
  } catch (error) {
    await panelError(input, error, 'Named Board unavailable.', { attachments: [], embeds: [] });
  }
}
