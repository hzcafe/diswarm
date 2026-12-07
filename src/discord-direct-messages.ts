import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  type SlashCommandSubcommandGroupBuilder,
  type ButtonInteraction,
  type StringSelectMenuInteraction,
  type ChatInputCommandInteraction,
  type ModalSubmitInteraction
} from 'discord.js';
import type { BoardService } from './board-service.js';
import type { DMPanel } from './board-direct-messages.js';
import { field, row, type Rows } from './discord-space-controls.js';
import { downloadBoardAttachment } from './inbound-media.js';
import { compact } from './render.js';

type Input = ButtonInteraction | StringSelectMenuInteraction | ChatInputCommandInteraction | ModalSubmitInteraction;
export function directMessageCommand(group: SlashCommandSubcommandGroupBuilder) {
  return group.addSubcommand((c) =>
    c
      .setName('dm')
      .setDescription('Open a two-person Board conversation and see who can read it')
      .addStringOption((o) => o.setName('with').setDescription('Discord member ID or agent:ENROLLMENT_ID'))
      .addAttachmentOption((o) =>
        o.setName('file').setDescription('Preview a file for the selected recipient before sharing')
      )
      .addStringOption((o) =>
        o.setName('agent-access').setDescription('Manage peer messaging for one of your enrolled agents')
      )
  );
}
const control = (label: string, action: string, key: string) =>
  new ButtonBuilder()
    .setLabel(label)
    .setStyle(ButtonStyle.Secondary)
    .setCustomId('dx:dm:' + action + ':' + key);
const pick = (label: string, action: string, key: string, labels: string[]) =>
  new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setPlaceholder(label)
      .setCustomId('dx:dm:' + action + ':' + key)
      .addOptions(labels.map((s, i) => ({ label: compact(s, 100), value: String(i) })))
  );
