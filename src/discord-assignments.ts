import { threadIn, taskControlError } from './discord-board-interaction.js';
import { taskEnded, type Task } from './board.js';
import { selectRow, actionRow, discordButton, type ControlRows } from './components.js';
import { MessageFlags,
  type ButtonInteraction, type ChatInputCommandInteraction, type StringSelectMenuInteraction } from 'discord.js';
import type { BoardService } from './board-service.js';
import type { Config } from './config.js';

type AssignInput = ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction;
interface Assignment { interaction: AssignInput; board: BoardService; actor: string; task: Task & { recordAfter: string }; check: () => Promise<void> }
const changed = () => new Error('The assignment changed. Reopen /diswarm task assign.');

async function assignment(interaction: AssignInput, board: BoardService, channel: string): Promise<Assignment> {
  const actor = 'discord:' + interaction.user.id;
  const before = board.inThread(channel);
  if (!before?.recordAfter || before.owner !== actor) throw new Error('Only the task creator can assign it');
  const boundary = before.recordAfter;
  const check = async () => {
    if (!await board.postAccess(interaction.user.id, channel, 'write')) throw new Error('The original post is unavailable');
    if (!board.boundTask(before.id, channel, boundary)) throw new Error('The original post is unavailable');
  };
  await check();
  const task = board.inThread(channel);
  if (!task?.recordAfter) throw new Error('The original post is unavailable');
  if (interaction.isChatInputCommand() && taskEnded(task.state)) throw new Error(`Task is ${task.state}`);
  return { interaction, board, actor, task: { ...task, recordAfter: task.recordAfter }, check };
}

async function pick({ board, actor, check }: Assignment, interaction: StringSelectMenuInteraction, { id, version }: { id: string; version: string }) {
  const target = interaction.values[0];
  if (!target) throw new Error('Select a worker or the shared pool');
  const current = await board.ownerControl(actor, interaction.id, { action: 'assign', id, assignee: target === 'pool' ? null : target, expectedRevision: Number(version) }, check);
  await interaction.editReply({ content: 'Assigned to ' + (current.assignee ?? 'the shared pool') + '.', components: [], allowedMentions: { parse: [] } });
}

/** Applies a component press and returns the agent page to show, or undefined once the assignment is recorded. */
async function control(state: Assignment, interaction: ButtonInteraction | StringSelectMenuInteraction) {
  const { task } = state;
  const [, , action, id, boundary, version = '', cursor] = interaction.customId.split(':');
  if (id !== task.id || boundary !== task.recordAfter || !/^\d+$/.test(version)) throw changed();
  if (interaction.isStringSelectMenu() && action === 'pick') { await pick(state, interaction, { id: task.id, version }); return undefined; }
  if (!interaction.isButton() || action !== 'page') throw new Error('Unknown assignment control');
  return pageCursor(task, version, cursor);
}

function pageCursor(task: Task, version: string, cursor: string | undefined) {
  if (String(task.assignmentRevision ?? 0) !== version) throw changed();
  return Number(cursor);
}

async function showPicker({ interaction, board, actor, task }: Assignment, after: number) {
  const revision = task.assignmentRevision ?? 0;
  const agents = board.decisions.ownedAgents(interaction.user.id, after);
  const suffix = [task.id, task.recordAfter, revision].join(':');
  const options = [{ label: 'Shared pool', value: 'pool', description: 'Available to eligible workers' },
    { label: 'Me', value: actor, description: interaction.user.id },
    ...agents.slice(0, 20).map(agent => ({ label: agent.name, value: 'agent:' + agent.agent, description: agent.agent }))];
  const components: ControlRows = [
    selectRow('dx:assign:pick:' + suffix, 'Assign to…', options)
  ];
  const pages = [];
  if (after) pages.push({ label: 'First page', cursor: 0 });
  const next = agents[19];
  if (agents.length > 20 && next) pages.push({ label: 'Next agents', cursor: next.cursor });
  if (pages.length) {components.push(actionRow(...pages.map(page =>
    discordButton('dx:assign:page:' + suffix + ':' + page.cursor, page.label))));}
  await interaction.editReply({ content: 'Current assignment · ' + (task.assignee ?? 'shared pool') +
    (task.state === 'claimed' ? '\nThe current holder keeps its lease. The new assignment governs the next claim.' : ''), components, allowedMentions: { parse: [] } });
}

export async function interactAssignment(interaction: AssignInput, board: BoardService | undefined, config: Config) {
  let updated = false;
  try {
    const channel = threadIn(interaction.channel, config.boardForumId);
    if (!board || channel?.guildId !== config.guildId)
      {throw new Error('Open an adopted task in the configured forum');}
    if (interaction.isChatInputCommand()) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    else { await interaction.deferUpdate(); updated = true; }
    const state = await assignment(interaction, board, channel.id);
    const after = interaction.isChatInputCommand() ? 0 : await control(state, interaction);
    if (after !== undefined) await showPicker(state, after);
  } catch (error) {
    await taskControlError(interaction, error, updated);
  }
}
