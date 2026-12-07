import { compact } from './render.js';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  escapeMarkdown,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type SlashCommandSubcommandGroupBuilder
} from 'discord.js';
import type { BoardService } from './board-service.js';
import { agentAccessActions, type AccessList, type AgentAccessAction } from './board-agent-access.js';

const labels: Record<AgentAccessAction, string> = {
  'make-reader': 'Designate read-only observer',
  'restore-worker': 'Restore worker role',
  disable: 'Disable agent',
  enable: 'Enable agent',
  suspend: 'Suspend agent',
  reinstate: 'Lift suspension',
  'revoke-key': 'Revoke current key'
};
const effect: Record<AgentAccessAction, string> = {
  'make-reader':
    'This agent will be able to read named Board channels and two-person Board conversations, including private history. It loses worker writes and access to personal Inboxes and owner chats.',
  'restore-worker':
    'Broad observer access ends. The agent can use its existing worker grants and scheduled work again.',
  disable: 'The agent loses Board access. You can enable it again using the same key.',
  enable: 'The agent can use its existing grants again with an active key.',
  suspend: 'The agent loses Board access. Only a Board operator can lift the suspension.',
  reinstate: 'The suspension ends. An owner-disabled agent stays disabled.',
  'revoke-key':
    'The current key and pending replacements are retired permanently. The owner can set a new key with prepare-rotation. Scheduled work under this identity keeps its grants.'
};
function status(view: {
  reader?: boolean;
  suspended: boolean;
  disabled: boolean;
  keyRevoked: boolean;
  ownerSuspended?: boolean;
}) {
  return (
    [
      view.reader ? 'Read-only observer' : '',
      view.ownerSuspended ? 'Owner suspended' : '',
      view.suspended ? 'Suspended' : '',
      view.disabled ? 'Disabled by owner' : '',
      view.keyRevoked ? 'Key revoked' : ''
    ]
      .filter(Boolean)
      .join(' · ') || 'Active'
  );
}
export function agentAccessCommand(group: SlashCommandSubcommandGroupBuilder) {
  return group.addSubcommand((c) =>
    c
      .setName('agent-access')
      .setDescription('Inspect or change access for an enrolled Board agent')
      .addStringOption((o) =>
        o.setName('agent').setDescription('Find an enrollment by name or ID').setAutocomplete(true)
      )
      .addStringOption((o) =>
        o
          .setName('action')
          .setDescription('Preview a change')
          .addChoices(...agentAccessActions.map((value) => ({ name: labels[value], value })))
      )
      .addStringOption((o) =>
        o
          .setName('list')
          .setDescription('Browse enrollments')
          .addChoices(
            { name: 'My agents', value: 'mine' },
            { name: 'Suspended agents (operators)', value: 'suspended' }
          )
      )
      .addStringOption((o) =>
        o.setName('reason').setDescription('Optional reason for a moderator suspension').setMaxLength(500)
      )
  );
}
export async function autocompleteAgentAccess(
  input: AutocompleteInteraction,
  board: BoardService | undefined,
  guild: string
) {
  const forum = board?.tasks.forum;
  if (
    !board ||
    input.guildId !== guild ||
    !input.channelId ||
    (input.channelId !== forum && !(input.channel?.isThread() && input.channel.parentId === forum))
  )
    return input.respond([]);
  try {
    const rows = await board.agentAccess.candidates(input.user.id, String(input.options.getFocused()));
    return input.respond(rows.map((r) => ({ name: (r.name + ' · ' + r.agent).slice(0, 100), value: r.agent })));
  } catch {
    return input.respond([]);
  }
}
export async function interactAgentAccess(
  input: ChatInputCommandInteraction | ButtonInteraction,
  board: BoardService | undefined
) {
  const slash = input.isChatInputCommand();
  if (slash) await input.deferReply({ flags: MessageFlags.Ephemeral });
  else await input.deferUpdate();
  try {
    const member = input.user.id,
      channel = input.channelId;
    if (
      !board ||
      !channel ||
      !input.guildId ||
      (channel !== board.tasks.forum &&
        !(input.channel?.isThread() && input.channel.parentId === board.tasks.forum))
    )
      throw Error('Open agent access in the Board forum or one of its posts.');
    const actor = 'discord:' + member;
    let view,
      confirmation,
      detail = '';
    const saved = slash
      ? undefined
      : board.browser.load(actor, channel, input.customId.slice('dx:agent-access:'.length));
    const list = slash ? input.options.getString('list') : undefined;
    if (slash ? !input.options.getString('agent') || list : saved?.kind === 'agentAccessList') {
      if (slash && ['agent', 'action', 'reason'].some((k) => input.options.getString(k)))
        throw Error('Choose an agent to change access, or open a list on its own.');
      const page: AccessList =
        saved?.kind === 'agentAccessList'
          ? saved
          : { kind: 'agentAccessList', scope: list === 'suspended' ? 'suspended' : 'mine', after: 0 };
      const data = await board.agentAccess.list(member, page.scope, page.after);
      const rows = data.items.map(
        (v) => compact(escapeMarkdown(v.name), 60) + ' · ' + status(v) + ' · `' + v.agent + '`'
      );
      const token =
        data.next === null ? undefined : board.browser.save(actor, channel, { ...page, after: data.next });
      const components = token
        ? [
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              new ButtonBuilder()
                .setCustomId('dx:agent-access:' + token)
                .setLabel('Next page')
                .setStyle(ButtonStyle.Secondary)
            )
          ]
        : [];
      await input.editReply({
        content: [
          page.scope === 'suspended' ? 'Suspended agents' : 'Your agents',
          ...rows,
          ...(rows.length ? [] : ['No enrollments on this page.'])
        ].join('\n'),
        components,
        allowedMentions: { parse: [] }
      });
      return;
    }
    if (slash) {
      const agent = input.options.getString('agent', true),
        action = input.options.getString('action') as AgentAccessAction | null;
      const reason = input.options.getString('reason') ?? '';
      if (action) {
        const result = await board.agentAccess.preview(member, agent, action, reason);
        view = result.view;
        const token = board.browser.save(actor, channel, result.panel);
        const button = new ButtonBuilder()
          .setCustomId('dx:agent-access:' + token)
          .setLabel(labels[action])
          .setStyle(
            ['disable', 'suspend', 'revoke-key', 'make-reader', 'restore-worker'].includes(action)
              ? ButtonStyle.Danger
              : ButtonStyle.Primary
          );
        confirmation = new ActionRowBuilder<ButtonBuilder>().addComponents(button);
        detail = effect[action] + (reason ? '\nReason · ' + escapeMarkdown(reason) : '');
      } else {
        if (reason) throw Error('Choose Suspend agent to supply a reason.');
        view = await board.agentAccess.inspect(member, agent);
        detail = 'Available actions · ' + view.actions.map((a) => labels[a]).join(', ');
      }
    } else {
      const token = input.customId.slice('dx:agent-access:'.length);
      const panel = saved;
      if (panel?.kind !== 'agentAccess') throw Error('Open agent access again.');
      view = await board.agentAccess.confirm(member, panel, token);
      detail = 'Recorded action · ' + labels[panel.action];
    }
    const lines = [
      escapeMarkdown(view.name) + ' · ' + status(view),
      'Agent `' + view.agent + '` · Owner <@' + view.owner + '>',
      view.reason ? 'Suspension reason · ' + escapeMarkdown(view.reason) : '',
      detail
    ];
    await input.editReply({
      content: lines.filter(Boolean).join('\n'),
      components: confirmation ? [confirmation] : [],
      allowedMentions: { parse: [] }
    });
  } catch (e) {
    await input.editReply({
      content: e instanceof Error ? e.message : 'Agent access is unavailable.',
      components: [],
      allowedMentions: { parse: [] }
    });
  }
}
