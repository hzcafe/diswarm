import { actionRow, discordButton, indexedSelect, type ControlRows } from './components.js';
import { ButtonStyle, escapeMarkdown, type ButtonBuilder, type ButtonInteraction, type StringSelectMenuInteraction } from 'discord.js';
import type { BoardService } from './board-service.js';
import type { ChannelEdit, ChannelPicker, EnrollmentInviteControl, StartingChannel } from './board-enrollment-invites.js';

type View<V extends ChannelPicker['view']> = Extract<ChannelPicker, { view: V }>;
type Spaces = NonNullable<BoardService['spaces']>;
type Reply = ReturnType<typeof show>;
interface Picker {
  member: string; board: BoardService; editable: boolean; save: (control: EnrollmentInviteControl) => string;
  base: { kind: 'enrollmentChannels'; id: string; version: number }; buttons: ButtonBuilder[]; rows: ControlRows;
}
const unavailable = 'Starting channels are unavailable. Open the invitation again.';
const stale = () => new Error('Choose a current option.');

function format({ board, path, writing }: StartingChannel, markdown: boolean) {
  return (markdown ? escapeMarkdown(board) + ' · `' + path + '`' : board + ' · ' + path) + ' · ' + (writing ? 'write' : 'read');
}

function selectedPaths(items: StartingChannel[], hidden: number) {
  const lines = items.map(c => format(c, true));
  if (hidden) lines.push('Unavailable channels on this page · ' + hidden);
  const description = '**Starting channels**\n' + (lines.join('\n') || 'No channels selected.');
  if (description.length <= 3950) return { description, files: [] };
  return {
    description: '**Starting channels**\nFull visible paths on this page are attached.' + (hidden ? '\nUnavailable channels · ' + hidden : ''),
    files: [{ name: 'starting-channels.txt', attachment: Buffer.from(items.map(c => format(c, false)).join('\n')) }]
  };
}

const button = (picker: Picker, label: string, target: EnrollmentInviteControl, style = ButtonStyle.Secondary) =>
  picker.buttons.push(discordButton(picker.save(target), label, style));
const selected = ({ base }: Picker, after = 0): View<'selected'> => ({ ...base, view: 'selected', after });
function show({ rows, buttons }: Picker, description: string, files: Array<{ name: string; attachment: Buffer }> = []) {
  return {
    content: '', embeds: [{ description }], components: [...rows, actionRow(...buttons)], files,
    attachments: [], allowedMentions: { parse: [] }
  };
}

async function pathOptions(picker: Picker, view: View<'paths'>, path: string | undefined) {
  const { spaces } = picker.board;
  if (!path || !spaces?.matches(view.board, view.space) || !picker.editable) throw stale();
  const rights = await spaces.startingChannel(picker.member, view.board, path);
  if (!rights.canInvite) throw new Error('You can share channels you manage or channels where you are an invited guest.');
  const target = { ...picker.base, view: 'edit' as const, board: view.board, space: view.space, path };
  button(picker, 'Invite to read', { ...target, rights: 'read' }, ButtonStyle.Primary);
  if (rights.canWrite) button(picker, 'Invite to write', { ...target, rights: 'write' });
  button(picker, 'Remove from invitation', { ...target, rights: 'remove' });
  button(picker, 'Starting channels', selected(picker));
  return show(picker, '**' + escapeMarkdown(view.board) + '**\n`' + path + '`');
}

/** Follows a menu choice: a Board opens its channel list, and a channel opens its invitation controls. */
async function picked(picker: Picker, view: ChannelPicker, input: StringSelectMenuInteraction): Promise<ChannelPicker | Reply> {
  const value = input.values[0] ?? '';
  const index = Number(value);
  if (!/^(0|[1-9]\d*)$/.test(value)) throw stale();
  if (view.view === 'paths') return pathOptions(picker, view, view.choices?.[index]);
  if (view.view !== 'boards') throw stale();
  const choice = view.choices?.[index];
  if (!choice) throw stale();
  return { ...picker.base, view: 'paths', board: choice.name, space: choice.id, after: '' };
}

async function selectedView(picker: Picker, view: View<'selected'>) {
  const { board: { enrollmentInvites: registry, spaces }, editable, base, member } = picker;
  const page = await registry.selected(member, base.id, view.after);
  if (editable && spaces) button(picker, 'Choose channels', { ...base, view: 'boards', after: '' }, ButtonStyle.Primary);
  if (editable && (page.items.length || page.hidden || view.after)) button(picker, 'Clear all channels', { ...base, view: 'clear' });
  if (page.next !== null) button(picker, 'Next page', selected(picker, page.next));
  button(picker, 'Back to invitation', { kind: 'enrollmentUsers', id: base.id, after: 0 });
  const { description, files } = selectedPaths(page.items, page.hidden);
  return show(picker, description, files);
}

async function boardsView(picker: Picker, spaces: Spaces, view: View<'boards'>) {
  const page = await spaces.list({ member: picker.member }, view.after);
  if (page.items.length) picker.rows.push(indexedSelect(picker.save({ ...view, choices: page.items }), 'Named Boards', page.items.map(b => b.name)));
  if (page.next) button(picker, 'More Boards', { ...picker.base, view: 'boards', after: page.next });
  button(picker, 'Starting channels', selected(picker));
  return show(picker, '**Choose a named Board**' + (page.items.length ? '' : '\nNo readable Boards on this page.'));
}

async function pathsView(picker: Picker, spaces: Spaces, view: View<'paths'>) {
  if (!spaces.matches(view.board, view.space)) throw new Error(unavailable);
  const page = await spaces.channels({ member: picker.member }, view.board, '', view.after);
  if (page.items.length) picker.rows.push(indexedSelect(picker.save({ ...view, choices: page.items }), 'Choose a channel', page.items));
  if (page.next) button(picker, 'More channels', { ...view, after: page.next, choices: undefined });
  button(picker, 'Starting channels', selected(picker));
  return show(picker, '**' + escapeMarkdown(view.board) + '**' + (page.items.length ? '' : '\nNo readable channels on this page.'));
}

const isEdit = (view: ChannelPicker): view is Extract<ChannelPicker, ChannelEdit> => view.view === 'clear' || view.view === 'edit';

async function render(picker: Picker, view: ChannelPicker) {
  if (isEdit(view)) {
    if (!picker.editable) throw new Error('Only the owner can edit a pending invitation.');
    picker.base.version = await picker.board.enrollmentInvites.editChannels(picker.member, view);
    return selectedView(picker, selected(picker));
  }
  if (view.view === 'selected') return selectedView(picker, view);
  const { spaces } = picker.board;
  if (!spaces || !picker.editable) throw new Error(unavailable);
  return view.view === 'boards' ? boardsView(picker, spaces, view) : pathsView(picker, spaces, view);
}

export async function enrollmentChannels(input: ButtonInteraction | StringSelectMenuInteraction, board: BoardService,
  control: ChannelPicker, save: (control: EnrollmentInviteControl) => string) {
  const member = input.user.id;
  const { kind, id, version } = control;
  const editable = await board.enrollmentInvites.channelsEditable(member, id, version);
  const picker: Picker = { member, board, editable, save, base: { kind, id, version }, buttons: [], rows: [] };
  if (!input.isStringSelectMenu()) return render(picker, control);
  const next = await picked(picker, control, input);
  return 'content' in next ? next : render(picker, next);
}
