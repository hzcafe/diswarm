import { guestLabels as labels } from './discord-commands.js';
import { savedForumPanel, type BoardButtonHandler } from './discord-board-interaction.js';
import { buttonRows, discordButton } from './components.js';
import {
  ButtonBuilder,
  ButtonStyle,
  escapeMarkdown,
  type ChatInputCommandInteraction
} from 'discord.js';
import type { GuestAction } from './board-guests.js';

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
function guestOptions(options: ChatInputCommandInteraction['options'], member: string) {
  const agent = options.getString('agent'); const person = options.getUser('member');
  if (agent && person) throw new Error('Choose one member or agent.');
  const name = options.getString('board', true).trim();
  const target = agent ? 'agent:' + agent : 'discord:' + (person?.id ?? member);
  const action = options.getString('action') as GuestAction | null; const path = options.getString('path') ?? '';
  if (path && !action) throw new Error('Choose an invitation or withdrawal action for this channel.');
  return { name, target, action, path };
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
  const result = await spaces.guestAccess(member, name, target, action ?? undefined, path, confirmation);
  const view = result.view;
  const lines = [
    target.startsWith('discord:') ? '<@' + target.slice(8) + '>' : 'Agent `' + target.slice(6) + '`',
    (view.guest ? 'Guest on ' : 'Member on ') + escapeMarkdown(name)
  ];
  const buttons: ButtonBuilder[] = [];
  if (action) {
    if (path) lines.push('Channel `' + path + '`');
    if (result.panel) {
      lines.push(effects[action]);
      buttons.push(
        discordButton(
          save(result.panel),
          labels[action],
          ButtonStyle.Primary
        )
      );
    } else lines.push('Confirmed · ' + labels[action]);
  } else {
    let end = 'after' in selection ? selection.after : 0;
    const start = end;
    while (end < view.channels.length && end < start + 10) {
      const item = view.channels[end]!;
        const line = '`' + item.path + '` · ' + item.rights;
      if (lines.join('\n').length + line.length > 3800 && end > start) break;
      lines.push(line);
      end++;
    }
    if (view.guest && !view.channels.length) lines.push('No channel invitations.');
    if (end < view.channels.length)
      {buttons.push(
        discordButton(
          save({ kind: 'guestRoster', name, target, after: end }),
          'More invitations'
        )
      );}
  }
  return {
    content: '', embeds: [{ title: 'Guest access', description: lines.join('\n') }],
    components: buttonRows(buttons)
  };
});
