import { deferPanel } from './discord-board-interaction.js';
import { selectRow, actionRow, discordButton as button } from './components.js';
import {
  ButtonBuilder,
  MessageFlags,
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

type Components = Array<NonNullable<InteractionEditReplyOptions['components']>[number]>;
type Detail = Awaited<ReturnType<BoardService['presence']['detail']>>;
type Poll = NonNullable<Detail['poll']>;
interface PresenceView { board: BoardService; member: string; prefix: string; after: number }

async function presenceList({ board, member, prefix, after }: PresenceView) {
  const page = await board.presence.list(member, after);
  const components: Components = [];
  if (page.items.length)
    {components.push(selectRow(prefix + 'choose:' + after, 'Choose an agent',
      page.items.map(a => ({ value: a.agent, label: a.name, description: a.agent }))));}
  const nav: ButtonBuilder[] = [];
  if (after > 0) nav.push(button(presenceListId(member), 'First page'));
  if (page.next !== null) nav.push(button(prefix + 'list:' + page.next, 'Next agents'));
  if (nav.length) components.push(actionRow(...nav));
  return { content: page.items.length ? '**Agent presence**' : 'No enrolled agents on this page.', components };
}

function cursorLines(poll: Poll, recent: boolean) {
  if (poll.cursor === null) return ['Initial read · backlog unknown'];
  const lines: string[] = [];
  if (recent && poll.waitingSince !== null && poll.observedAt - poll.waitingSince >= 10 * 60_000)
    {lines.push('Backlog observed for at least 10 minutes');}
  lines.push('Cursor ' + poll.cursor + ' since ' + time(poll.cursorSince ?? 0));
  lines.push(
    poll.waitingSince !== null
      ? 'Matching work observed since ' + time(poll.waitingSince)
      : 'No matching work at the last check'
  );
  return lines;
}

function pollLines(poll: Poll) {
  const scope =
    poll.scope.kind === 'chat'
      ? 'Private agent chat'
      : (poll.scope.channel ? '<#' + poll.scope.channel + '>' : 'Assigned task') + ' · ' + poll.scope.filter;
  const recent = Date.now() - poll.polledAt <= recentPollMs;
  const lines = ['Last poll · ' + time(poll.polledAt) + (poll.held || recent ? '' : ' · historical observation'), scope];
  if (poll.held) lines.push('Waiting for messages');
  return [...lines, ...cursorLines(poll, recent)];
}

async function presenceDetail({ board, member, prefix, after }: PresenceView, agent: string) {
  const status = await board.presence.detail(member, agent);
  const lines = [
    '**' + escapeMarkdown(status.name) + '**',
    'Last authenticated request · ' + (status.seenAt === null ? 'No observation' : time(status.seenAt)),
    ...(status.poll ? pollLines(status.poll) : ['No visible poll observation.'])
  ];
  const components: Components = [actionRow(
    button(prefix + 'detail:' + after + ':' + agent, 'Refresh'),
    button(prefix + 'list:' + after, 'Agents')
  )];
  return { content: lines.join('\n'), components };
}

type PresenceInput = ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction;

function presenceTarget(input: PresenceInput, prefix: string) {
  const [action, position, key] = input.isChatInputCommand()
    ? ['detail', '0', input.options.getString('agent')]
    : input.customId.slice(prefix.length).split(':');
  const agent = input.isStringSelectMenu() ? input.values[0] : action === 'detail' ? key : null;
  return { after: Number(position), agent };
}

export async function interactPresence(input: PresenceInput, board?: BoardService) {
  const member = input.user.id;
  const prefix = 'dx:presence:' + member + ':';
  if (!input.isChatInputCommand() && !input.customId.startsWith(prefix)) {
    await input.reply({ content: 'Open your own agent presence panel.', flags: MessageFlags.Ephemeral });
    return;
  }
  await deferPanel(input);
  try {
    if (!board || !input.guildId) throw new Error('Agent presence requires the configured Board.');
    const { after, agent } = presenceTarget(input, prefix);
    const view = { board, member, prefix, after };
    const { content, components } = agent ? await presenceDetail(view, agent) : await presenceList(view);
    await input.editReply({ content, components, allowedMentions: { parse: [] } });
  } catch (error) {
    await input.editReply({ content: error instanceof Error ? error.message : String(error), components: [], allowedMentions: { parse: [] } });
  }
}
