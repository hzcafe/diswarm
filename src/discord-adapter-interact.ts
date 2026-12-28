import { MessageFlags, type AutocompleteInteraction, type Interaction } from 'discord.js';
import type { BoardSlashRoute } from './discord-commands.js';
import { buttonPanel, commandPanel, componentForm, formPanel, menuPanel, panelRoutes } from './discord-board-interaction.js';
import { interactProfile } from './discord-profiles.js';
import { interactEnrollment } from './discord-enrollment.js';
import { interactGuests } from './discord-guests.js';
import { interactFiles } from './discord-files.js';
import { interactMemberAccess } from './discord-member-access.js';
import { interactAgentAccess, autocompleteAgentAccess } from './discord-agent-access.js';
import { autocompleteSpaceRecipient } from './discord-mention-picker.js';
import { interactRun, autocompleteRun } from './discord-runs.js';
import { interactTaskReply } from './discord-task-reply.js';
import { interactCorrection } from './discord-reply-corrections.js';
import { interactInbox } from './discord-forum-questions.js';
import { interactTaskBrowser, interactTaskHistory } from './discord-task-browser.js';
import { interactAssignment } from './discord-assignments.js';
import { interactPlan } from './discord-plans.js';
import { interactSpaces } from './discord-spaces.js';
import { interactDirectMessages } from './discord-direct-messages.js';
import { interactAgentChat } from './discord-agent-chat.js';
import { interactPresence } from './discord-presence.js';
import { interactActivity } from './discord-activity.js';
import { interactSearch } from './discord-search.js';
import { interactOperations } from './discord-operations.js';
import { interactNotes } from './discord-notes.js';
import { nativeCardControls } from './board-service.js';
import { connectedBridge, type DiscordHost } from './discord-adapter-host.js';
import { ephemeral, hasAutocomplete, hasSelectMenu, subcommandGroup } from './discord-adapter-guards.js';
import { recoveredFile, interactBoard } from './discord-adapter-board.js';
import { runSessionAccess } from './discord-adapter-delivery.js';
import { sessionCommand, type Control, type Route } from './discord-adapter-commands.js';
import { sessionPanels } from './discord-adapter-session-controls.js';

const accountControls = new Set(['dx:enroll', 'dx:profile']);
const sourceControls = new Set(['dx:inbox', 'dx:act', 'dx:search', 'dx:notes', 'dx:browse', 'dx:plan', 'dx:board']);
const transferCommands: ReadonlySet<string> = new Set<BoardSlashRoute>([
  'task/history', 'task/create', 'task/assign', 'task/reply', 'board/files', 'board/operations', 'board/guest',
  'board/space', 'board/chat', 'board/dm', 'board/agent-access', 'board/member-access', 'board/rotate'
]);

function boardPanels(host: DiscordHost) {
  const { config } = host;
  return panelRoutes([
    [['board/files', 'dx:files'], buttonPanel(i => interactFiles(i, host.board))],
    [['board/recovered-file'], commandPanel(i => recoveredFile(host, i))],
    [['run/*', 'dx:run'], i => interactRun(i, host.swarm?.runs, config, (member, id, mode) => runSessionAccess(host, member, id, mode))],
    [['board/guest', 'dx:guest'], buttonPanel(i => interactGuests(i, host.board))],
    [['board/member-access', 'dx:member-access'], buttonPanel(i => interactMemberAccess(i, host.board))],
    [['board/agent-access', 'dx:agent-access'], buttonPanel(i => interactAgentAccess(i, host.board))],
    [['board/invitations', 'dx:enroll'], menuPanel(i => interactEnrollment(i, host.board))],
    [['board/presence', 'dx:presence'], menuPanel(i => interactPresence(i, host.board))],
    [['board/activity', 'dx:act'], buttonPanel(i => interactActivity(i, host.board))],
    [['board/search', 'board/directory', 'dx:search'], buttonPanel(i => interactSearch(i, host.board))],
    [['board/operations', 'dx:ops'], buttonPanel(i => interactOperations(i, host.board, config))],
    [['board/space', 'dx:space'], i => interactSpaces(i, host.board, config)],
    [['board/dm', 'dx:dm'], i => interactDirectMessages(i, host.board)],
    [['board/chat', 'dx:chat'], i => interactAgentChat(i, host.board)],
    [['board/*', 'dx:inbox'], i => interactInbox(i, host.board, config, host.store)],
    [['dx:profile'], componentForm(i => interactProfile(i, host.board))],
    [['dx:correction'], componentForm(i => interactCorrection(i, host.board, config.boardForumId))],
    [['task/reply', 'dx:reply'], formPanel(i => interactTaskReply(i, host.board, config.boardForumId))],
    [['task/history', 'dx:history'], buttonPanel(i => interactTaskHistory(i, host.board, config.boardForumId))],
    [['task/notes', 'dx:notes'], i => interactNotes(i, host.board, config.boardForumId)],
    [['task/list', 'task/labels', 'task/reactions', 'dx:browse'], formPanel(i =>
      interactTaskBrowser(i, host.board, config.boardForumId, i.isChatInputCommand() ? host.boardInbox?.reactions : undefined))],
    [['task/assign', 'dx:assign'], menuPanel(i => interactAssignment(i, host.board, config))],
    [['task/plan', 'task/plan-status', 'task/needs', 'dx:plan'], formPanel(i => interactPlan(i, host.board, config.guildId, config.boardForumId))],
    [['task/*', 'dx:board'], formPanel(i => interactBoard(host, i))]
  ]);
}

