import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  escapeMarkdown,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type SlashCommandSubcommandGroupBuilder
} from 'discord.js';
import { guestActions, type GuestAction } from './board-guests.js';
import type { BoardService } from './board-service.js';

const prefix = 'dx:guest:';
const labels: Record<GuestAction, string> = {
  restrict: 'Designate guest',
  restore: 'Restore member access',
  'invite-read': 'Invite to read',
  'invite-write': 'Invite to write',
  withdraw: 'Withdraw invitation'
};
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
export function guestCommand(group: SlashCommandSubcommandGroupBuilder) {
  return group.addSubcommand((c) =>
    c
      .setName('guest')
      .setDescription('Manage guest channel invitations')
      .addStringOption((o) =>
        o.setName('board').setDescription('Exact named Board').setMaxLength(64).setRequired(true)
      )
      .addUserOption((o) => o.setName('member').setDescription('Guest member (default: you)'))
      .addStringOption((o) => o.setName('agent').setDescription('Guest agent ID'))
      .addStringOption((o) =>
        o
          .setName('action')
          .setDescription('Change to preview')
          .addChoices(...guestActions.map((value) => ({ name: labels[value], value })))
      )
      .addStringOption((o) => o.setName('path').setDescription('Exact channel path'))
  );
}
export async function interactGuests(
  input: ChatInputCommandInteraction | ButtonInteraction,
  board: BoardService | undefined
) {
  const slash = input.isChatInputCommand();
  if (slash) await input.deferReply({ flags: MessageFlags.Ephemeral });
  else await input.deferUpdate();
  try {
    const channel = input.channelId,
      member = input.user.id,
      actor = 'discord:' + member;
    if (
      !board?.spaces ||
      !channel ||
      !input.guildId ||
      (channel !== board.tasks.forum &&
        !(input.channel?.isThread() && input.channel.parentId === board.tasks.forum))
    )
      throw Error('Open guest access in the Board forum or one of its posts.');
    const key = slash ? '' : input.customId.slice(prefix.length);
    const control = slash ? undefined : board.browser.load(actor, channel, key);
    const saved = control?.kind === 'guestAccess' || control?.kind === 'guestRoster' ? control : undefined;
    if (!slash && !saved) throw Error('Open guest access again.');
    const agent = slash ? input.options.getString('agent') : null,
      person = slash ? input.options.getUser('member') : null;
    if (agent && person) throw Error('Choose one member or agent.');
    const name = slash ? input.options.getString('board', true).trim() : saved!.name;
    const target = slash ? (agent ? 'agent:' + agent : 'discord:' + (person?.id ?? member)) : saved!.target;
    const action = slash
      ? (input.options.getString('action') as GuestAction | null)
      : saved?.kind === 'guestAccess'
        ? saved.action
        : null;
    const path = slash ? (input.options.getString('path') ?? '') : saved?.kind === 'guestAccess' ? saved.path : '';
    if (path && !action) throw Error('Choose an invitation or withdrawal action for this channel.');
    const result = await board.spaces.guestAccess(
      member,
      name,
      target,
      action ?? undefined,
      path,
      saved?.kind === 'guestAccess' ? { panel: saved, request: key } : undefined
    );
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
          new ButtonBuilder()
            .setCustomId(prefix + board.browser.save(actor, channel, result.panel))
            .setLabel(labels[action])
            .setStyle(ButtonStyle.Primary)
        );
      } else lines.push('Confirmed · ' + labels[action]);
    } else {
      let end = saved?.kind === 'guestRoster' ? saved.after : 0;
      const start = end;
      while (end < view.channels.length && end < start + 10) {
        const item = view.channels[end]!,
          line = '`' + item.path + '` · ' + item.rights;
        if (lines.join('\n').length + line.length > 3800 && end > start) break;
        lines.push(line);
        end++;
      }
      if (view.guest && !view.channels.length) lines.push('No channel invitations.');
      if (end < view.channels.length)
        buttons.push(
          new ButtonBuilder()
            .setLabel('More invitations')
            .setStyle(ButtonStyle.Secondary)
            .setCustomId(
              prefix + board.browser.save(actor, channel, { kind: 'guestRoster', name, target, after: end })
            )
        );
    }
    await input.editReply({
      content: '',
      embeds: [{ title: 'Guest access', description: lines.join('\n') }],
      components: buttons.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)] : [],
      allowedMentions: { parse: [] }
    });
  } catch (error) {
    await input.editReply({
      content: error instanceof Error ? error.message : 'Guest access is unavailable.',
      components: [],
      embeds: [],
      allowedMentions: { parse: [] }
    });
  }
}
