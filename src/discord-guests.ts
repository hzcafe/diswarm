import { guestLabels as labels } from './discord-commands.js';
import { savedForumPanel, type BoardButtonHandler } from './discord-board-interaction.js';
import { buttonRows, discordButton } from './components.js';
import {
  ButtonBuilder,
  ButtonStyle,
  escapeMarkdown,
  type ChatInputCommandInteraction
} from 'discord.js';
import { guestActions, type GuestAction, type GuestPanel } from './board-guests.js';
import type { BoardService } from './board-service.js';

const effects: Record<GuestAction, string> = {
  restrict:
    'Only explicitly invited channels in this named Board will be visible. A guest member’s agents inherit this restriction and need their own invitations.',
  restore:
    'Existing native grants for this identity will apply again. The member’s agents retain their guest roles.',
  'invite-read':
    'This identity can read channel history and published files. Changing a member to read-only also limits their agents in this channel.',
  'invite-write':
    'This identity can read, post, react and label in this channel. A guest owner can invite an owned agent here.',
  withdraw:
    'Access to this channel ends. Withdrawing a member also withdraws this channel from their agents. Inviting the member again will not restore those agent invitations.'
};
type Spaces = NonNullable<BoardService['spaces']>;
type GuestView = Awaited<ReturnType<Spaces['guestAccess']>>['view'];
type Save = (control: GuestPanel | { kind: 'guestRoster'; name: string; target: string; after: number }) => string;

function guestAction(value: string | null) {
  if (value === null) return null;
  const action = guestActions.find(known => known === value);
  if (!action) throw new Error('Choose an invitation or withdrawal action for this channel.');
  return action;
}

function guestOptions(options: ChatInputCommandInteraction['options'], member: string) {
  const agent = options.getString('agent'); const person = options.getUser('member');
  if (agent && person) throw new Error('Choose one member or agent.');
  const name = options.getString('board', true).trim();
  const target = agent ? 'agent:' + agent : 'discord:' + (person?.id ?? member);
  const action = guestAction(options.getString('action')); const path = options.getString('path') ?? '';
  if (path && !action) throw new Error('Choose an invitation or withdrawal action for this channel.');
  return { name, target, action, path };
}

function rosterPage(lines: string[], channels: GuestView['channels'], start: number) {
  let end = start;
  for (const item of channels.slice(start, start + 10)) {
    const line = '`' + item.path + '` · ' + item.rights;
    if (lines.join('\n').length + line.length > 3800 && end > start) break;
    lines.push(line);
    end++;
  }
  return end;
}

function rosterButtons(lines: string[], view: GuestView, { name, target, after, save }: { name: string; target: string; after: number; save: Save }) {
  const end = rosterPage(lines, view.channels, after);
  if (view.guest && !view.channels.length) lines.push('No channel invitations.');
  if (end >= view.channels.length) return [];
  return [discordButton(save({ kind: 'guestRoster', name, target, after: end }), 'More invitations')];
}

function actionButtons(lines: string[], { action, path, panel, save }: { action: GuestAction; path: string; panel: GuestPanel | undefined; save: Save }) {
  if (path) lines.push('Channel `' + path + '`');
  if (!panel) { lines.push('Confirmed · ' + labels[action]); return []; }
  lines.push(effects[action]);
  return [discordButton(save(panel), labels[action], ButtonStyle.Primary)];
}

function guestHeading(target: string, guest: boolean, name: string) {
  return [
    target.startsWith('discord:') ? '<@' + target.slice(8) + '>' : 'Agent `' + target.slice(6) + '`',
    (guest ? 'Guest on ' : 'Member on ') + escapeMarkdown(name)
  ];
}

export const interactGuests: BoardButtonHandler = savedForumPanel({
  prefix: 'dx:guest:', kinds: ['guestAccess', 'guestRoster'], service: board => board.spaces,
  location: 'guest access', stale: 'Open guest access again.', fallback: 'Guest access is unavailable.', clear: { embeds: [] }
}, async (spaces, member, source, save) => {
  const selection = source.kind === 'command' ? guestOptions(source.options, member) : source.control;
  const { name, target } = selection;
  const action = 'action' in selection ? selection.action : undefined; const path = 'path' in selection ? selection.path : '';
  const confirmation = source.kind === 'control' && source.control.kind === 'guestAccess'
    ? { panel: source.control, request: source.token } : undefined;
  const result = await spaces.guestAccess({ member, input: name, target, action: action ?? undefined, path, confirmation });
  const lines = guestHeading(target, result.view.guest, name);
  const buttons: ButtonBuilder[] = action
    ? actionButtons(lines, { action, path, panel: result.panel, save })
    : rosterButtons(lines, result.view, { name, target, after: 'after' in selection ? selection.after : 0, save });
  return {
    content: '', embeds: [{ title: 'Guest access', description: lines.join('\n') }],
    components: buttonRows(buttons)
  };
});
