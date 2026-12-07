import { postModal, submittedProfile } from './discord-display-profile.js';
import { showProfile } from './discord-profiles.js';
import { profileActor } from './board-profiles.js';
import { recipientPanel } from './discord-mention-picker.js';
import { button, row, select, field, type Rows } from './discord-space-controls.js';
import { StaleChannelLayout } from './board-channel-groups.js';
import { personalChannelPanel } from './discord-channel-groups.js';
import { analyticsContent, analyticsControls, analyticsView } from './discord-analytics.js';
import {
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ModalBuilder,
  escapeMarkdown,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type ModalSubmitInteraction,
  type SlashCommandSubcommandGroupBuilder,
  type StringSelectMenuInteraction
} from 'discord.js';
import { repeatInterval, scheduleDraft, type ScheduleDraft } from './board-schedule-form.js';
import { boardPrincipal } from './board-authority.js';
import { watchSpec, type WatchSpec } from './board-watchers.js';
import { postingRule, type PostingRule, type RuleChange } from './board-posting-rules.js';
import { checkInstallation, type Installation } from './board-installations.js';
import type { BoardService } from './board-service.js';
import { defaultArtifacts, type Config } from './config.js';
import { checkDefinition, parseSchemaId } from '@vercel/board/schemas';
import { safeName } from './artifacts.js';
import { compact } from './render.js';

