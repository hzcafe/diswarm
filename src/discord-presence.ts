import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  StringSelectMenuBuilder,
  escapeMarkdown,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type StringSelectMenuInteraction,
  type InteractionEditReplyOptions
} from 'discord.js';
import { recentPollMs } from './board-presence.js';
import type { BoardService } from './board-service.js';

export function presenceListId(owner: string) {
  return 'dx:presence:' + owner + ':list:0';
}

const time = (ms: number) => '<t:' + Math.floor(ms / 1000) + ':R>';
const button = (id: string, label: string) =>
  new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(ButtonStyle.Secondary);

export async function interactPresence(
  input: ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction,
  board?: BoardService
) {
  const member = input.user.id,
    prefix = 'dx:presence:' + member + ':';
  const slash = input.isChatInputCommand();
  if (!slash && !input.customId.startsWith(prefix)) {
    await input.reply({ content: 'Open your own agent presence panel.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (slash) await input.deferReply({ flags: MessageFlags.Ephemeral });
  else await input.deferUpdate();
  try {
    if (!board || !input.guildId) throw Error('Agent presence requires the configured Board.');
    const [action, position, key] = slash
      ? ['detail', '0', input.options.getString('agent')]
      : input.customId.slice(prefix.length).split(':');
    const after = Number(position),
      agent = input.isStringSelectMenu() ? input.values[0] : action === 'detail' ? key : null;
    const components: NonNullable<InteractionEditReplyOptions['components']>[number][] = [];
    let content: string;
    if (!agent) {
      const page = await board.presence.list(member, after);
      content = page.items.length ? '**Agent presence**' : 'No enrolled agents on this page.';
      if (page.items.length)
        components.push(
          new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId(prefix + 'choose:' + after)
              .setPlaceholder('Choose an agent')
              .addOptions(page.items.map((a) => ({ value: a.agent, label: a.name, description: a.agent })))
          )
        );
      const nav: ButtonBuilder[] = [];
      if (after > 0) nav.push(button(presenceListId(member), 'First page'));
      if (page.next !== null) nav.push(button(prefix + 'list:' + page.next, 'Next agents'));
      if (nav.length) components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(nav));
    } else {
      const status = await board.presence.detail(member, agent);
      const { poll } = status;
      const lines = [
        '**' + escapeMarkdown(status.name) + '**',
        'Last authenticated request · ' + (status.seenAt === null ? 'No observation' : time(status.seenAt))
      ];
      if (poll) {
        const scope =
          poll.scope.kind === 'chat'
            ? 'Private agent chat'
            : (poll.scope.channel ? '<#' + poll.scope.channel + '>' : 'Assigned task') + ' · ' + poll.scope.filter;
        const recent = Date.now() - poll.polledAt <= recentPollMs;
        lines.push(
          'Last poll · ' + time(poll.polledAt) + (poll.held || recent ? '' : ' · historical observation'),
          scope
        );
        if (poll.held) lines.push('Waiting for messages');
        if (poll.cursor === null) lines.push('Initial read · backlog unknown');
        else {
          if (recent && poll.waitingSince !== null && poll.observedAt - poll.waitingSince >= 10 * 60_000)
            lines.push('Backlog observed for at least 10 minutes');
          lines.push('Cursor ' + poll.cursor + ' since ' + time(poll.cursorSince!));
          lines.push(
            poll.waitingSince !== null
              ? 'Matching work observed since ' + time(poll.waitingSince)
              : 'No matching work at the last check'
          );
        }
      } else lines.push('No visible poll observation.');
      content = lines.join('\n');
      components.push(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          button(prefix + 'detail:' + after + ':' + agent, 'Refresh'),
          button(prefix + 'list:' + after, 'Agents')
        )
      );
    }
    await input.editReply({ content, components, allowedMentions: { parse: [] } });
  } catch (error) {
    await input.editReply({ content: (error as Error).message, components: [], allowedMentions: { parse: [] } });
  }
}
