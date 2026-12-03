import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  type ButtonInteraction,
  type ChatInputCommandInteraction
} from 'discord.js';
import type { BoardService } from './board-service.js';
import type { Config } from './config.js';

export async function interactOperations(
  input: ChatInputCommandInteraction | ButtonInteraction,
  board: BoardService | undefined,
  config: Config
) {
  const member = input.user.id,
    forum = config.boardForumId;
  try {
    if (
      !board ||
      !forum ||
      !config.boardOperatorUserIds?.includes(member) ||
      input.guildId !== config.guildId ||
      (input.channelId !== forum && !(input.channel?.isThread() && input.channel.parentId === forum))
    )
      throw new Error('Open Board operations as a configured operator in the task forum.');
    if (input.isButton()) await input.deferUpdate();
    else await input.deferReply({ flags: MessageFlags.Ephemeral });
    if (!(await board.postAccess(member, forum, 'read'))) throw new Error('Board operations are unavailable here.');
    if (input.isButton()) {
      const [, , action, target, revision, owner] = input.customId.split(':');
      if (target !== forum || owner !== member || !/^\d+$/.test(revision ?? ''))
        throw new Error('Open your own Board operations panel.');
      if (action === 'drain' || action === 'resume') {
        if (!(await board.postAccess(member, forum, 'write')))
          throw new Error('You need write access to manage this board.');
        await board.changeAdmission('discord:' + member, input.id, action === 'drain', Number(revision));
      } else if (action !== 'refresh') throw new Error('Open Board operations again.');
    }
    const status = board.operations();
    const button = (action: string, label: string, style: ButtonStyle) =>
      new ButtonBuilder()
        .setCustomId(['dx', 'ops', action, forum, status.revision, member].join(':'))
        .setLabel(label)
        .setStyle(style);
    const workers = status.workers.map((w) => w.n + ' ' + w.stage).join(', ') || '0';
    const lines = [
      '**Board operations** · ' + (status.drained ? 'Drained' : status.draining ? 'Draining' : 'Accepting claims'),
      'Active claims · ' +
        status.activeClaims +
        (status.nextExpiry ? ' · next expiry <t:' + Math.floor(status.nextExpiry / 1000) + ':R>' : ''),
      'Workers · ' + workers,
      'Discord deliveries · ' + status.deliveries.pending + ' pending · ' + status.deliveries.blocked + ' blocked'
    ];
    if (status.writer && status.writer !== 'released')
      lines.push('Task writer · ' + status.writer + ' · generation ' + status.generation);
    if (status.managed)
      lines.push(
        'Native receipts · ' +
          status.managed.requests +
          ' pending · card edits · ' +
          status.managed.pendingCards +
          ' pending · ' +
          status.managed.retryingCards +
          ' retrying'
      );
    if (status.draining && !status.drained) lines.push('Current holders and their paired reviewers can finish.');
    await input.editReply({
      content: lines.join('\n'),
      allowedMentions: { parse: [] },
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          ...(!status.writer || status.writer === 'released' || status.writer === 'native'
            ? [
                button(
                  status.draining ? 'resume' : 'drain',
                  status.draining ? 'Reopen claims' : 'Drain new claims',
                  ButtonStyle.Secondary
                )
              ]
            : []),
          button('refresh', 'Refresh', ButtonStyle.Secondary)
        )
      ]
    });
  } catch (error) {
    const payload = {
      content: error instanceof Error ? error.message : 'Board operations are unavailable.',
      components: [],
      allowedMentions: { parse: [] }
    };
    if (input.deferred || input.replied) await input.editReply(payload);
    else await input.reply({ ...payload, flags: MessageFlags.Ephemeral });
  }
}