function threadCounts(view: {replies:number;participants:number}) {
  return view.replies + (view.replies===1?' reply':' replies') + ' · ' +
    view.participants + (view.participants===1?' participant':' participants');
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
type Input = ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction;
const describeRule = (r: PostingRule) =>
  '`' +
  r.id +
  '` · ' +
  r.source +
  ' · prefix ' +
  escapeMarkdown(JSON.stringify(r.prefix)) +
  ' · ' +
  r.action +
  (r.value ? ' · ' + escapeMarkdown(r.value) : '');
export const spaceCommand = (group: SlashCommandSubcommandGroupBuilder) =>
  group.addSubcommand((c) =>
    c
      .setName('space')
      .setDescription('Browse named Boards and logical channels privately')
      .addStringOption((o) => o.setName('board').setDescription('Exact Board name'))
      .addStringOption((o) => o.setName('path').setDescription('Exact channel path within that Board'))
      .addStringOption(o=>o.setName('recipient').setDescription('Mention someone in the selected Board and channel').setAutocomplete(true))
  );
export async function interactSpaces(input: Input, board: BoardService | undefined, config: Config) {
  const owner = input.user.id,
    forum = config.boardForumId,
    reader = { member: owner },
    channel = input.channelId;
  try {
    const spaces = board?.spaces;
    if (
      !board ||
      !spaces ||
      !forum ||
      !channel ||
      input.guildId !== config.guildId ||
      !(channel === forum || (input.channel?.isThread() && input.channel.parentId === forum))
    )
      throw new Error('Open named Boards in the configured Board forum.');
    const slash = input.isChatInputCommand();
    let mentionFeedback = '';
    let [action, key] = slash ? ['open', ''] : input.customId.slice('dx:space:'.length).split(':');
    const browser = board.browser,
      actor = 'discord:' + owner;
    const saved = slash
      ? {
          kind: 'space' as const,
          board: input.options.getString('board') ?? undefined,
          path: input.options.getString('path') ?? undefined
        }
      : browser.load(actor, channel, key!);
    if (saved.kind !== 'space') throw new Error('Reopen your named Board panel.');
    const panel: SpacePanel = saved;
    if (panel.identity && (!panel.board || !spaces.matches(panel.board, panel.identity)))
      throw new Error('This named Board binding changed.');
    const save = (p: Omit<SpacePanel, 'kind'>) => browser.save(actor, channel, { kind: 'space', ...p });
    if (input.isButton() && (action === 'write' || action === 'write-recipient' || action === 'write-reply') && panel.profileNames) {
      await input.showModal(postModal(action, key!, panel.profileNames));
      return;
    }
    if (input.isButton()) {
      const modals = {
        'linear-source': ['Read from Linear', field('target','Issue ID, team key or Linear project link',300)],
        'find-recipient':['Search channel recipients',field('query','Name, handle or ID',100)],
        'write-recipient':['Write to selected recipient',field('body','Message',4000,true)],
        'add-member': ['Add a channel member', field('target','Discord user ID or paired agent:ID',100)],
        'nav-create': ['New personal group', field('name', 'Group name', 80)],
        'nav-rename': ['Rename personal group', field('name', 'Group name', 80)],
        create: ['Create a named Board', field('name', 'Board name', 64)],
        filter: ['Filter channels', field('prefix', 'Path prefix (empty for all)', 500, false, false)],
        channel: [
          'Create a logical channel',
          field('path', 'Immutable path', 2048),
          field('audience', 'Inherited or private (both allow observers)', 9)
        ],
        'new-watcher': [
          'Preview a managed watcher',
          field('id', 'Watcher ID', 32),
          field('event', 'Event (e.g. message.posted)', 24),
          field('label', 'Optional label, e.g. stage=ready', 165, false, false),
          field('reply', 'Reply in the source thread', 2000, true)
        ],
        'wake-watcher': [
          'Schedule a watcher reminder',
          field('delay', 'Delay, e.g. 30m', 24),
          field('body', 'Reminder text', 2000, true)
        ],
        'prepare-import': [
          'Preview msgboard history',
          field('digest', 'Digest from diswarm board prepare-history', 64),
          field('document', 'Document handling (import or keep)', 6, false, false)
        ],
        'search-archive': ['Find in imported history', field('query', 'Text to find', 300)],
        write: ['Post to this Board channel', field('body', 'Message', 4000, true)],
        rule: [
          'Preview a posting rule',
          field('id', 'Rule ID (existing ID replaces it)', 32),
          field('source', 'all, api, sync, schedule, watcher or client', 8),
          field('prefix', 'Match this literal prefix', 100),
          field('action', 'Action: reject, strip, or label', 8),
          field('value', 'Explanation, key=value, or empty for strip', 256, false, false)
        ],
        'rule-sample': [
          'Try a message',
          field('source', 'Origin: api, sync, schedule, watcher, client', 8),
          field('kind', 'Write type: post or edit', 4),
          field('body', 'Sample text', 4000, true)
        ],
        schedule: [
          'Schedule a message',
          field('body', 'Message', 4000, true),
          field('first', 'First send: 30m or ISO time with offset', 50, false, false),
          field('every', 'Repeat, e.g. 1d (optional)', 20, false, false),
          field('end', 'End: 3 sends, for 2d, or until ISO time', 70, false, false),
          field('delivery', 'Delivery: board (default) or synced', 8, false, false)
        ],
        install: [
          'Approve an integration',
          field('key', 'Unique installation key', 32),
          field('platform', 'Provider platform', 32),
          field('agent', 'Paired agent enrollment ID', 80),
          field('destination', 'Outbound key:target, key:* or -', 300)
        ],
        schema: [
          'Register a Board schema',
          field('id', 'Schema ID, e.g. review@1', 86),
          field('json', 'Object definition (JSON Schema)', 4000, true)
        ],
        grant: [
          'Preview a grant',
          field('target', 'discord:USER_ID or agent:ENROLLMENT_ID', 90),
          field('pattern', 'Exact path, subtree ending in /, or *', 2049),
          field('rights', 'reader, writer, manager or comma-separated', 80)
        ]
      } as const;
      if (action && Object.hasOwn(modals, action)) {
        const [title, ...fields] = modals[action as keyof typeof modals];
        await input.showModal(
          new ModalBuilder()
            .setCustomId('dx:space:submit-' + action + ':' + key)
            .setTitle(title)
            .addComponents(...fields)
        );
        return;
      }
    }
    if (slash || (input.isModalSubmit() && !input.isFromMessage()))
      await input.deferReply({ flags: MessageFlags.Ephemeral });
    else await input.deferUpdate();
    if (channel !== forum && !(await board.postAccess(owner, channel, 'read')))
      throw new Error('This Board panel is unavailable here.');
    let name = panel.board,
      path = panel.path,
      prefix = panel.prefix ?? '',
      after = panel.after ?? '',
      page = panel.page ?? 0;
    const value = (key: string) => (input.isModalSubmit() ? input.fields.getTextInputValue(key) : '');
    const item =
      input.isStringSelectMenu() && /^\d+$/.test(input.values[0] ?? '')
        ? panel.choices?.[Number(input.values[0])]
        : undefined;
    const reply = (
      content: string,
      components: Rows,
      embeds: import('discord.js').APIEmbed[] = [],
      files: { name: string; attachment: Buffer }[] = []
    ) => input.editReply({ content, components, embeds, files, attachments: [], allowedMentions: { parse: [] } });
    const replyMessages = (content: string, components: Rows, messages: {
      author: string; id: string; text: string;
      participant?: { actor: string; picture: ReturnType<BoardService['pictures']['metadata']>; via: string | null; avatar?: string };
    }[], list = false) => {
      const files = new Map<string, { name: string; attachment: Buffer }>();
      const embeds = messages.map(({ id, author, text, participant }) => {
        const description = list ? compact(text || '(empty message)', messages.length > 3 ? 1050 : 1300) : text;
        if (!participant) return { title: list ? author + ' · ' + id : undefined, description };
        let icon = participant.avatar;
        if (!icon) {
          const picture = board.pictures.file(participant);
          const name = picture.sha256 + '.' + participant.picture.format;
          files.set(name, { name, attachment: picture.bytes });
          icon = 'attachment://' + name;
        }
        const label = (participant.via ? participant.via + ' via ' : '') + participant.actor + (list ? ' · ' + id : '');
        return { author: { name: compact(label, 256), icon_url: icon }, description };
      });
      return reply(content, components, embeds, [...files.values()]);
    };
    const attachment = (name: string, bytes: Buffer) => {
      const limits = config.artifacts ?? defaultArtifacts;
      if (bytes.length > Math.min(limits.maxFileBytes, limits.maxTotalBytes))
        throw new Error('This file exceeds the configured Discord attachment limit.');
      return { name: safeName(name), attachment: bytes };
    };
    if (input.isStringSelectMenu() && !item) throw new Error('Select an item from the displayed page.');
    if (action === 'submit-create') {
      name = (await spaces.create(reader, value('name'))).name;
      path = undefined;
    }
    if (action === 'boards') {
      name = undefined;
      path = undefined;
      after = '';
    }
    if (action === 'pick-board') {
      name = item;
      path = undefined;
      after = '';
      prefix = '';
    }
    if (action === 'channels') {
      path = undefined;
      after = '';
    }
    if (action === 'submit-filter') {
      prefix = value('prefix');
      path = undefined;
      after = '';
    }
    const openPersonalChannel = action === 'nav-pick' && item?.startsWith('c:');
    if (openPersonalChannel) {
      path = item!.slice(2);
      after = '';
    }
    if (action === 'pick-channel') {
      path = item;
      after = '';
    }
    if (action === 'next') after = panel.next ?? '';
    if (action === 'first') after = '0';
    if (action === 'latest') after = '';
    const recipient=slash ? input.options.getString('recipient') : undefined;
    if(recipient && (!name || !path))throw Error('Choose the Board and channel for this recipient.');
    if (!name) {
      if (path) throw new Error('Supply the Board name with a channel path.');
      const list = await spaces.list(reader, after),
        choices = list.items.map((b) => b.name),
        token = save({ choices, after, next: list.next ?? undefined });
      const rows: Rows = [];
      if (choices.length) rows.push(select('Choose a Board', 'pick-board', token, choices));
      const buttons = [button('Refresh', 'open', token)];
      if (list.next) buttons.push(button('More Boards', 'next', token));
      if (after) buttons.push(button('First page', 'boards', token));
      if (config.boardOperatorUserIds?.includes(owner)) buttons.push(button('Create Board', 'create', token));
      rows.push(row(...buttons));
      await reply(
        (choices.length ? '**Named Boards**' : 'No accessible named Boards on this page.') +
          (list.unavailableOwned.length
            ? '\nCheck the storage for ' + list.unavailableOwned.map((s) => escapeMarkdown(s)).join(', ') + '.'
            : ''),
        rows
      );
      return;
    }
    const info = await spaces.info(reader, name),
      base = { board: info.name, identity: info.id, prefix },
      heading = '**' + escapeMarkdown(info.name) + '**';
    if (panel.identity && panel.board === info.name && panel.identity !== info.id)
      throw new Error('This Board binding changed.');
    if (
      ['unread', 'read-channel', 'read-thread', 'mark-read', 'more-unread', 'follow-thread', 'mute-thread'].includes(
        action!
      )
    ) {
      let message = panel.message;
      if (action === 'read-channel') {
        path = item;
        message = undefined;
      }
      if (action === 'read-thread') message = item;
      if (action === 'mark-read') {
        if (!panel.readReceipt) throw Error('Reopen the unread view.');
        await spaces.markRead(reader, name, panel.readReceipt);
      }
      if ((action === 'follow-thread' || action === 'mute-thread') && path && message)
        await spaces.followThread(reader, name, path, message, action === 'follow-thread');
      const view = await spaces.unread(reader, name, path, message, action === 'more-unread' ? panel.next : undefined);
      const token = save({
        ...base,
        path,
        message,
        next: view.next ?? undefined,
        choices: view.items.map((v) => v.key),
        readReceipt: view.receipt
      });
      const rows: Rows = [];
      if (view.items.length && !message)
        rows.push(
          select(
            path ? 'Open an unread thread' : 'Open a channel with unread messages',
            path ? 'read-thread' : 'read-channel',
            token,
            view.items.map(
              (v) =>
                (path ? 'Thread #' : '') +
                v.key +
                ' · ' +
                (path ? v.forMe + ' for me' : v.unread + ' new · ' + v.forMe + ' for me')
            )
          )
        );
      const controls = [
        button(message ? 'Mark thread read' : path ? 'Mark channel read' : 'Mark all read', 'mark-read', token)
      ];
      if (view.subscription)
        controls.push(
          view.subscription.following
            ? button('Mute thread', 'mute-thread', token)
            : button('Follow thread', 'follow-thread', token)
        );
      if (view.next) controls.push(button('More', 'more-unread', token));
      if (action === 'more-unread') controls.push(button('First page', 'unread', token));
      rows.push(row(...controls));
      const back = message
        ? [button('Open message', 'message-page', token), button('Channel unread', 'unread', save({ ...base, path }))]
        : path
          ? [button('Channel', 'latest', token), button('Board unread', 'unread', save(base))]
          : [button('Channels', 'channels', token)];
      if (message && view.items[0])
        back.push(
          button('Open first unread reply', 'message-page', save({ ...base, path, message: view.items[0].first }))
        );
      rows.push(row(...back));
      const where = path ? ' · ' + escapeMarkdown(compact(path, 220)) : '';
      await reply(
        heading +
          where +
          (message ? ' · Thread #' + view.root : ' · Unread') +
          '\n' +
          (message
            ? view.forMe +
              (view.forMe === 1 ? ' reply' : ' replies') +
              ' for me · ' +
              (view.subscription?.following ? 'Following' : view.subscription?.mode === 'mute' ? 'Muted' : 'Not following')
            : view.unread +
              (view.unread === 1 ? ' new post' : ' new posts') +
              ' · ' +
              view.forMe +
              ' for me · ' +
              view.threads +
              (view.threads === 1 ? ' thread' : ' threads')),
        rows
      );
      return;
    }
    if (action === 'my-mentions' || action === 'older-mentions') {
      const notices = await spaces.mentions(reader, name, path, action === 'older-mentions' ? panel.next : undefined);
      const token = save({
        ...base,
        path,
        next: notices.next ?? undefined,
        choices: notices.items.map((m) => JSON.stringify([m.path, m.message, m.version]))
      });
      const rows: Rows = [];
      if (notices.items.length)
        rows.push(
          select(
            'Open a mention',
            'pick-mention',
            token,
            notices.items.map((m) => (m.seen ? 'Read' : 'New') + ' · ' + m.path + ' #' + m.message + ' · ' + m.excerpt)
          )
        );
      const buttons = [
        button('Refresh', 'my-mentions', token),
        button(path ? 'Channel' : 'Channels', path ? 'latest' : 'channels', token)
      ];
      if (notices.next) buttons.push(button('Older mentions', 'older-mentions', token));
      rows.push(row(...buttons));
      await reply(
        compact(
          heading +
            ' · My mentions' +
            (path ? ' · ' + escapeMarkdown(compact(path, 120)) : '') +
            '\n' +
            (notices.items
              .map(
                (m) =>
                  (m.seen ? 'Read' : 'New') +
                  ' · ' +
                  escapeMarkdown(compact(m.path, 36)) +
                  ' #' +
                  m.message +
                  ' · ' +
                  (m.reason === 'direct' ? 'Direct' : '@' + m.reason) +
                  ' · ' +
                  escapeMarkdown(compact(m.excerpt.replace(/\s+/g, ' '), 48))
              )
              .join('\n') || 'No mentions to show.'),
          1950
        ),
        rows
      );
      return;
    }
    if (action === 'pick-mention' && item) {
      const [target, id, version] = JSON.parse(item) as [string, string, number];
      await spaces.openMention(reader, name, target, id, version);
      path = target;
      panel.message = id;
      page = 0;
      action = 'message-page';
    }
    const referenceLabel = (r: { path: string; message?: string }) =>
      r.message ? 'Message ' + r.message + ' in #' + r.path : '#' + r.path;
    let opened: Awaited<ReturnType<typeof spaces.openReference>> | undefined;
    let returnToSource: string | undefined;
    if ((action === 'references' || action === 'next-references') && path && panel.message) {
      const refs = await spaces.references(
        reader,
        name,
        path,
        panel.message,
        action === 'next-references' ? panel.next : undefined
      );
      const state = { ...base, path, message: panel.message, page: panel.page, filePage: panel.filePage };
      const token = save({ ...state, choices: refs.items.map((r) => r.key), next: refs.next ?? undefined });
      const rows: Rows = [];
      if (refs.items.length)
        rows.push(select('Open a linked destination', 'pick-reference', token, refs.items.map(referenceLabel)));
      const buttons = [button('Source message', 'message-page', save(state))];
      if (action === 'next-references') buttons.push(button('First links', 'references', save(state)));
      if (refs.next) buttons.push(button('More links', 'next-references', token));
      rows.push(row(...buttons));
      await reply(
        heading +
          (refs.items.length ? ' · Links in message ' + panel.message : ' · No available links in this message.'),
        rows
      );
      return;
    }
    if ((action === 'pick-reference' || action === 'open-reference') && path && panel.message) {
      const link = action === 'pick-reference' ? item : panel.reference;
      if (!link) throw new Error('Reopen the source message.');
      opened = await spaces.openReference(reader, name, path, panel.message, link);
      returnToSource = save({ ...base, path, message: panel.message, page: panel.page, filePage: panel.filePage });
      path = opened.path;
      after = '';
      page = 0;
      panel.page = 0;
      panel.filePage = 0;
      if (opened.kind === 'message') {
        panel.message = opened.message.id;
        action = 'message-page';
      } else action = 'latest';
    }
    const manager = info.can['*']?.includes('manage');
    const nav = save({ ...base, path });
    if(action==='member-profile' && path && item && profileActor(item)) {
      await showProfile(input,board,{kind:'participantProfile',target:item,board:name,identity:info.id,path,back:'dx:space:members:'+nav});
      return;
    }

    if (!openPersonalChannel && (action?.startsWith('nav-') || action?.startsWith('submit-nav-'))) {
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
    if(action?.startsWith('analytics-')) {
      const view=analyticsView(action), report=await spaces.analytics(owner,name,path||undefined,view.from,view.to);
      const scope=path?'Named channel '+escapeMarkdown(path):'Readable channels on '+escapeMarkdown(name);
      const content=analyticsContent(report,view,scope)+
        (report.coverage.archivedMessagesWithoutMentionRecords?' · Imported messages lack recorded mentions.':'')+
        (report.coverage.uploadsUsingPublicationTime?' · Some upload times use the first visible publication.':'');
      await reply(content,analyticsControls(view,
        (id,label,selected)=>button(label,id,nav).setStyle(selected?ButtonStyle.Primary:ButtonStyle.Secondary),
        button('Back',path?'latest':'channels',nav)));
      return;
    }
    if (action === 'submit-schema') {
      if (!manager) throw new Error('Manage permission is required.');
      const id = value('id').trim(),
        identity = parseSchemaId(id);
      if (!identity) throw new Error('Use a schema ID such as review@1.');
      const schema = JSON.parse(value('json'));
      const invalid = checkDefinition(schema);
      if (invalid) throw new Error(invalid);
      const token = save({ ...base, schemaDraft: { ...identity, schema } });
      await input.editReply({
        content: heading + ' · Register `' + id + '` for every reader of this Board? This version is permanent.',
        files: [attachment('definition.json', Buffer.from(JSON.stringify(schema, null, 2)))],
        embeds: [],
        attachments: [],
        components: [row(button('Register this version', 'apply-schema', token), button('Schemas', 'schemas', nav))],
        allowedMentions: { parse: [] }
      });
      return;
    }
    if (action === 'apply-schema' || action === 'pick-schema') {
      const result =
        action === 'pick-schema'
          ? await spaces.schema(reader, name, item!)
          : panel.schemaDraft && (await spaces.registerSchema(reader, name, panel.schemaDraft));
      if (!result) throw new Error('Reopen the schema preview.');
      const entry = result.schema;
      await input.editReply({
        content: heading + ' · `' + entry.id + '`' + (entry.builtIn ? ' · Built in' : ''),
        files: [attachment(entry.id + '.json', Buffer.from(JSON.stringify(entry.schema, null, 2)))],
        embeds: entry.description ? [{ description: entry.description }] : [],
        attachments: [],
        components: [row(button('Schemas', 'schemas', nav))],
        allowedMentions: { parse: [] }
      });
      return;
    }
    if (['schemas', 'next-schemas', 'prev-schemas'].includes(action!)) {
      const { schemas } = await spaces.schemas(reader, name);
      if (action === 'next-schemas') page++;
      if (action === 'prev-schemas') page--;
      page = Math.max(0, Math.min(page, Math.ceil(schemas.length / 20) - 1));
      const choices = schemas.slice(page * 20, (page + 1) * 20).map((s) => s.id);
      const token = save({ ...base, page, choices });
      const controls = [button('Channels', 'channels', nav)];
      if (manager) controls.push(button('Register schema', 'schema', token));
      if (page > 0) controls.push(button('Previous', 'prev-schemas', token));
      if ((page + 1) * 20 < schemas.length) controls.push(button('Next', 'next-schemas', token));
      await reply(heading + ' · Schemas', [select('Open a schema', 'pick-schema', token, choices), row(...controls)]);
      return;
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
      (recipient || ['recipients', 'more-recipients', 'submit-find-recipient', 'pick-recipient'].includes(action!))
    ) {
      const view = await recipientPanel(
        spaces,
        reader,
        name,
        path,
        recipient ? 'pick-recipient' : action!,
        { ...panel, identity: info.id },
        recipient ?? item,
        action === 'submit-find-recipient' ? value('query') : '',
        save
      );
      await reply(view.content, view.rows);
      return;
    }
    if (action === 'submit-write-reply' && path && panel.message && input.isModalSubmit()) {
      const sent = await spaces.reply({...reader,context:channel},name,path,panel.message,value('body'),input.id,
        submittedProfile(input,panel.profileNames));
      panel.message = sent.id;
      action = 'message-page';
      page = 0;
    }
    if (action === 'submit-write-recipient' && path) {
      if (!panel.recipient) throw Error('Choose a channel recipient.');
      const sent = await spaces.post({...reader, context:channel}, name, path, value('body'), input.id, panel.recipient, input.isModalSubmit() ? submittedProfile(input,panel.profileNames) : undefined);
      panel.message = sent.id;
      action = 'message-page';
      page = 0;
    }
    if (action === 'submit-write' && path) {
      const sent = await spaces.post({...reader, context:channel}, name, path, value('body'), input.id, undefined, input.isModalSubmit() ? submittedProfile(input,panel.profileNames) : undefined);
      if (sent.unresolved?.length) {
        const names = compact(sent.unresolved.map(n => escapeMarkdown(n)).join(', '), 200);
        mentionFeedback = '\nNo recipient resolved for ' + names + '. Use **Mention someone** to choose an account.';
      }
      after = '';
    }
    if (action === 'submit-grant' || action === 'pick-grant') {
      if (!manager) throw new Error('Manage permission is required.');
      const policy = await spaces.policy(reader, name);
      const selected = policy.grants.find((g) => g.id === item && !g.protected);
      if (action === 'pick-grant' && !selected) throw new Error('Reopen the grant list.');
      const approval =
        action === 'submit-grant'
          ? {
              action: 'grant' as const,
              version: policy.version,
              target: value('target').trim(),
              pattern: value('pattern').trim(),
              rights: value('rights').trim()
            }
          : { action: 'revoke' as const, version: policy.version, id: item! };
      const detail =
        approval.action === 'grant'
          ? 'Grant `' +
            escapeMarkdown(approval.rights) +
            '` to `' +
            escapeMarkdown(approval.target) +
            '` on `' +
            escapeMarkdown(approval.pattern) +
            '`. Grants at the same specificity combine.'
          : 'Revoke `' +
            approval.id +
            '` for `' +
            selected!.principals.join(', ') +
            '` on `' +
            Object.keys(selected!.can).join(', ') +
            '`. Other matching grants still apply.';
      await reply(
        heading + ' · Review access change',
        [
          row(
            button(approval.action === 'grant' ? 'Apply grant' : 'Revoke grant', 'apply', save({ ...base, approval })),
            button('Back', 'grants', nav)
          )
        ],
        [{ description: detail }]
      );
      return;
    }
    if (action === 'apply') {
      const a = panel.approval;
      if (!a) throw new Error('Open a grant preview first.');
      if (a.action === 'grant')
        await spaces.grant(reader, name, a.pattern, a.target, a.rights, 'space-preview:' + key, a.version);
      else await spaces.revoke(reader, name, a.id, 'space-preview:' + key, a.version);
    }
    if (['grants', 'apply', 'more-grants', 'previous-grants'].includes(action!)) {
      const all = await spaces.grants(reader, name);
      if (action === 'more-grants') page++;
      if (action === 'previous-grants') page--;
      page = Math.max(0, Math.min(page, Math.ceil(all.length / 6) - 1));
      const group = all.slice(page * 6, page * 6 + 6),
        removable = group.filter((g) => !g.protected),
        token = save({ ...base, page, choices: removable.map((g) => g.id) });
      const labels = group.map(
        (g) =>
          '`' +
          g.id +
          '` ' +
          g.principals.map((p) => '`' + p + '`').join(', ') +
          ' · ' +
          Object.entries(g.can)
            .map(([p, v]) => '`' + p + '` ' + (v === 'all' ? 'all' : v.join(', ') || 'closed'))
            .join(' · ')
      );
      const rows: Rows = [];
      if (removable.length)
        rows.push(
          select(
            'Review a grant to revoke',
            'pick-grant',
            token,
            removable.map((g) => g.id + ' · ' + g.principals.join(', '))
          )
        );
      const buttons = [button('Grant access', 'grant', token), button('Channels', 'channels', token)];
      if (page > 0) buttons.push(button('Previous grants', 'previous-grants', token));
      if ((page + 1) * 6 < all.length) buttons.push(button('More grants', 'more-grants', token));
      rows.push(row(...buttons));
      await reply(
        heading + ' · Grants',
        rows,
        labels.map((l) => ({ description: l }))
      );
      return;
    }
    if (!path) {
      const list = await spaces.channels(reader, name, prefix, after),
        token = save({ ...base, after, next: list.next ?? undefined, choices: list.items }),
        rows: Rows = [];
      if (list.items.length) rows.push(select('Choose a channel', 'pick-channel', token, list.items.map(p=>list.archived.includes(p)?'Archived · '+p:p)));
      const navs = [
        button('Boards', 'boards', token),
        button('Filter', 'filter', token),
        button('Schemas', 'schemas', token)
      ];
      if (list.next) navs.push(button('More channels', 'next', token));
      if (after) navs.push(button('First page', 'channels', token));
      rows.push(row(...navs));
      const controls: ButtonBuilder[] = [button('My channels', 'nav-home', token),button('My mentions','my-mentions',token)];
      if (Object.values(info.can).some((c) => c.includes('post')))
        controls.push(button('Create channel', 'channel', token));
      if(config.boardOperatorUserIds?.includes(owner))controls.push(button('Board analytics','analytics-7-summary',token));
      if (manager) controls.push(button('Manage grants', 'grants', token));
      rows.push(row(...controls),row(button('Unread','unread',token)));
      await reply(
        heading +
          ' · Channels' +
          (prefix ? ' matching `' + prefix + '`' : '') +
          (list.items.length ? '' : '\nNo readable channels on this page.'),
        rows
      );
      return;
    }
    const rights = opened?.rights ?? await spaces.explain(reader, name, path);
    const back = row(button('Channel', 'latest', nav), button('Channels', 'channels', nav));
    if (
      [
        'members',
        'more-members',
        'member-audience',
        'join-channel',
        'leave-channel',
        'submit-add-member',
        'remove-member',
        'apply-member'
      ].includes(action!)
    ) {
      if (action === 'apply-member') {
        const draft = panel.memberChange;
        if (!draft) throw Error('Open Members again.');
        await spaces.memberChange(reader, name, path, draft.target, draft.join, {
          expected: draft.version,
          request: input.id
        });
      }
      if (['join-channel', 'leave-channel', 'submit-add-member', 'remove-member'].includes(action!)) {
        let target = action === 'remove-member' ? item : action === 'submit-add-member' ? value('target').trim() : actor;
        if (!target) throw Error('Select a channel member.');
        if (/^\d{15,20}$/.test(target)) target = 'discord:' + target;
        const join = action === 'submit-add-member' || action === 'join-channel';
        const member = await spaces.memberChange(reader, name, path, target, join);
        if (member.joined === join) throw Error(join ? 'Already a channel member.' : 'This person has already left.');
        const token = save({ ...base, path, memberChange: { target, join, version: member.version } });
        const label = join ? 'Join' : 'Leave',
          other = target !== actor;
        await reply(
          heading +
            ' · ' +
            escapeMarkdown(path) +
            '\n' +
            (join ? 'Add ' : 'Remove ') +
            escapeMarkdown(target) +
            (join ? ' to the channel roster?' : ' from the channel roster?') +
            ' Existing access grants still apply.',
          [
            row(
              button(
                other ? (join ? 'Confirm add' : 'Confirm removal') : 'Confirm ' + label.toLowerCase(),
                'apply-member',
                token
              ),
              button('Back', 'members', nav)
            )
          ]
        );
        return;
      }
      const group = action === 'member-audience' ? item : action === 'more-members' ? panel.memberGroup : '';
      const list = await spaces.members(reader, name, path, action === 'more-members' ? panel.next : '', group);
      const choices = list.items.filter((m) => m.canRemove && m.actor !== actor).map((m) => m.actor);
      const token = save({ ...base, path, next: list.next ?? undefined, memberGroup: group, choices });
      const rows: Rows = [];
      const audience = ['all', 'humans', 'agents', 'myagents'];
      const audienceToken = save({ ...base, path, choices: audience });
      rows.push(
        select(
          'Preview a group audience',
          'member-audience',
          audienceToken,
          audience.map((value) => '@' + value)
        )
      );
      if (group) {
        const buttons = [button('Members', 'members', nav)];
        if (list.next) buttons.push(button('More members', 'more-members', token));
        rows.push(row(...buttons));
        await reply(
          heading +
            ' · ' +
            escapeMarkdown(path) +
            ' · @' +
            group +
            ' audience\n' +
            (list.items
              .map((m) => (m.actor.startsWith('discord:') ? '<@' + m.actor.slice(8) + '>' : escapeMarkdown(m.actor)))
              .join('\n') || 'No eligible recipients.'),
          rows
        );
        return;
      }
      const profiles=[...new Set([actor,...list.items.map(m=>m.actor).filter(profileActor)])];
      rows.push(select('Open participant profile','member-profile',save({...base,path,choices:profiles}),profiles));
      if (choices.length) rows.push(select('Remove a member', 'remove-member', token, choices));
      const buttons = [button('Channel info', 'channel-info', nav)];
      if (list.canLeave) buttons.push(button('Leave channel', 'leave-channel', token));
      if (!list.self.joined && list.canJoin) buttons.push(button('Join channel', 'join-channel', token));
      if (list.canAdd) buttons.push(button('Add member', 'add-member', token));
      if (list.next) buttons.push(button('More members', 'more-members', token));
      rows.push(row(...buttons));
      if (action === 'more-members') rows.push(row(button('First page', 'members', nav)));
      await reply(
        heading +
          ' · ' +
          escapeMarkdown(path) +
          ' · Members\n' +
          (list.items
            .map(
              (m) =>
                (m.actor.startsWith('discord:') ? '<@' + m.actor.slice(8) + '>' : escapeMarkdown(m.actor)) +
                (m.actor === actor ? ' (you)' : '') +
                ' · joined <t:' +
                Math.floor(m.addedAt / 1000) +
                ':d>'
            )
            .join('\n') || 'No visible members.'),
        rows
      );
      return;
    }
    if (['channel-info','archive-preview','reopen-preview','confirm-archive'].includes(action!)) {
      if (action === 'confirm-archive') {
        if (!panel.archiveChange) throw Error('Open Channel info again.');
        await spaces.changeArchive(reader,name,path,panel.archiveChange.revision,panel.archiveChange.archived,input.id);
      }
      const info = await spaces.channelInfo(reader,name,path);
      const title = heading + ' · ' + '`' + compact(path,300) + '`';
      if (action === 'archive-preview' || action === 'reopen-preview') {
        const archived = action === 'archive-preview';
        if (!info.canArchive || info.archived === archived) throw Error('Channel access or state changed. Reopen Channel info.');
        const token=save({...base,path,archiveChange:{revision:info.revision,archived}});
        const note=archived ? 'History and files stay readable. New posts and uploads stop. A scheduled send attempted while archived ends its schedule. A pending send first processed after reopening can still run.'
          : 'Members, agents and integrations with current grants can publish again. Schedules that already ended stay ended.';
        await reply(title + '\n' + note, [row(button(archived?'Confirm archive':'Confirm reopen','confirm-archive',token),button('Back','channel-info',nav))]);
        return;
      }
      const buttons=[button('Channel','latest',nav),button('Members','members',nav),button('My mentions','my-mentions',nav),button('Unread','unread',nav)];
      if (info.canArchive) buttons.push(button(info.archived?'Reopen channel':'Archive channel',info.archived?'reopen-preview':'archive-preview',nav));
      const creator=info.createdBy ? escapeMarkdown(compact(info.createdBy,120)) : 'Unknown';
      await reply(title + '\n' + (info.archived?'Archived · Read-only':'Open') + ' · Revision ' + info.revision +
        '\nBoard operators can designate read-only agents to observe this channel, including its history and files.' +
        '\nCreated by ' + creator + (info.createdAt?' · <t:'+Math.floor(info.createdAt/1000)+':d>':'') +
        (info.changedAt?'\nLast changed by '+escapeMarkdown(compact(info.changedBy!,120))+' · <t:'+Math.floor(info.changedAt/1000)+':R>':''),[row(...buttons)]);
      return;
    }
    if (action === 'preview-export') {
      const report = await spaces.previewExport(reader, name, path);
      const token = save({ ...base, path, exportConfirmation: report.expected });
      const { messages, reactions, authors, attachments, storageFiles, document } = report.counts;
      await reply(
        heading +
          ' · Export ' +
          escapeMarkdown(path) +
          '\n' +
          messages +
          ' messages · ' +
          reactions +
          ' reactions · ' +
          authors +
          ' authors · ' +
          (attachments + storageFiles) +
          ' files · ' +
          document +
          ' channel documents. The ZIP contains this shared channel’s history. Anyone with a copy can read it.' +
          (report.unavailableUploadDates
            ? '\n' +
              report.unavailableUploadDates +
              ' older files use the first visible post date and an unknown uploader.'
            : ''),
        [row(button('Download ZIP', 'download-export', token), button('Channel', 'latest', nav))]
      );
      return;
    }
    if (action === 'download-export' && panel.exportConfirmation) {
      const response = await spaces.exportResponse(reader, name, path, panel.exportConfirmation, channel);
      const limits = config.artifacts ?? defaultArtifacts;
      if (Number(response.headers.get('content-length')) > Math.min(limits.maxFileBytes, limits.maxTotalBytes)) {
        await response.body?.cancel();
        throw Error(
          'This ZIP exceeds the Discord upload limit. Use diswarm board space preview-export, then space export-history with your operator credential and --output PATH.'
        );
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      await input.editReply({
        content: heading + ' · ' + escapeMarkdown(path),
        embeds: [],
        attachments: [],
        files: [attachment('channel-history.zip', bytes)],
        components: [back],
        allowedMentions: { parse: [] }
      });
      return;
    }
    if (action === 'submit-prepare-import' || action === 'apply-import') {
      const apply = action === 'apply-import';
      if (apply && !panel.transfer) throw Error('Preview the history import first.');
      const digest = apply ? panel.transfer!.digest : value('digest').trim();
      const document = apply ? '' : value('document').trim().toLowerCase();
      if (!['', 'keep', 'import'].includes(document)) throw Error('Choose import or keep for the channel document.');
      const keepDoc = apply ? panel.transfer!.keepDoc : document === 'keep';
      const report = await spaces.transferHistory(
        reader,
        name,
        path,
        digest,
        apply ? panel.transfer!.expected : undefined,
        keepDoc
      );
      const buttons = [button('Channel', 'latest', nav)];
      if (!apply && !report.blockers.length && !report.alreadyImported) {
        const token = save({ ...base, path, transfer: { digest, expected: report.expected, keepDoc } });
        buttons.unshift(button('Import this history', 'apply-import', token));
      }
      const counts = report.counts;
      const status = report.applied
        ? 'History imported'
        : report.alreadyImported
          ? 'Previously imported'
          : 'Preview history import';
      await input.editReply({
        content:
          heading +
          ' · ' +
          status +
          '\n' +
          escapeMarkdown(report.source.channel_name) +
          ' → ' +
          escapeMarkdown(path) +
          '\n' +
          counts.messages +
          ' messages · ' +
          counts.authors +
          ' historical authors · ' +
          counts.reactions +
          ' reactions' +
          '\n' +
          (counts.attachments + counts.storageFiles) +
          ' files · ' +
          counts.bytes +
          ' bytes · ' +
          report.document +
          '\nHistory is visible to channel readers. Imported authors receive no access or notifications.' +
          (report.blockers.length ? '\n' + report.blockers.join(' ') : ''),
        attachments: [],
        embeds: [],
        components: [row(...buttons)],
        allowedMentions: { parse: [] },
        files: [attachment('history-import.json', Buffer.from(JSON.stringify(report, null, 2)))]
      });
      return;
    }
    if (action === 'submit-search-archive' || action === 'more-archive') {
      const query = action === 'more-archive' ? panel.search! : value('query');
      const matches = await spaces.searchHistory(
        reader,
        name,
        path,
        query,
        action === 'more-archive' ? panel.next : undefined
      );
      const token = save({
        ...base,
        path,
        choices: matches.items.map((m) => m.id),
        search: query,
        next: matches.next ?? undefined
      });
      const controls: Rows = [];
      if (matches.items.length)
        controls.push(
          select(
            'Open a message',
            'pick-message',
            token,
            matches.items.map((m) => m.id + ' · ' + m.author)
          )
        );
      controls.push(
        matches.next ? row(button('More results', 'more-archive', token), button('Channel', 'latest', nav)) : back
      );
      await reply(
        heading + ' · ' + (matches.items.length ? 'Imported history' : 'No matching imported messages.'),
        controls,
        matches.items.map((m) => ({ title: m.id, description: compact(m.text, 1100) }))
      );
      return;
    }
    if (action === 'submit-new-watcher') {
      const spec = watchSpec({
        id: value('id').trim(),
        event: value('event').trim(),
        label: value('label').trim(),
        reply: value('reply')
      });
      const p = await spaces.previewWatcher(reader, name, path, spec);
      const token = save({ ...base, path, watchPreview: { spec, expected: p.expected, request: 'watch:' + input.id } });
      await reply(
        heading + ' · Preview watcher `' + spec.id + '`',
        [row(button('Enable watcher', 'apply-watcher', token), button('Watchers', 'watchers', nav))],
        [
          {
            title: 'Trigger',
            description:
              spec.event +
              ' in `' +
              compact(path, 300) +
              '`' +
              (spec.label ? ' · ' + escapeMarkdown(spec.label) : '') +
              '. ' +
              p.sample.length +
              ' matching events in the recent sample.'
          },
          { title: 'Reply in the same thread · Board only', description: escapeMarkdown(spec.reply) },
          {
            title: 'Access and delivery',
            description:
              'Uses a dedicated profile with read, post and label rights in this channel. Starts with future events. Stops a repeated watcher, a fifth step, or a ninth reply to one event.'
          }
        ]
      );
      return;
    }
    if (action === 'watchers' || action === 'more-watchers') {
      const page = await spaces.listWatchers(reader, name, path, action === 'more-watchers' ? panel.next : undefined);
      const token = save({ ...base, path, next: page.next ?? undefined, choices: page.items.map((w) => w.generation) });
      const rows: Rows = [],
        buttons = [...(rights.archived ? [] : [button('Add watcher', 'new-watcher', token)]), button('Channel', 'latest', nav)];
      if (page.next) buttons.push(button('More watchers', 'more-watchers', token));
      if (action === 'more-watchers') buttons.push(button('Newest', 'watchers', token));
      if (page.items.length)
        rows.push(
          select(
            'Inspect a watcher',
            'pick-watcher',
            token,
            page.items.map((w) => w.spec.id + ' · ' + w.state + ' · ' + w.generation.slice(0, 8))
          )
        );
      rows.push(row(...buttons));
      await reply(
        heading +
          ' · Watchers · `' +
          compact(path, 300) +
          '`' +
          (page.items.length ? '' : ' · No watchers configured.'),
        rows
      );
      return;
    }
    if (
      [
        'pick-watcher',
        'older-effects',
        'apply-watcher',
        'inspect-watcher',
        'stop-watcher',
        'apply-stop-watcher',
        'submit-wake-watcher',
        'apply-wake-watcher'
      ].includes(action!)
    ) {
      let gen = action === 'pick-watcher' ? item : panel.watcher;
      if (action === 'apply-watcher') {
        const p = panel.watchPreview;
        if (!p) throw Error('Reopen the watcher preview.');
        gen = (await spaces.installWatcher(reader, name, path, p.spec, p.expected, p.request)).generation;
      }
      if (!gen) throw Error('Reopen the watcher.');
      let notice = '';
      if (action === 'apply-stop-watcher') await spaces.stopWatcher(reader, name, path, gen);
      if (action === 'apply-wake-watcher') {
        const p = panel.reminder;
        if (!p) throw Error('Reopen the reminder preview.');
        const wake = await spaces.remindWatcher(reader, name, path, gen, p.delay, p.text, p.request);
        notice = ' · Reminder ' + wake.id;
      }
      const w = await spaces.inspectWatcher(
          reader,
          name,
          path,
          gen,
          action === 'older-effects' ? panel.next : undefined
        ),
        token = save({ ...base, path, watcher: gen, next: w.next ?? undefined });
      if (action === 'submit-wake-watcher') {
        const delay = value('delay'),
          text = value('body');
        const preview = scheduleDraft(text, delay, '', '', 'board');
        if (!/^\d+(?:\.\d+)?[smhd]$/.test(delay)) throw Error('Use a relative delay such as 30m.');
        const k = save({ ...base, path, watcher: gen, reminder: { delay, text, request: 'wake:' + input.id } });
        await reply(
          heading + ' · Confirm reminder for `' + w.spec.id + '`',
          [row(button('Schedule reminder', 'apply-wake-watcher', k), button('Back', 'inspect-watcher', token))],
          [
            {
              title: 'Board-only post in ' + compact(path, 180),
              description: compact(escapeMarkdown(preview.text), 3500)
            },
            {
              title: 'When',
              description: delay + ' after confirmation. The watcher can respond to its own scheduled post.'
            }
          ]
        );
        return;
      }
      if (action === 'stop-watcher') {
        await reply(heading + ' · Stop `' + w.spec.id + '` and withdraw its channel grant?', [
          row(button('Confirm stop', 'apply-stop-watcher', token), button('Back', 'inspect-watcher', token))
        ]);
        return;
      }
      const buttons = [button('Refresh', 'inspect-watcher', token), button('Watchers', 'watchers', nav)];
      if (!rights.archived && w.state === 'active' && w.spec.event === 'message.posted')
        buttons.unshift(button('Schedule a reminder', 'wake-watcher', token));
      if (w.state !== 'stopped') buttons.push(button('Stop watcher', 'stop-watcher', token));
      if (w.next) buttons.push(button('Older matches', 'older-effects', token));
      await reply(
        heading + ' · `' + w.spec.id + '` · ' + w.state + notice,
        [row(...buttons)],
        [
          {
            title: 'Trigger and reply',
            description:
              w.spec.event +
              (w.spec.label ? ' · ' + escapeMarkdown(w.spec.label) : '') +
              '\n' +
              compact(escapeMarkdown(w.spec.reply), 3000)
          },
          {
            title: 'Recent matches',
            description:
              w.effects
                .map(
                  (e) =>
                    e.state +
                    ' · message ' +
                    e.source +
                    (e.message ? ' → ' + e.message : '') +
                    ' · ' +
                    compact(e.reason ? escapeMarkdown(e.reason) : e.chain.join(' → '), 96)
                )
                .join('\n') || 'No matches yet.'
          },
          ...(w.detail ? [{ title: 'Status', description: escapeMarkdown(w.detail) }] : [])
        ]
      );
      return;
    }
    if (action === 'submit-rule' || action === 'remove-rule') {
      const change = postingRule(
        action === 'remove-rule'
          ? { id: item, action: 'remove' }
          : {
              id: value('id').trim(),
              source: value('source').trim(),
              prefix: value('prefix'),
              action: value('action').trim(),
              value: value('value')
            }
      );
      const preview = await spaces.previewRule(reader, name, path, change);
      const token = save({
        ...base,
        path,
        rulePreview: { change, version: preview.version, request: 'posting-rule:' + input.id }
      });
      const matches = preview.samples.filter((s) => s.matched.length);
      await reply(
        heading + ' · Preview posting rules for `' + compact(path, 300) + '`',
        [
          row(
            button('Apply this change', 'apply-rule', token),
            button('Try a message', 'rule-sample', token),
            button('Back', 'rules', nav)
          )
        ],
        [
          {
            title: 'Change to revision ' + preview.version,
            description: change.action === 'remove' ? 'Remove `' + change.id + '`.' : describeRule(change)
          },
          ...(preview.previous ? [{ title: 'Current rule', description: describeRule(preview.previous) }] : []),
          {
            title: 'Preview using recent messages',
            description:
              'Treated ' +
              preview.samples.length +
              ' visible messages as new ' +
              preview.source +
              ' posts. The proposed rules matched ' +
              matches.length +
              ' and would decline ' +
              matches.filter((s) => s.rejected).length +
              '.' +
              (matches.length ? ' Matched message IDs: ' + matches.map((s) => s.id).join(', ') + '.' : '')
          },
          {
            title: 'Order after applying',
            description: preview.rules.map((r) => r.id).join(' → ') || 'No posting rules.'
          }
        ]
      );
      return;
    }
    if (action === 'submit-rule-sample') {
      const p = panel.rulePreview;
      const result = await spaces.testRules(
        reader,
        name,
        path,
        value('source'),
        value('kind'),
        value('body'),
        p?.change,
        p?.version
      );
      const token = save({ ...base, path, rulePreview: p });
      const buttons = [button('Try another', 'rule-sample', token), button('Posting rules', 'rules', nav)];
      if (p) buttons.unshift(button('Apply this change', 'apply-rule', token));
      await reply(
        heading + ' · Sample result · ' + (result.rejection ? 'Declined' : 'Accepted'),
        [row(...buttons)],
        [
          {
            title: result.rejection ? 'Author receives' : 'Resulting text',
            description: compact(escapeMarkdown(result.rejection ?? result.text), 3000)
          },
          { title: 'Matched rules', description: result.matched.join(' → ') || 'None' },
          ...(Object.keys(result.labels).length
            ? [{ title: 'Labels to add', description: compact(escapeMarkdown(JSON.stringify(result.labels)), 1000) }]
            : [])
        ]
      );
      return;
    }
    if (action === 'rules' || action === 'apply-rule' || action === 'rule-history') {
      let applied = '';
      if (action === 'apply-rule') {
        const draft = panel.rulePreview;
        if (!draft) throw Error('Reopen the rule preview.');
        const result = await spaces.applyRule(reader, name, path, draft.version, draft.change, draft.request);
        applied = ' · Saved revision ' + result.version;
      }
      const current = await spaces.rules(reader, name, path);
      const token = save({ ...base, path, choices: current.rules.map((r) => r.id) });
      if (action === 'rule-history') {
        await reply(
          heading + ' · Posting rule history',
          [row(button('Posting rules', 'rules', nav))],
          [
            {
              description:
                current.history
                  .map(
                    (h) =>
                      'Revision ' +
                      h.version +
                      ' · ' +
                      h.change.action +
                      ' `' +
                      h.change.id +
                      '` · ' +
                      escapeMarkdown(h.actor) +
                      ' · <t:' +
                      Math.floor(h.changedAt / 1000) +
                      ':R>'
                  )
                  .join('\n') || 'No changes yet.'
            }
          ]
        );
        return;
      }
      const controls: Rows = [
        row(
          button('Add or replace rule', 'rule', token),
          button('Try a message', 'rule-sample', token),
          button('History', 'rule-history', token),
          button('Channel', 'latest', nav)
        )
      ];
      if (current.rules.length)
        controls.push(
          select(
            'Preview removing a rule',
            'remove-rule',
            token,
            current.rules.map((r) => r.id)
          )
        );
      await reply(
        heading + ' · Posting rules · `' + compact(path, 300) + '` · revision ' + current.version + applied,
        controls,
        [
          {
            description:
              current.rules
                .map(describeRule)
                .map((s) => compact(s, 230))
                .join('\n') || 'No posting rules in this channel.'
          }
        ]
      );
      return;
    }
    if (action === 'submit-install') {
      if (!manager) throw new Error('Manage permission is required.');
      const spec = {
        key: value('key').trim(),
        platform: value('platform').trim(),
        agent: value('agent').trim(),
        channel: path,
        destination: value('destination').trim()
      };
      checkInstallation(spec);
      const policy = await spaces.policy(reader, name);
      const token = save({ ...base, path, installation: { spec, version: policy.version } });
      await reply(
        heading + ' · Review integration',
        [row(button('Approve integration', 'apply-install', token), button('Back', 'integrations', nav))],
        [
          {
            title: 'Installation',
            description: '`' + spec.key + '` · ' + spec.platform + ' · agent `' + escapeMarkdown(spec.agent) + '`'
          },
          {
            title: 'Audience and capabilities',
            description:
              'Read and write `' +
              compact(path, 500) +
              '`, watch its events, import attributed messages and access this installation’s raw inbox.'
          },
          {
            title: 'Outbound destination',
            description:
              spec.destination === '-'
                ? 'Outbound attachment and delivery receipts are disabled.'
                : spec.destination === spec.key + ':*'
                  ? 'Every destination under ' + escapeMarkdown(spec.key)
                  : escapeMarkdown(spec.destination)
          }
        ]
      );
      return;
    }
    if (action === 'linear-mirror-settings' || action==='start-linear-mirror' || action==='stop-linear-mirror' || action==='retry-linear-mirror') {
      const linear=panel.linear;
      if(!linear||linear.mirrorVersion===undefined)throw Error('Reopen the installation.');
      const mirrorAction=action==='start-linear-mirror'?'start':action==='stop-linear-mirror'?'stop':'retry';
      if(action!=='linear-mirror-settings')await spaces.changeLinearMirror({...reader,context:channel},name,{key:linear.key,channel:path,grant:linear.grant},linear.mirrorVersion,mirrorAction);
      const spec=(await spaces.integrationStatus({...reader,context:channel},name,path)).find(s=>s.key===linear.key);
      const mirror=spec?.linearMirror;
      if(!mirror||spec.grant!==linear.grant||!manager)throw Error('Reopen the installation.');
      const token=save({...base,path,linear:{...linear,mirrorVersion:mirror.version}});
      const buttons=[mirror.enabled?button('Stop mirroring','stop-linear-mirror',token):button('Start mirroring','start-linear-mirror',token)];
      if(mirror.enabled&&mirror.counts.failed)buttons.push(button('Retry failed deliveries','retry-linear-mirror',token));
      buttons.push(button('Refresh','linear-mirror-settings',token),button('Integrations','integrations',nav));
      await reply(heading+' · Linear mirror', [row(...buttons)], [{title:mirror.enabled?'Mirroring to '+compact(path,180):'Mirror Linear into '+compact(path,180)+'?',
        description:'Issue descriptions and comments from the configured team will be visible to everyone with access to this Board channel. Local replies stay on the Board.'+
          '\nTeam: `'+mirror.teamId+'`\nWorkspace: `'+mirror.organizationId+'`\nWebhook path: `'+mirror.endpoint+'`'+(mirror.online?'':'\nListener offline. The host is retrying.')+(Object.keys(mirror.counts).length?'\n'+Object.entries(mirror.counts).map(([state,n])=>state+' '+n).join(' · '):'')}]);
      return;
    }
    if (action === 'submit-linear-source' || action === 'next-linear' || action === 'pick-linear-issue') {
      const linear = panel.linear;
      const target = action === 'submit-linear-source' ? value('target') : action === 'pick-linear-issue' ? item : linear?.target;
      if (!linear || !target) throw Error('Reopen the Linear installation.');
      const result = await spaces.linearRead({...reader,context:channel},name,{key:linear.key,grant:linear.grant,channel:path},
        target,action === 'next-linear' ? linear.cursor : undefined);
      const issue = result.kind === 'issue' ? result.issue : undefined;
      const issues = result.kind === 'issue' ? [] : result.issues;
      const token = save({...base,path,linear:{...linear,target,cursor:result.next ?? undefined},choices:issues.map(i=>i.id)});
      const rows: Rows = [];
      if (issues.length) rows.push(select('Open a Linear issue','pick-linear-issue',token,issues.map(i => compact(i.identifier+' · '+i.title,90))));
      const buttons = [button('Read another','linear-source',token),button('Integrations','integrations',nav)];
      if (result.next) buttons.unshift(button(issue ? 'More comments' : 'More issues','next-linear',token));
      rows.push(row(...buttons));
      const snippet = (s:string, n:number) => compact(escapeMarkdown(s),n);
      const description = result.kind === 'issue' ? [
        result.issue.description ? snippet(result.issue.description,900) : '',
        ...result.comments.map(c => '**'+snippet(c.user?.name ?? 'Unknown',60)+'** · '+snippet(c.body,180))
      ].filter(Boolean).join('\n\n') : issues.map(i => '**'+snippet(i.identifier,40)+'** · '+snippet(i.title,135)+' · '+snippet(i.state.name,70)).join('\n');
      const {next: _, ...details} = result;
      await reply(heading+' · Linear',rows,[{title:issue ? snippet(issue.identifier+' · '+issue.title,245) : 'Issues · '+snippet(target,160),
        description:description || (issue ? 'No comments on this page.' : 'No issues on this page.'),url:issue?.url}],
        [attachment('linear-source.json',Buffer.from(JSON.stringify(details,null,2)))]);
      return;
    }
    if (action === 'apply-install') {
      if (!panel.installation || panel.installation.spec.channel !== path)
        throw new Error('Reopen the installation preview.');
      await spaces.install(reader, name, panel.installation.spec, 'space-install:' + key, panel.installation.version);
    }
    if (
      ['integrations', 'apply-install', 'next-integrations', 'prev-integrations', 'pick-integration'].includes(action!)
    ) {
      const all = await spaces.integrationStatus(reader, name, path);
      if (action === 'pick-integration') {
        const spec = all.find((s) => s.key === item);
        if (!spec) throw new Error('Refresh the integration list.');
        await input.editReply({
          content: heading + ' · ' + escapeMarkdown(spec.key) + (spec.grant ? ' · Enabled' : ' · Disabled'),
          embeds: [],
          attachments: [],
          files: [attachment(spec.key + '.json', Buffer.from(JSON.stringify(spec, null, 2)))],
          components: [row(...(manager && spec.linearSource && spec.grant ? [button('Read Linear source','linear-source',
            save({...base,path,linear:{key:spec.key,grant:spec.grant}}))] : []),
            ...(manager && spec.grant && spec.linearMirror?[button('Linear mirror','linear-mirror-settings',save({...base,path,linear:{key:spec.key,grant:spec.grant,mirrorVersion:spec.linearMirror.version}}))]:[]),
            button('Integrations', 'integrations', nav), button('Manage grants', 'grants', nav))],
          allowedMentions: { parse: [] }
        });
        return;
      }
      if (action === 'next-integrations') page++;
      if (action === 'prev-integrations') page--;
      page = Math.max(0, Math.min(page, Math.ceil(all.length / 10) - 1));
      const group = all.slice(page * 10, (page + 1) * 10),
        token = save({ ...base, path, page, choices: group.map((s) => s.key) });
      const rows: Rows = [],
        buttons = [button('Add integration', 'install', token), button('Channel', 'latest', nav)];
      if (group.length)
        rows.push(
          select(
            'Inspect an installation',
            'pick-integration',
            token,
            group.map((s) => s.key + ' · ' + (s.grant ?? 'Disabled'))
          )
        );
      if (page > 0) buttons.push(button('Previous', 'prev-integrations', token));
      if ((page + 1) * 10 < all.length) buttons.push(button('Next', 'next-integrations', token));
      rows.push(row(...buttons));
      await reply(
        heading +
          ' · Integrations in `' +
          compact(path, 300) +
          '`' +
          (all.length ? '' : '\nNo integrations configured.'),
        rows
      );
      return;
    }
    const scheduleLocation = { ...base, path, message: panel.message };
    if (action === 'submit-schedule') {
      if (!rights.can.includes('post')) throw Error('Posting permission is required.');
      if (panel.message) await spaces.message(reader, name, path, panel.message);
      const draft = scheduleDraft(
        value('body'),
        value('first').trim(),
        value('every').trim(),
        value('end').trim(),
        value('delivery').trim().toLowerCase()
      );
      const token = save({ ...scheduleLocation, scheduleDraft: draft });
      const destination =
        '`' + compact(path, 300) + '`' + (panel.message ? ' · reply in thread of #' + panel.message : ' · new thread');
      const time = '<t:' + Math.floor(Date.parse(draft.at) / 1000) + ':F>';
      const end = draft.times
        ? draft.times + ' sends'
        : draft.for
          ? 'for ' + draft.for
          : draft.until
            ? 'until <t:' + Math.floor(Date.parse(draft.until) / 1000) + ':F>'
            : 'until canceled';
      await reply(
        heading + ' · Confirm scheduled message',
        [row(button('Confirm schedule', 'confirm-schedule', token), button('Back', 'schedules', token))],
        [
          { title: destination, description: compact(draft.text, 3800) },
          {
            title: 'Delivery',
            description:
              time +
              ' · ' +
              (draft.every ? 'every ' + draft.every + ' · ' + end : 'once') +
              ' · ' +
              (draft.noSync ? 'Board only' : 'eligible for configured sync') +
              ' · by <@' +
              owner +
              '>'
          }
        ]
      );
      return;
    }
    let scheduleId = action === 'pick-schedule' ? item : panel.scheduleId;
    if (action === 'confirm-schedule') {
      if (!panel.scheduleDraft) throw Error('Reopen the schedule preview.');
      scheduleId = (
        await spaces.schedule(reader, name, path, panel.message, panel.scheduleDraft, 'space-schedule:' + key)
      ).id;
    }
    if (action === 'apply-cancel-schedule') {
      if (!scheduleId) throw Error('Reopen the schedule.');
      await spaces.cancelSchedule(reader, name, path, scheduleId);
    }
    if (['pick-schedule', 'confirm-schedule', 'apply-cancel-schedule', 'cancel-schedule'].includes(action!)) {
      const item = (await spaces.schedules(reader, name, path, panel.message, true)).find((v) => v.id === scheduleId);
      if (!item) throw Error('This schedule is unavailable.');
      const token = save({ ...scheduleLocation, scheduleId: item.id, ended: panel.ended });
      const buttons = [button('Schedules', 'schedules', token)];
      const canCancel =
        rights.can.includes('manage') || (rights.can.includes('post') && item.by.actor === boardPrincipal(actor));
      if (item.state === 'pending' && canCancel)
        buttons.unshift(
          action === 'cancel-schedule'
            ? button('Confirm cancellation', 'apply-cancel-schedule', token)
            : button('Cancel schedule', 'cancel-schedule', token)
        );
      const timestamp = (t: string) => '<t:' + Math.floor(Date.parse(t) / 1000) + ':F>';
      const until = item.until ? ' · until ' + timestamp(item.until) : item.times ? ' · ' + item.times + ' sends' : '';
      const place = '`' + compact(item.channel, 300) + '`' + (item.re ? ' · thread #' + item.re : ' · new thread');
      const state = item.canceled?.reason ?? item.state;
      await reply(
        heading + ' · Schedule ' + item.id + ' · ' + state,
        [row(...buttons)],
        [
          { title: place, description: compact(item.text || '(attachment)', 3600) },
          {
            title: 'Timing',
            description:
              (item.next ? 'Next ' + timestamp(item.next) : 'First ' + timestamp(item.first)) +
              ' · ' +
              (item.every ? 'every ' + repeatInterval(item.every) + until : 'once') +
              ' · ' +
              item.sent +
              ' sent'
          },
          {
            title: 'Author and delivery',
            description:
              compact(item.author.name ?? item.by.actor, 180) +
              ' · ' +
              (item.noSync ? 'Board only' : 'eligible for configured sync')
          }
        ]
      );
      return;
    }
    if (['schedules', 'toggle-ended', 'prev-schedules', 'next-schedules'].includes(action!)) {
      const all = action === 'toggle-ended' ? !panel.ended : !!panel.ended;
      const entries = await spaces.schedules(reader, name, path, panel.message, all);
      page = action === 'next-schedules' ? page + 1 : action === 'prev-schedules' ? page - 1 : 0;
      page = Math.max(0, Math.min(page, Math.ceil(entries.length / 10) - 1));
      const visible = entries.slice(page * 10, (page + 1) * 10);
      const token = save({ ...scheduleLocation, ended: all, page, choices: visible.map((s) => s.id) });
      const rows: Rows = [];
      if (visible.length)
        rows.push(
          select(
            'Inspect a schedule',
            'pick-schedule',
            token,
            visible.map((s) => s.id + ' · ' + s.state + ' · ' + compact(s.text || '(attachment)', 65))
          )
        );
      const actions = [
        button(all ? 'Pending only' : 'Include ended', 'toggle-ended', token),
        button('Channel', 'latest', nav)
      ];
      if (!rights.archived && rights.can.includes('post')) actions.unshift(button('Schedule a message', 'schedule', token));
      if (page) actions.push(button('Previous', 'prev-schedules', token));
      if ((page + 1) * 10 < entries.length) actions.push(button('Next', 'next-schedules', token));
      rows.push(row(...actions));
      await reply(
        heading +
          ' · ' +
          (panel.message ? 'Thread schedules' : 'Channel schedules') +
          (entries.length ? '' : '\nNo ' + (all ? '' : 'pending ') + 'schedules.'),
        rows
      );
      return;
    }
    if (action === 'access') {
      await reply(
        heading + ' · Your rights · ' + rights.can.join(', '),
        [back],
        [
          { title: 'Channel', description: path },
          { title: 'Winning pattern', description: rights.pattern ?? 'none' }
        ]
      );
      return;
    }
    if (action === 'file' && panel.message && item) {
      const limits = config.artifacts ?? defaultArtifacts;
      const file = await spaces.download(
        reader,
        name,
        path,
        panel.message,
        item,
        channel,
        Math.min(limits.maxFileBytes, limits.maxTotalBytes)
      );
      await input.editReply({
        content: heading + ' · Message ' + panel.message,
        embeds: [],
        attachments: [],
        files: [attachment(file.name, file.bytes)],
        components: [back],
        allowedMentions: { parse: [] }
      });
      return;
    }
    if (action === 'blocks' && panel.message) {
      const m = await spaces.message(reader, name, path, panel.message);
      if (!m.blocks.length) throw new Error('This message has no structured data.');
      await input.editReply({
        content: heading + ' · Message ' + m.id,
        embeds: [],
        attachments: [],
        files: [attachment('message-' + m.id + '.json', Buffer.from(JSON.stringify(m.blocks, null, 2)))],
        components: [back],
        allowedMentions: { parse: [] }
      });
      return;
    }
    if (action === 'threads' || action === 'threads-next') {
      const page = await spaces.threads(
        { ...reader, context: channel },
        name,
        path,
        action === 'threads-next' ? panel.next : undefined
      );
      const token = save({ ...base, path, next: page.next ?? undefined, choices: page.items.map((i) => i.id) });
      const controls: Rows = [];
      if (page.items.length)
        controls.push(
          select(
            'Choose a thread',
            'pick-thread',
            token,
            page.items.map((i) => '#' + i.id + ' · ' + compact(i.text, 70))
          )
        );
      const buttons = [button('Channel', 'latest', nav)];
      if (page.next) buttons.push(button('Older threads', 'threads-next', token));
      if (action === 'threads-next') buttons.push(button('Latest threads', 'threads', token));
      controls.push(row(...buttons));
      await reply(
        heading + ' · Threads · ' + escapeMarkdown(compact(path, 180)) + (page.items.length ? '' : ' · No threads'),
        controls,
        page.items.map((i) => ({
          title: '#' + i.id + ' · ' + threadCounts(i),
          description: compact(i.text || '(file attachment)', 1100)
        }))
      );
      return;
    }
    if (action === 'pick-thread' && item) {
      panel.message = item;
      action = 'thread-page';
    }
    if ((action === 'thread-page' || action === 'thread-next' || action === 'thread-latest') && panel.message) {
      const focus = panel.message;
      const thread = await spaces.thread(
        { ...reader, context: channel },
        name,
        path,
        focus,
        action === 'thread-latest' ? 'latest' : action === 'thread-next' ? panel.next : undefined
      );
      const records = [thread.root, ...thread.items];
      const available = records.filter((m) => !m.deleted);
      const current = save({
        ...base,
        path,
        message: focus,
        next: thread.next ?? undefined,
        choices: available.map((m) => m.id)
      });
      const controls: Rows = [];
      if (available.length)
        controls.push(
          select(
            'Open a thread message',
            'pick-message',
            current,
            available.map((m) => '#' + m.id + ' · ' + compact(m.text || m.author, 80))
          )
        );
      const navButtons = [button('Channel', 'latest', nav)];
      if (thread.parent)
        navButtons.push(button('Parent message', 'message-page', save({ ...base, path, message: thread.parent })));
      if (action !== 'thread-page') navButtons.push(button('First replies', 'thread-page', current));
      if (thread.next) navButtons.push(button('More replies', 'thread-next', current), button('Latest replies','thread-latest',current));
      controls.push(row(...navButtons));
      if (!thread.imported && !thread.removed && !rights.archived && rights.can.includes('post')) {
        const profileNames = (await spaces.composerProfiles({ ...reader, context: channel }, name, path)).slice(
          0,
          23
        );
        controls.push(
          row(button('Reply to #' + focus, 'write-reply', save({ ...base, path, message: focus, profileNames })))
        );
      }
      const count = threadCounts(thread);
      await replyMessages(
        heading +
          ' · Thread #' +
          thread.root.id +
          ' · ' +
          count +
          (focus === thread.root.id ? '' : ' · Selected #' + focus),
        controls,
        records,
        true
      );
      return;
    }
    if (action === 'pick-message' || action === 'archive-doc' || (action === 'message-page' && panel.message)) {
      const m = opened?.kind === 'message' ? opened.message : await spaces.message(reader, name, path, action === 'archive-doc' ? 'hdoc' : (action==='pick-message'?item!:panel.message!));
      const buttons = [button('Channel','latest',nav),returnToSource ? button('Source message','message-page',returnToSource) : button('Channels','channels',nav)];
      if (!('history' in m)) {
        const current=save({ ...base, path, message: m.id });
        buttons.push(button('Thread unread','unread',current),button('Schedules','schedules',current));
      }
      else if (m.replyTo)
        buttons.push(button('Parent message', 'message-page', save({ ...base, path, message: m.replyTo })));
      if (m.references.items.length) {
        const only = m.references.items.length === 1 && !m.references.next ? m.references.items[0] : undefined;
        const token = save({
          ...base,
          path,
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
        buttons.push(button('Open thread', 'thread-page', save({ ...base, path, message: m.id })));
        if (!('history' in m) && !rights.archived && rights.can.includes('post')) {
          const profileNames = (await spaces.composerProfiles({ ...reader, context: channel }, name, path)).slice(
            0,
            23
          );
          buttons.unshift(
            button('Reply to #' + m.id, 'write-reply', save({ ...base, path, message: m.id, profileNames }))
          );
        }
      }
      const controls: Rows = [row(...buttons.slice(0, 5))];
      if (buttons.length > 5) controls.push(row(...buttons.slice(5)));
      if (m.blocks.length)
        controls.push(
          row(button('Structured data (' + m.blocks.length + ')', 'blocks', save({ ...base, path, message: m.id })))
        );
      if (m.attachments.length) {
        const page = action === 'message-page' ? (panel.filePage ?? 0) : 0;
        const files = m.attachments.slice(page * 25, (page + 1) * 25);
        const key = save({ ...base, path, message: m.id, choices: files.map((f) => f.id) });
        controls.unshift(
          select(
            'Download a file',
            'file',
            key,
            files.map((f) => f.name)
          )
        );
        if (m.attachments.length > 25) {
          const move = (label: string, filePage: number) =>
            button(label, 'message-page', save({ ...base, path, message: m.id, page: panel.page, filePage }));
          const steps = [];
          if (page) steps.push(move('Previous files', page - 1));
          if ((page + 1) * 25 < m.attachments.length) steps.push(move('More files', page + 1));
          controls.push(row(...steps));
        }
      }
      // A native post can contain 10,000 characters. Keep Discord's combined embed text below 6,000.
      const pages: string[] = [];
      for (let start = 0; start < m.text.length; ) {
        let end = Math.min(start + 3800, m.text.length);
        if (end < m.text.length && /[\uD800-\uDBFF]/.test(m.text[end - 1]!)) end--;
        pages.push(m.text.slice(start, end));
        start = end;
      }
      const selected = Math.min(panel.page ?? 0, Math.max(0, pages.length - 1));
      if (pages.length > 1) {
        const buttons = [];
        for (const i of [selected - 1, selected + 1])
          if (i >= 0 && i < pages.length)
            buttons.push(
              button(
                'Page ' + (i + 1),
                'message-page',
                save({ ...base, path, message: m.id, page: i, filePage: panel.filePage })
              )
            );
        controls.push(row(...buttons));
      }
      if (controls.length > 5) {
        const menus = controls.filter((r) => !(r.components[0] instanceof ButtonBuilder));
        const actions = controls.flatMap((r) =>
          r.components.filter((c): c is ButtonBuilder => c instanceof ButtonBuilder)
        );
        controls.splice(0, controls.length, ...menus);
        for (let i = 0; i < actions.length; i += 5) controls.push(row(...actions.slice(i, i + 5)));
      }
      await replyMessages(
        heading +
          ' · `' +
          compact(path, 300) +
          '`\n' +
          m.author +
          ' · Message ' +
          m.id +
          ('history' in m
            ? ' · <t:' +
              Math.floor(m.createdAt) +
              ':d>' +
              (m.editedAt !== null ? ' · edited' : '') +
              (m.reactions.length
                ? ' · ' + m.reactions.length + (m.reactions.length === 1 ? ' reaction' : ' reactions')
                : '')
            : '') +
          (m.schedule ? ' · scheduled ' + m.schedule.id + ' · send ' + (m.schedule.n + 1) : '') +
          ('labels' in m && Object.keys(m.labels).length?'\n-# '+compact(escapeMarkdown(Object.entries(m.labels).map(([k,v])=>k+'='+v).join(' · ')),480):''),
        controls,
        [{ ...m, text: pages[selected] || '(file attachment)' }]
      );
      return;
    }
    const history = opened?.kind === 'channel' ? opened.history : await spaces.history(reader, name, path, after),
      token = save({ ...base, path, after, next: history.next ?? undefined, choices: history.items.map((m) => m.id) });
    const rows: Rows = [],
      navs = [
        returnToSource ? button('Source message','message-page',returnToSource) : button('Channels', 'channels', token),
        button('Access', 'access', token),
        button('Schedules', 'schedules', token)
      ];
    if (history.items.length)
      rows.push(
        select(
          'Open a message',
          'pick-message',
          token,
          history.items.map((m) => m.id + ' · ' + m.author)
        )
      );
    if (manager && rights.can.includes('manage')) navs.push(button('Integrations', 'integrations', token));
    if (!rights.archived && rights.can.includes('post')) {
      const profileNames = (await spaces.composerProfiles({...reader, context:channel}, name, path)).slice(0,23);
      navs.push(button('Write', 'write', save({...base, path, profileNames})));
    }
    rows.push(row(...navs));
    const channelControls = [button('Channel info','channel-info',token), button('Organize channel', 'nav-organize', token)];
    if (!rights.archived && rights.can.includes('post')) channelControls.push(button('Mention someone','recipients',token));
    if (rights.can.includes('manage'))
      channelControls.push(button('Posting rules', 'rules', token), button('Watchers', 'watchers', token));
    rows.push(row(...channelControls));
    const archiveActions = [];
    if(config.boardOperatorUserIds?.includes(owner))archiveActions.push(button('Channel analytics','analytics-7-summary',token));
    if (manager && rights.can.includes('manage') && config.boardOperatorUserIds?.includes(owner))
      archiveActions.push(...(rights.archived ? [] : [button('Import history', 'prepare-import', token)]), button('Export history', 'preview-export', token));
    if (history.archive) archiveActions.push(button('Search archive', 'search-archive', token));
    if (history.document) archiveActions.push(button('Channel document', 'archive-doc', token));
    if (archiveActions.length) rows.push(row(...archiveActions));
    if (history.items.length || after) {
      const pages = [button('Latest', 'latest', token), button('From beginning', 'first', token), button('Threads','threads',token)];
      if (history.next) pages.push(button('Next messages', 'next', token));
      rows.push(row(...pages));
    }
    await replyMessages(
      heading + ' · `' + compact(path, 300) + '`' + (rights.archived ? ' · Archived' : '') + (history.items.length ? '' : '\nNo messages on this page.') + mentionFeedback,
      rows,
      history.items,
      true
    );
  } catch (error) {
    const content = error instanceof Error ? error.message : 'Named Board unavailable.';
    const response = { content, attachments: [], embeds: [], components: [], allowedMentions: { parse: [] } };
    if (input.deferred || input.replied) await input.editReply(response);
    else await input.reply({ ...response, flags: MessageFlags.Ephemeral });
  }
}