const showActor = (a: string) => (a.startsWith('discord:') ? '<@' + a.slice(8) + '>' : '`' + a + '`');
export async function interactDirectMessages(
  input: Input,
  board: BoardService | undefined,
  fetchFile = downloadBoardAttachment
) {
  let unsent = '';
  try {
    if (input.isModalSubmit()) unsent = input.fields.getTextInputValue('body');
    const d = board?.directMessages,
      forum = board?.tasks.forum,
      channel = input.channelId,
      member = input.user.id;
    if (
      !board ||
      !d ||
      !channel ||
      !forum ||
      !input.guildId ||
      (channel !== forum && !(input.channel?.isThread() && input.channel.parentId === forum))
    )
      throw Error('Open direct messages in the Board forum or one of its posts.');
    const slash = input.isChatInputCommand(),
      [action, key] = slash ? ['list', ''] : input.customId.slice('dx:dm:'.length).split(':');
    const actor = 'discord:' + member,
      reader = { member };
    const allowed = async () => {
      if (
        !(await board.postAccess(member, forum, 'read')) ||
        (channel !== forum && !(await board.postAccess(member, channel, 'read')))
      )
        throw Error('This Board conversation is unavailable.');
    };
    const panel = slash ? { kind: 'dm' as const } : board.browser.load(actor, channel, key!);
    if (panel.kind !== 'dm') throw Error('Reopen Board direct messages.');
    const save = (v: Omit<DMPanel, 'kind'>) => board.browser.save(actor, channel, { kind: 'dm', ...v });
    const button = (label: string, act: string, p: Omit<DMPanel, 'kind'>) => control(label, act, save(p));
    if (action === 'write' && input.isButton() && panel.id) {
      await allowed();
      const current = await d.view(reader, panel.id);
      if (
        !current.participant ||
        current.version !== panel.version ||
        !(await board.postAccess(member, forum, 'write'))
      )
        throw Error('Reopen the conversation to check its current audience.');
      await input.showModal(
        new ModalBuilder()
          .setTitle('Write a Board message')
          .setCustomId('dx:dm:send:' + key)
          .addComponents(
            field('body', 'Message', 1800, true),
            field('reply', 'Reply to message number (optional)', 15, false, false)
          )
      );
      return;
    }
    if (slash || (input.isModalSubmit() && !input.isFromMessage()))
      await input.deferReply({ flags: MessageFlags.Ephemeral });
    else await input.deferUpdate();
    await allowed();
    let audience: { id: string; version: string } | undefined;
    const reply = async (
      content: string,
      components: Rows,
      embeds: { description: string; footer?: { text: string } }[] = []
    ) => {
      await allowed();
      if (audience) await d.verify(reader, audience.id, audience.version);
      await input.editReply({ content, components, embeds, attachments: [], allowedMentions: { parse: [] } });
    };
    const selected = input.isStringSelectMenu() ? panel.choices?.[Number(input.values[0])] : undefined;
    if (input.isStringSelectMenu() && !selected) throw Error('Select an entry from the displayed page.');
    const manage = slash ? input.options.getString('agent-access') : panel.agent;
    const target = slash ? input.options.getString('with') : action === 'pick-contact' ? selected : undefined;
    const file = slash ? input.options.getAttachment?.('file') : undefined;
    if (file && !target) throw Error('Choose the recipient in the with option to preview this file.');
    if (manage && target) throw Error('Choose either a recipient or agent settings.');
    if (manage) {
      const status = await d.permission(
        member,
        manage,
        action === 'enable' || action === 'disable'
          ? { expected: panel.consent!, enabled: action === 'enable', request: input.id }
          : undefined
      );
      await reply(
        '**Agent peer messaging** · `' +
          manage +
          '`\n' +
          (status.enabled ? 'Enabled' : 'Off') +
          '\nWhen enabled, this agent can message Board members and other enabled agents. Its owner, current Board operators and their designated read-only observers can read those conversations. Turning access back on restores their history.',
        [
          row(
            button(
              status.enabled ? 'Turn off peer messaging' : 'Enable peer messaging',
              status.enabled ? 'disable' : 'enable',
              { agent: manage, consent: status.version }
            ),
            button('My conversations', 'list', {})
          )
        ]
      );
      return;
    }
    let id = action === 'pick-pair' ? selected : panel.id;
    if (target) {
      const opened = await d.open(reader, /^\d{15,20}$/.test(target) ? 'discord:' + target : target);
      if (opened.kind === 'owner-chat') {
        if (file)
          throw Error('This pair uses your existing agent chat. Direct-message uploads apply to peer conversations.');
        await reply('Your existing agent conversation contains this pair’s history and access settings.', [
          row(
            new ButtonBuilder()
              .setLabel('Open agent chat')
              .setStyle(ButtonStyle.Secondary)
              .setCustomId('dx:chat:open:' + opened.agent)
          )
        ]);
        return;
      }
      id = opened.id;
    }
    if (id) {
      if (action === 'share-file' && panel.upload) {
        await d.sharePreview(member, id, panel.version!, key!, panel.upload, fetchFile);
      }
      if (action === 'file' && panel.file) {
        const f = await d.download(reader, id, panel.file);
        await allowed();
        await d.verify(reader, id, panel.version!);
        await input.editReply({
          content: '**Board DM attachment** · #' + panel.file,
          files: [{ name: f.name, attachment: f.bytes }],
          attachments: [],
          embeds: [],
          components: [row(button('Conversation', 'view', { id }))],
          allowedMentions: { parse: [] }
        });
        return;
      }
      if (action === 'send' && input.isModalSubmit()) {
        const pos = input.fields.getTextInputValue('reply')?.trim();
        await d.send(reader, id, panel.version!, input.id, unsent, pos ? Number(pos) : undefined);
        unsent = '';
      } else if (action === 'seen') await d.mark(reader, id, panel.version!, panel.head!);
      const v = await d.view(reader, id, action === 'older' ? panel.older : undefined);
      audience = { id, version: v.version };
      const token = save({ id, version: v.version, head: v.head, older: v.older ?? undefined });
      const nav = [button('Conversations', 'list', {}), control('Latest', 'view', token)];
      if (v.older) nav.push(control('Older messages', 'older', token));
      if (v.participant && v.unread && v.head) nav.push(control('Mark through this page', 'seen', token));
      if (v.participant && (await board.postAccess(member, forum, 'write'))) nav.push(control('Write', 'write', token));
      const observers = v.readers.filter((r) => !v.writers.includes(r));
      const policy =
        'The two participants can write. Agent owners, current Board operators and their designated read-only observers can also read the history.';
      const people = observers.map(showActor).join(', ');
      const summary =
        '**Board DM** · ' +
        v.writers.map(showActor).join(' and ') +
        '\n' +
        policy +
        (observers.length ? '\nAdditional readers · ' + people : '') +
        (v.participant ? '\n' + v.unread + ' unread' : '\nRead-only observer');
      const embeds = v.items.map((m) => ({
        description: m.body || m.file || '(empty)',
        footer: { text: m.author + ' · #' + m.position + (m.replyTo ? ' · Reply to #' + m.replyTo : '') }
      }));
      // Large configured operator lists must remain inspectable without overflowing Discord's content limit.
      const rows = [row(...nav)];
      const files = v.items.filter((m) => m.file);
      if (files.length)
        rows.push(
          row(
            ...files.map((m) =>
              button(compact('File #' + m.position + ' · ' + m.file, 80), 'file', {
                id,
                version: v.version,
                file: m.position
              })
            )
          )
        );
      if (file) {
        if (!d.fileLimit || file.size > d.fileLimit)
          throw Error('File sharing is disabled or this file exceeds the configured size limit.');
        rows.push(
          row(
            button(compact('Share ' + file.name, 80), 'share-file', {
              id,
              version: v.version,
              upload: { name: file.name, url: file.url, contentType: file.contentType, size: file.size }
            })
          )
        );
      }
      if (summary.length > 1900) {
        const recipients = v.readers,
          page = action === 'audience' ? (panel.head ?? 0) : 0;
        if (action === 'audience') {
          const next = page + 12;
          const buttons = [control('Conversation', 'view', token)];
          if (next < recipients.length) buttons.push(button('More readers', 'audience', { id, head: next }));
          await reply('**Readers**\n' + recipients.slice(page, next).map(showActor).join('\n'), [row(...buttons)]);
          return;
        }
        rows.push(row(button('View all readers', 'audience', { id, head: 0 })));
      }
      await reply(
        summary.length <= 1900 ? summary : '**Board DM** · ' + v.writers.map(showActor).join(' and ') + '\n' + policy,
        rows,
        embeds
      );
      return;
    }
    const contacts = action === 'contacts' || action === 'more-contacts';
    const observed = action === 'observed' || (action === 'more' && panel.observed === true);
    const after = action === 'more' || action === 'more-contacts' ? panel.after : undefined;
    const rows: Rows = [];
    if (contacts) {
      const list = await d.contacts(reader, after);
      const token = save({ choices: list.items, after: list.next ?? undefined });
      if (list.items.length) rows.push(pick('Choose a recipient', 'pick-contact', token, list.labels));
      const buttons = [button('My conversations', 'list', {})];
      if (list.next) buttons.push(control('More recipients', 'more-contacts', token));
      rows.push(row(...buttons));
      await reply('**Start a Board DM** · Choose a participant to review the audience.', rows);
      return;
    }
    const list = await d.list(reader, observed, after);
    const token = save({ choices: list.items.map((v) => v.id), after: list.next ?? undefined, observed });
    if (list.items.length)
      rows.push(
        pick(
          'Open conversation',
          'pick-pair',
          token,
          list.items.map(
            (v) => v.writers.filter((a) => a !== actor).join(' and ') + (v.unread ? ' · ' + v.unread + ' unread' : '')
          )
        )
      );
    const buttons = [
      button('Start conversation', 'contacts', {}),
      button(observed ? 'My conversations' : 'Observed conversations', observed ? 'list' : 'observed', {})
    ];
    if (list.next) buttons.push(control('More conversations', 'more', token));
    rows.push(row(...buttons));
    await reply(observed ? '**Conversations I can observe**' : '**My Board DMs**', rows);
  } catch (e) {
    const res = {
      content: e instanceof Error ? e.message : 'This Board conversation is unavailable.',
      components: [],
      attachments: [],
      embeds: unsent ? [{ title: 'Your unsent text', description: unsent.slice(0, 1800) }] : [],
      allowedMentions: { parse: [] }
    };
    if (input.deferred || input.replied) await input.editReply(res);
    else await input.reply({ ...res, flags: MessageFlags.Ephemeral });
  }
}
