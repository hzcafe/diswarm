import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  escapeMarkdown,
  type ButtonInteraction,
  type StringSelectMenuInteraction,
  type InteractionEditReplyOptions
} from 'discord.js';
import type { BoardService } from './board-service.js';
import {
  enrollmentInviteStatus,
  type ChannelPicker,
  type EnrollmentInviteControl
} from './board-enrollment-invites.js';
import { compact } from './render.js';

export async function enrollmentChannels(
  input: ButtonInteraction | StringSelectMenuInteraction,
  board: BoardService,
  control: ChannelPicker,
  save: (control: EnrollmentInviteControl) => string
): Promise<InteractionEditReplyOptions> {
  const member = input.user.id,
    registry = board.enrollmentInvites,
    spaces = board.spaces,
    { id } = control;
  let version = control.version;
  const history = await registry.history(member, id, 0);
  if (history.version !== version) throw Error('The selected channels changed. Open the invitation again.');
  const editable = member === history.invite.owner && enrollmentInviteStatus(history.invite) === 'Awaiting owner';
  const base = { kind: 'enrollmentChannels' as const, id, version };
  const buttons: ButtonBuilder[] = [],
    rows: (ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>)[] = [];
  const files: { attachment: Buffer; name: string }[] = [];
  const button = (
    label: string,
    p: EnrollmentInviteControl,
    style: ButtonStyle.Primary | ButtonStyle.Secondary = ButtonStyle.Secondary
  ) => buttons.push(new ButtonBuilder().setLabel(label).setStyle(style).setCustomId(save(p)));
  const menu = (label: string, names: string[], p: ChannelPicker) => {
    if (names.length)
      rows.push(
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder()
            .setPlaceholder(label)
            .setCustomId(save(p))
            .addOptions(names.map((s, i) => ({ label: compact(s, 100), value: String(i) })))
        )
      );
  };
  const selected = (after = 0): ChannelPicker => ({ ...base, version, view: 'selected', after });
  let view = control,
    content = '';
  if (input.isStringSelectMenu()) {
    const index = Number(input.values[0]);
    if (!/^(0|[1-9]\d*)$/.test(input.values[0] ?? '') || !Number.isSafeInteger(index))
      throw Error('Choose a current option.');
    if (view.view === 'boards' && view.choices?.[index]) {
      const b = view.choices[index]!;
      view = { ...base, view: 'paths', board: b.name, space: b.id, after: '' };
    } else if (
      view.view === 'paths' &&
      view.choices?.[index] &&
      spaces?.matches(view.board, view.space) &&
      editable
    ) {
      const path = view.choices[index]!,
        target = { board: view.board, space: view.space, path };
      const rights = await spaces.startingChannel(member, view.board, path);
      if (!rights.canInvite)
        throw Error('You can share channels you manage or channels where you are an invited guest.');
      content = '**' + escapeMarkdown(view.board) + '**\n`' + path + '`';
      button('Invite to read', { ...base, ...target, view: 'edit', rights: 'read' }, ButtonStyle.Primary);
      if (rights.canWrite) button('Invite to write', { ...base, ...target, view: 'edit', rights: 'write' });
      button('Remove from invitation', { ...base, ...target, view: 'edit', rights: 'remove' });
      button('Starting channels', selected());
    } else throw Error('Choose a current option.');
  }
  if (!content) {
    if (view.view === 'edit' || view.view === 'clear') {
      if (!editable) throw Error('Only the owner can edit a pending invitation.');
      if (view.view === 'edit')
        await registry.editChannels(
          member,
          id,
          version,
          { board: view.board, space: view.space, path: view.path, writing: view.rights === 'write' },
          view.rights === 'remove'
        );
      else await registry.editChannels(member, id, version);
      version++;
      view = selected();
    }
    if (view.view === 'selected') {
      const page = await registry.selected(member, id, view.after);
      const lines = page.items.map(
        (c) => escapeMarkdown(c.board) + ' · `' + c.path + '` · ' + (c.writing ? 'write' : 'read')
      );
      if (page.hidden) lines.push('Unavailable channels on this page · ' + page.hidden);
      content = '**Starting channels**\n' + (lines.join('\n') || 'No channels selected.');
      if (content.length > 3950) {
        files.push({
          attachment: Buffer.from(
            page.items.map((c) => c.board + ' · ' + c.path + ' · ' + (c.writing ? 'write' : 'read')).join('\n')
          ),
          name: 'starting-channels.txt'
        });
        content =
          '**Starting channels**\nFull visible paths on this page are attached.' +
          (page.hidden ? '\nUnavailable channels · ' + page.hidden : '');
      }
      if (editable && spaces)
        button('Choose channels', { ...base, version, view: 'boards', after: '' }, ButtonStyle.Primary);
      if (editable && (page.items.length || page.hidden || view.after))
        button('Clear all channels', { ...base, version, view: 'clear' });
      if (page.next !== null) button('Next page', selected(page.next));
      button('Back to invitation', { kind: 'enrollmentUsers', id, after: 0 });
    } else if (view.view === 'boards' && spaces && editable) {
      const page = await spaces.list({ member }, view.after);
      content = '**Choose a named Board**';
      menu(
        'Named Boards',
        page.items.map((b) => b.name),
        { ...view, choices: page.items }
      );
      if (!page.items.length) content += '\nNo readable Boards on this page.';
      if (page.next) button('More Boards', { ...base, view: 'boards', after: page.next });
      button('Starting channels', selected());
    } else if (view.view === 'paths' && editable && spaces?.matches(view.board, view.space)) {
      const page = await spaces.channels({ member }, view.board, '', view.after);
      content = '**' + escapeMarkdown(view.board) + '**';
      menu('Choose a channel', page.items, { ...view, choices: page.items });
      if (!page.items.length) content += '\nNo readable channels on this page.';
      if (page.next) button('More channels', { ...view, after: page.next, choices: undefined });
      button('Starting channels', selected());
    } else throw Error('Starting channels are unavailable. Open the invitation again.');
  }
  if (buttons.length) rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons));
  return {
    content: '',
    embeds: [{ description: content }],
    components: rows,
    files,
    attachments: [],
    allowedMentions: { parse: [] }
  };
}
