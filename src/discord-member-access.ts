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
import type { BoardService } from './board-service.js';

function describeMember(view: { target: string; suspended: boolean; enrollments: number }) {
  const count = view.enrollments;
  return `<@${view.target}> · ${view.suspended ? 'Suspended' : 'Active'} · ${count} enrolled ${count === 1 ? 'agent' : 'agents'}`;
}

export function memberAccessCommand(group: SlashCommandSubcommandGroupBuilder) {
  return group.addSubcommand((c) =>
    c
      .setName('member-access')
      .setDescription('Manage a member’s access to this Board')
      .addUserOption((o) => o.setName('member').setDescription('Member to inspect or moderate'))
      .addStringOption((o) =>
        o
          .setName('action')
          .setDescription('Preview a change')
          .addChoices({ name: 'Suspend', value: 'suspend' }, { name: 'Reinstate', value: 'reinstate' })
      )
      .addStringOption((o) =>
        o.setName('reason').setDescription('Optional suspension reason for operators').setMaxLength(500)
      )
  );
}
export async function interactMemberAccess(
  input: ChatInputCommandInteraction | ButtonInteraction,
  board: BoardService | undefined
) {
  const slash = input.isChatInputCommand();
  if (slash) await input.deferReply({ flags: MessageFlags.Ephemeral });
  else await input.deferUpdate();
  try {
    const channel = input.channelId,
      moderator = input.user.id,
      actor = 'discord:' + moderator;
    if (
      !board ||
      !channel ||
      !input.guildId ||
      (channel !== board.tasks.forum && !(input.channel?.isThread() && input.channel.parentId === board.tasks.forum))
    )
      throw Error('Open member access in the Board forum or one of its posts.');
    const prefix = 'dx:member-access:',
      key = slash ? '' : input.customId.slice(prefix.length);
    const saved = slash ? undefined : board.browser.load(actor, channel, key);
    let content = '',
      button: ButtonBuilder | undefined;
    if (slash || saved?.kind === 'memberAccessList') {
      const target = slash ? input.options.getUser('member')?.id : undefined,
        action = slash ? input.options.getString('action') : null,
        reason = slash ? (input.options.getString('reason') ?? '') : '';
      if (!target) {
        if (action || reason) throw Error('Select the member to moderate.');
        const list = await board.memberAccess.list(moderator, saved?.kind === 'memberAccessList' ? saved.after : '');
        content = [
          'Suspended Board members',
          ...(list.items.length ? list.items.map((id) => '<@' + id + '>') : ['No suspended members on this page.'])
        ].join('\n');
        if (list.next)
          button = new ButtonBuilder()
            .setStyle(ButtonStyle.Secondary)
            .setLabel('Next page')
            .setCustomId(prefix + board.browser.save(actor, channel, { kind: 'memberAccessList', after: list.next }));
      } else {
        if (reason && action !== 'suspend') throw Error('Choose Suspend to include a reason.');
        const proposal = action
          ? await board.memberAccess.preview(moderator, target, action === 'suspend', reason)
          : undefined;
        const view = proposal?.view ?? (await board.memberAccess.inspect(moderator, target));
        content = describeMember(view);
        if (view.reason) content += '\nSuspension reason · ' + escapeMarkdown(view.reason);
        if (proposal) {
          content +=
            '\n' +
            (proposal.panel.suspend
              ? 'Suspend this member’s Board access and their agents.'
              : 'Restore Board access. Independently disabled or suspended agents keep their restrictions.');
          if (reason) content += '\nReason · ' + escapeMarkdown(reason);
          button = new ButtonBuilder()
            .setLabel(proposal.panel.suspend ? 'Suspend member' : 'Reinstate member')
            .setStyle(proposal.panel.suspend ? ButtonStyle.Danger : ButtonStyle.Primary)
            .setCustomId(prefix + board.browser.save(actor, channel, proposal.panel));
        }
      }
    } else {
      if (saved?.kind !== 'memberAccess') throw Error('Open member access again.');
      const result = await board.memberAccess.confirm(moderator, saved, key);
      content = describeMember(result);
    }
    await input.editReply({
      content,
      components: button ? [new ActionRowBuilder<ButtonBuilder>().addComponents(button)] : [],
      allowedMentions: { parse: [] }
    });
  } catch (error) {
    await input.editReply({
      content: error instanceof Error ? error.message : 'Member access is unavailable.',
      components: [],
      allowedMentions: { parse: [] }
    });
  }
}
