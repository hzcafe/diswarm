import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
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
  message?: string;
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
type Rows = (ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>)[];
const button = (label: string, action: string, key: string) =>
  new ButtonBuilder()
    .setLabel(label)
    .setStyle(ButtonStyle.Secondary)
    .setCustomId('dx:space:' + action + ':' + key);
const row = (...items: ButtonBuilder[]) => new ActionRowBuilder<ButtonBuilder>().addComponents(items);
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
const select = (label: string, action: string, key: string, values: string[]) =>
  new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setPlaceholder(label)
      .setCustomId('dx:space:' + action + ':' + key)
      .addOptions(values.map((label, i) => ({ label: compact(label, 100), value: String(i) })))
  );
const field = (key: string, label: string, max: number, long = false, required = true) =>
  new ActionRowBuilder<TextInputBuilder>().addComponents(
    new TextInputBuilder()
      .setCustomId(key)
      .setLabel(label)
      .setStyle(long ? TextInputStyle.Paragraph : TextInputStyle.Short)
      .setMaxLength(max)
      .setRequired(required)
  );
export const spaceCommand = (group: SlashCommandSubcommandGroupBuilder) =>
  group.addSubcommand((c) =>
    c
      .setName('space')
      .setDescription('Browse named Boards and logical channels privately')
      .addStringOption((o) => o.setName('board').setDescription('Exact Board name'))
      .addStringOption((o) => o.setName('path').setDescription('Exact channel path within that Board'))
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
    const slash = input.isChatInputCommand(),
      [action, key] = slash ? ['open', ''] : input.customId.slice('dx:space:'.length).split(':');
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
    if (input.isButton()) {
      const modals = {
        create: ['Create a named Board', field('name', 'Board name', 64)],
        filter: ['Filter channels', field('prefix', 'Path prefix (empty for all)', 500, false, false)],
        channel: [
          'Create a logical channel',
          field('path', 'Immutable path', 2048),
          field('audience', 'Enter inherited or private', 9)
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
    const reply = (content: string, components: Rows, embeds: { title?: string; description: string }[] = []) =>
      input.editReply({ content, components, embeds, attachments: [], allowedMentions: { parse: [] } });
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
    if (action === 'pick-channel') {
      path = item;
      after = '';
    }
    if (action === 'next') after = panel.next ?? '';
    if (action === 'first') after = '0';
    if (action === 'latest') after = '';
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
    const manager = info.can['*']?.includes('manage');
    const nav = save({ ...base, path });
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
    if (action === 'submit-write' && path) {
      await spaces.post(reader, name, path, value('body'), input.id);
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
      if (list.items.length) rows.push(select('Choose a channel', 'pick-channel', token, list.items));
      const navs = [
        button('Boards', 'boards', token),
        button('Filter', 'filter', token),
        button('Schemas', 'schemas', token)
      ];
      if (list.next) navs.push(button('More channels', 'next', token));
      if (after) navs.push(button('First page', 'channels', token));
      rows.push(row(...navs));
      const controls: ButtonBuilder[] = [];
      if (Object.values(info.can).some((c) => c.includes('post')))
        controls.push(button('Create channel', 'channel', token));
      if (manager) controls.push(button('Manage grants', 'grants', token));
      if (controls.length) rows.push(row(...controls));
      await reply(
        heading +
          ' · Channels' +
          (prefix ? ' matching `' + prefix + '`' : '') +
          (list.items.length ? '' : '\nNo readable channels on this page.'),
        rows
      );
      return;
    }
    const rights = await spaces.explain(reader, name, path);
    const back = row(button('Channel', 'latest', nav), button('Channels', 'channels', nav));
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
        buttons = [button('Add watcher', 'new-watcher', token), button('Channel', 'latest', nav)];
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
      if (w.state === 'active' && w.spec.event === 'message.posted')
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
          components: [row(button('Integrations', 'integrations', nav), button('Manage grants', 'grants', nav))],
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
      if (rights.can.includes('post')) actions.unshift(button('Schedule a message', 'schedule', token));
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
      const file = await spaces.download(reader, name, path, panel.message, item, channel);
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
    if (action === 'pick-message' || (action === 'message-page' && panel.message)) {
      const m = await spaces.message(reader, name, path, item ?? panel.message!);
      const controls: Rows = [
        row(
          button('Channel', 'latest', nav),
          button('Channels', 'channels', nav),
          button('Schedules', 'schedules', save({ ...base, path, message: m.id }))
        )
      ];
      if (m.blocks.length)
        controls.push(
          row(button('Structured data (' + m.blocks.length + ')', 'blocks', save({ ...base, path, message: m.id })))
        );
      if (m.attachments.length) {
        const key = save({ ...base, path, message: m.id, choices: m.attachments.map((f) => f.id) });
        controls.unshift(
          select(
            'Download a file',
            'file',
            key,
            m.attachments.map((f) => f.name)
          )
        );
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
        for (let i = 0; i < pages.length; i++)
          if (i !== selected)
            buttons.push(button('Page ' + (i + 1), 'message-page', save({ ...base, path, message: m.id, page: i })));
        controls.push(row(...buttons));
      }
      await reply(
        heading +
          ' · `' +
          compact(path, 300) +
          '`\n' +
          m.author +
          ' · Message ' +
          m.id +
          (m.schedule ? ' · scheduled ' + m.schedule.id + ' · send ' + (m.schedule.n + 1) : ''),
        controls,
        [{ description: pages[selected] || '(file attachment)' }]
      );
      return;
    }
    const history = await spaces.history(reader, name, path, after),
      token = save({ ...base, path, after, next: history.next ?? undefined, choices: history.items.map((m) => m.id) });
    const rows: Rows = [],
      navs = [
        button('Channels', 'channels', token),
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
    if (rights.can.includes('post')) navs.push(button('Write', 'write', token));
    rows.push(row(...navs));
    if (rights.can.includes('manage'))
      rows.push(row(button('Posting rules', 'rules', token), button('Watchers', 'watchers', token)));
    if (history.items.length || after) {
      const pages = [button('Latest', 'latest', token), button('From beginning', 'first', token)];
      if (history.next) pages.push(button('Next messages', 'next', token));
      rows.push(row(...pages));
    }
    await reply(
      heading + ' · `' + compact(path, 300) + '`' + (history.items.length ? '' : '\nNo messages on this page.'),
      rows,
      history.items.map((m) => ({
        title: m.author + ' · ' + m.id,
        description: compact(m.text || '(empty message)', 1300)
      }))
    );
  } catch (error) {
    const content = error instanceof Error ? error.message : 'Named Board unavailable.';
    const response = { content, attachments: [], embeds: [], components: [], allowedMentions: { parse: [] } };
    if (input.deferred || input.replied) await input.editReply(response);
    else await input.reply({ ...response, flags: MessageFlags.Ephemeral });
  }
}