type Panels = ReturnType<typeof boardPanels>;
export type Routes = { board: Panels; session: ReturnType<typeof sessionPanels> };
type Path = Route & { group?: string; family: string; path: string; controlPath: string };

async function autocomplete(host: DiscordHost, interaction: AutocompleteInteraction, panels: Panels) {
  const group = interaction.options.getSubcommandGroup(false);
  if (panels.has(String(group) + '/*') && host.board?.memberAccess.status(interaction.user.id).suspended) return interaction.respond([]);
  if (group === 'board') {
    const sub = interaction.options.getSubcommand();
    if (sub === 'agent-access') return autocompleteAgentAccess(interaction, host.board, host.config.guildId);
    if (sub === 'space') return autocompleteSpaceRecipient(interaction, host.board, host.config);
  }
  return autocompleteRun(interaction, host.swarm?.runs, host.config);
}

function controlInput(interaction: Interaction): interaction is Control {
  return interaction.isChatInputCommand() || interaction.isButton() || interaction.isModalSubmit()
    || (hasSelectMenu(interaction) && interaction.isStringSelectMenu());
}

function routeOf(interaction: Control): Path {
  if (interaction.isChatInputCommand()) {
    const group = subcommandGroup(interaction.options) ?? undefined;
    const sub = interaction.options.getSubcommand(false);
    const prefix = String(subcommandGroup(interaction.options));
    return { slash: true, group, sub, component: '', family: prefix + '/*', path: prefix + '/' + String(sub), controlPath: '' };
  }
  const [, controlPath = '', component = ''] = /^((dx:[^:]+)(?::[^:]+)?):/.exec(interaction.customId) ?? [];
  return { slash: false, component, family: component, path: controlPath, controlPath };
}

function staleControl(interaction: Control, access: { version: number; at: number }) {
  const message = interaction.isChatInputCommand() ? null : interaction.message;
  return access.version>0 && !!message && !!ephemeral(message) && message.createdTimestamp<=access.at;
}

/** Suspended members, and private controls opened before an access change, are turned away from board actions. */
async function boardAccessDenied(host: DiscordHost, interaction: Control, { slash, family }: Path, panels: Panels) {
  const board = host.board;
  if (!board || !panels.has(family) || accountControls.has(family)) return false;
  const access = board.memberAccess.status(interaction.user.id);
  const stalePrivateControl = !slash && staleControl(interaction, access);
  if (!access.suspended && !stalePrivateControl) return false;
  await interaction.reply({content:access.suspended?'Your access to this Board is suspended.':'Your Board access changed. Reopen this private control.',flags:MessageFlags.Ephemeral});
  return true;
}

function needsSource({ slash, group, path, component }: Path) {
  if (!slash) return sourceControls.has(component);
  return (group === 'board' || group === 'task') && !transferCommands.has(path);
}

/** During a writer transfer, task controls wait, except the inbox activation and the native card controls. */
async function transferBlocked(host: DiscordHost, interaction: Control, route: Path) {
  const board = host.board;
  if (!board?.transferred() || !needsSource(route)) return false;
  const allowed = !interaction.isChatInputCommand() && (interaction.customId.startsWith('dx:inbox:'+board.tasks.forum+':'+interaction.user.id+':activate:') ||
    nativeCardControls.has(route.controlPath));
  if (allowed) return false;
  await interaction.reply({ content: 'This task control is unavailable during the writer transfer.', flags: MessageFlags.Ephemeral });
  return true;
}

function ownsInteraction(interaction: Control) {
  return interaction.isChatInputCommand() ? ['diswarm', 'codex'].includes(interaction.commandName) : interaction.customId.startsWith('dx:');
}

async function authorized(host: DiscordHost, interaction: Control) {
  if (interaction.guildId === host.config.guildId && host.config.allowedUserIds.includes(interaction.user.id)) return true;
  await interaction.reply({ content: 'You are not configured to control this bot.', flags: MessageFlags.Ephemeral });
  return false;
}

async function routeControl(host: DiscordHost, interaction: Control, panels: Routes): Promise<void> {
  const route = routeOf(interaction);
  if (route.component === 'dx:review' && (interaction.isButton() || interaction.isModalSubmit()))
    {return host.approvalReviews.interact(connectedBridge(host), interaction);}
  if (await boardAccessDenied(host, interaction, route, panels.board) || await transferBlocked(host, interaction, route)) return undefined;
  const panel = panels.board.get(route.path) ?? panels.board.get(route.family);
  const handled = panel?.(interaction);
  if (handled) return handled;
  return sessionCommand(host, interaction, { route, panels: panels.session });
}

export async function routeInteraction(host: DiscordHost, interaction: Interaction, panels: Routes): Promise<void> {
  if (host.closed) return undefined;
  if (hasAutocomplete(interaction) && interaction.isAutocomplete()) return autocomplete(host, interaction, panels.board);
  if (!controlInput(interaction) || !ownsInteraction(interaction)) return undefined;
  if (!(await authorized(host, interaction))) return undefined;
  return routeControl(host, interaction, panels);
}

export function interactionRoutes(host: DiscordHost): Routes {
  return { board: boardPanels(host), session: sessionPanels(host) };
}
