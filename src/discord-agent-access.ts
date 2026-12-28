import { agentAccessLabels as labels } from './discord-commands.js';
import { savedForumPanel, inBoardForum, type BoardButtonHandler } from './discord-board-interaction.js';
import { actionRow, discordButton } from './components.js';
import { compact } from './render.js';
import {
  ButtonStyle,
  escapeMarkdown,
  type ActionRowBuilder,
  type ButtonBuilder,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction
} from 'discord.js';
import type { BoardService } from './board-service.js';
import { agentAccessActions, type AccessList, type AgentAccessAction, type AgentAccessPanel } from './board-agent-access.js';

type Access = BoardService['agentAccess'];
type AccessView = Awaited<ReturnType<Access['inspect']>>;
type Save = (control: AgentAccessPanel | AccessList) => string;
interface Settings { agent: string; action: AgentAccessAction | null; reason: string }
interface Outcome { view: AccessView; detail: string; confirmation?: ActionRowBuilder<ButtonBuilder> | undefined }
const dangerous: readonly AgentAccessAction[] = ['disable', 'suspend', 'revoke-key', 'make-reader', 'restore-worker'];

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
    !inBoardForum(input, forum)
  )
    {return input.respond([]);}
  try {
    const rows = await board.agentAccess.candidates(input.user.id, input.options.getFocused());
    return input.respond(rows.map((r) => ({ name: (r.name + ' · ' + r.agent).slice(0, 100), value: r.agent })));
  } catch {
    return input.respond([]);
  }
}

function accessAction(value: string | null) {
  if (value === null) return null;
  const action = agentAccessActions.find(known => known === value);
  if (!action) throw new Error('Choose an agent access action from the list.');
  return action;
}

function accessRequest(options: ChatInputCommandInteraction['options']) {
  const agent = options.getString('agent'); const list = options.getString('list');
  const action = accessAction(options.getString('action')); const reason = options.getString('reason') ?? '';
  if (agent && !list) return { kind: 'settings', agent, action, reason } as const;
  if (agent || action || reason) throw new Error('Choose an agent to change access, or open a list on its own.');
  return { kind: 'agentAccessList', scope: list === 'suspended' ? 'suspended' : 'mine', after: 0 } as const;
}

async function accessList(access: Access, member: string, { scope, after }: AccessList, save: Save) {
  const data = await access.list(member, scope, after);
  const rows = data.items.map(
    (v) => compact(escapeMarkdown(v.name), 60) + ' · ' + status(v) + ' · `' + v.agent + '`'
  );
  return {
    content: [
      scope === 'suspended' ? 'Suspended agents' : 'Your agents',
      ...rows,
      ...(rows.length ? [] : ['No enrollments on this page.'])
    ].join('\n'),
    components: data.next === null ? [] : [actionRow(discordButton(save({ kind: 'agentAccessList', scope, after: data.next }), 'Next page'))]
  };
}

async function settings(access: Access, member: string, { agent, action, reason }: Settings, save: Save): Promise<Outcome> {
  if (!action) {
    if (reason) throw new Error('Choose Suspend agent to supply a reason.');
    const view = await access.inspect(member, agent);
    return { view, detail: 'Available actions · ' + view.actions.map((a) => labels[a]).join(', ') };
  }
  const result = await access.preview(member, agent, action, reason);
  const button = discordButton(save(result.panel), labels[action], dangerous.includes(action) ? ButtonStyle.Danger : ButtonStyle.Primary);
  return {
    view: result.view,
    confirmation: actionRow(button),
    detail: effect[action] + (reason ? '\nReason · ' + escapeMarkdown(reason) : '')
  };
}

async function confirmed(access: Access, member: string, { token, ...panel }: AgentAccessPanel & { token: string }): Promise<Outcome> {
  return { view: await access.confirm(member, panel, token), detail: 'Recorded action · ' + labels[panel.action] };
}

export const interactAgentAccess: BoardButtonHandler = savedForumPanel({
  prefix: 'dx:agent-access:', kinds: ['agentAccess', 'agentAccessList'], service: board => board.agentAccess,
  location: 'agent access', stale: 'Open agent access again.', fallback: 'Agent access is unavailable.'
}, async (access, member, source, save) => {
  const request = source.kind === 'command' ? accessRequest(source.options) : { ...source.control, token: source.token };
  if (request.kind === 'agentAccessList') return accessList(access, member, request, save);
  const { view, detail, confirmation } = request.kind === 'settings'
    ? await settings(access, member, request, save)
    : await confirmed(access, member, request);
  const lines = [
    escapeMarkdown(view.name) + ' · ' + status(view),
    'Agent `' + view.agent + '` · Owner <@' + view.owner + '>',
    view.reason ? 'Suspension reason · ' + escapeMarkdown(view.reason) : '',
    detail
  ];
  return { content: lines.filter(Boolean).join('\n'), components: confirmation ? [confirmation] : [] };
});

