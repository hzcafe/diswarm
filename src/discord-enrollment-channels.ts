import { actionRow, discordButton, indexedSelect, type ControlRows } from './components.js';
import { ButtonStyle, escapeMarkdown, type ButtonBuilder, type ButtonInteraction, type StringSelectMenuInteraction } from 'discord.js';
import type { BoardService } from './board-service.js';
import type { ChannelPicker, EnrollmentInviteControl, StartingChannel } from './board-enrollment-invites.js';

function selectedPaths(items: StartingChannel[], hidden: number) {
  const format = (channel: StartingChannel, markdown: boolean) => {
    const { board, path, writing } = channel;
    return (markdown ? escapeMarkdown(board) + ' · `' + path + '`' : board + ' · ' + path) + ' · ' + (writing ? 'write' : 'read');
  };
  const lines = items.map(c => format(c, true));
  if (hidden) lines.push('Unavailable channels on this page · ' + hidden);
  const description = '**Starting channels**\n' + (lines.join('\n') || 'No channels selected.');
  if (description.length <= 3950) return { description, files: [] };
  return {
    description: '**Starting channels**\nFull visible paths on this page are attached.' + (hidden ? '\nUnavailable channels · ' + hidden : ''),
    files: [{ name: 'starting-channels.txt', attachment: Buffer.from(items.map(c => format(c, false)).join('\n')) }]
  };
}

export async function enrollmentChannels(input: ButtonInteraction | StringSelectMenuInteraction, board: BoardService,
  control: ChannelPicker, save: (control: EnrollmentInviteControl) => string) {
  const member = input.user.id; const { enrollmentInvites: registry, spaces } = board;
  const { kind, id } = control;
  const editable = await registry.channelsEditable(member, id, control.version);
  const base = { kind, id, version: control.version };
  const selected = (after = 0): Extract<ChannelPicker, { view: 'selected' }> => ({ ...base, view: 'selected', after });
  const buttons: ButtonBuilder[] = []; const rows: ControlRows = [];
  const button = (label: string, target: EnrollmentInviteControl, style = ButtonStyle.Secondary) =>
    buttons.push(discordButton(save(target), label, style));
  const show = (description: string, files: Array<{ name: string; attachment: Buffer }> = []) => ({
    content: '', embeds: [{ description }], components: [...rows, actionRow(...buttons)], files,
    attachments: [], allowedMentions: { parse: [] }
  });
  let view = control;
  if (input.isStringSelectMenu()) {
    const value = input.values[0] ?? '';
    const index = Number(value);
    if (!/^(0|[1-9]\d*)$/.test(value)) throw new Error('Choose a current option.');
    if (view.view === 'boards') {
      const choice = view.choices?.[index];
      if (!choice) throw new Error('Choose a current option.');
      view = { ...base, view: 'paths', board: choice.name, space: choice.id, after: '' };
    } else {
      if (view.view !== 'paths') throw new Error('Choose a current option.');
      const path = view.choices?.[index];
      if (!path || !spaces?.matches(view.board, view.space) || !editable) throw new Error('Choose a current option.');
      const rights = await spaces.startingChannel(member, view.board, path);
      if (!rights.canInvite) throw new Error('You can share channels you manage or channels where you are an invited guest.');
      const target = { ...base, view: 'edit' as const, board: view.board, space: view.space, path };
      button('Invite to read', { ...target, rights: 'read' }, ButtonStyle.Primary);
      if (rights.canWrite) button('Invite to write', { ...target, rights: 'write' });
      button('Remove from invitation', { ...target, rights: 'remove' });
      button('Starting channels', selected());
      return show('**' + escapeMarkdown(view.board) + '**\n`' + path + '`');
    }
  }
  if (view.view === 'clear' || view.view === 'edit') {
    if (!editable) throw new Error('Only the owner can edit a pending invitation.');
    base.version = await registry.editChannels(member, view);
    view = selected();
  }
  if (view.view === 'selected') {
    const page = await registry.selected(member, id, view.after);
    if (editable && spaces) button('Choose channels', { ...base, view: 'boards', after: '' }, ButtonStyle.Primary);
    if (editable && (page.items.length || page.hidden || view.after)) button('Clear all channels', { ...base, view: 'clear' });
    if (page.next !== null) button('Next page', selected(page.next));
    button('Back to invitation', { kind: 'enrollmentUsers', id, after: 0 });
    const { description, files } = selectedPaths(page.items, page.hidden);
    return show(description, files);
  }
  if (!spaces || !editable) throw new Error('Starting channels are unavailable. Open the invitation again.');
  if (view.view === 'boards') {
    const page = await spaces.list({ member }, view.after);
    if (page.items.length) rows.push(indexedSelect(save({ ...view, choices: page.items }), 'Named Boards', page.items.map(b => b.name)));
    if (page.next) button('More Boards', { ...base, view: 'boards', after: page.next });
    button('Starting channels', selected());
    return show('**Choose a named Board**' + (page.items.length ? '' : '\nNo readable Boards on this page.'));
  }
  if (!spaces.matches(view.board, view.space)) throw new Error('Starting channels are unavailable. Open the invitation again.');
  const page = await spaces.channels({ member }, view.board, '', view.after);
  if (page.items.length) rows.push(indexedSelect(save({ ...view, choices: page.items }), 'Choose a channel', page.items));
  if (page.next) button('More channels', { ...view, after: page.next, choices: undefined });
  button('Starting channels', selected());
  return show('**' + escapeMarkdown(view.board) + '**' + (page.items.length ? '' : '\nNo readable channels on this page.'));
}
