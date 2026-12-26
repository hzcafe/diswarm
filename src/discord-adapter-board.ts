import { ChannelType, MessageFlags, TextInputStyle, type ButtonInteraction, type ChatInputCommandInteraction,
  type ModalSubmitInteraction, type ThreadChannel } from 'discord.js';
import { threadIn, inBoardForum } from './discord-board-interaction.js';
import { discordLabelPairs } from './discord-task-browser.js';
import { labelEdits, planLabels } from './board-labels.js';
import { isCardLaunch, type BoardService } from './board-service.js';
import type { Task } from './board.js';
import { compactError } from './render.js';
import { textModal, actionRow, textInput } from './components.js';
import { defaultArtifacts } from './config.js';
import { MissingThreadError } from './chat.js';
import type { DiscordHost } from './discord-adapter-host.js';
import { booleanOption } from './discord-adapter-guards.js';

const taskForms = new Map<string, { actor: 'owner' | 'holder'; title: string }>([
  ['cancel', { actor: 'owner', title: 'Cancel task' }], ['hold', { actor: 'owner', title: 'Hold task' }],
  ['complete', { actor: 'holder', title: 'Complete task' }], ['fail', { actor: 'holder', title: 'Report task failure' }]
]);
type TaskForm = typeof taskForms extends Map<string, infer F> ? F : never;
type ControlInput = ButtonInteraction | ModalSubmitInteraction;
type TaskControl = {
  host: DiscordHost; board: BoardService; interaction: ControlInput; actor: string; channelId: string;
  action: string; id: string; epoch: number; state?: string; holdVersion?: string; task: Task;
};

/** The current value. A shutdown can begin while a control waits on Discord. */
const closing = (host: DiscordHost) => host.closed;

export async function recoveredFile(host: DiscordHost, interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const forum = host.config.boardForumId; const artifacts = host.config.artifacts ?? defaultArtifacts;
  if (!host.board || !forum || !artifacts.enabled || !inBoardForum(interaction, forum)) {
    await interaction.editReply('Open the task forum to download a recovered file.');
    return;
  }
  try {
    const file = await host.board.recoveredFile(
      interaction.options.getString('origin', true), interaction.options.getString('upload', true), { member: interaction.user.id }
    );
    if (file.bytes.length > artifacts.maxFileBytes) throw new Error('File exceeds the configured Discord limit.');
    await interaction.editReply({ files: [{ name: file.name, attachment: file.bytes }], allowedMentions: { parse: [] } });
  } catch {
    await interaction.editReply('Recovered file unavailable.');
  }
}

function checkActor({ action, task, actor }: TaskControl, form: TaskForm) {
  if (form.actor === 'owner' && task.owner !== actor) throw new Error(`Only the task creator can ${action} it`);
  if (form.actor === 'holder' && (task.holder !== actor || task.state !== 'claimed')) throw new Error('This claim is no longer yours');
}

function checkForm(control: TaskControl, form: TaskForm) {
  const { action, epoch, state, holdVersion, task } = control;
  checkActor(control, form);
  if (epoch !== task.epoch || (form.actor === 'owner' && state !== task.state) ||
      (action === 'hold' && String(task.holdRevision ?? 0) !== holdVersion)) throw new Error('This task control is out of date');
}

async function showTaskForm(control: TaskControl, interaction: ButtonInteraction, form: TaskForm) {
  checkForm(control, form);
  const complete = control.action === 'complete';
  const input = textInput('reason', complete ? 'Result (optional)' : 'Reason', 2000, TextInputStyle.Paragraph).setRequired(!complete);
  const modal = textModal(interaction.customId, form.title, input);
  if (control.action === 'hold') {modal.addComponents(actionRow(
    textInput('kind', 'Hold kind (optional)', 64, TextInputStyle.Short).setRequired(false)));}
  await interaction.showModal(modal);
}

const formReason = (interaction: ControlInput) => interaction.isButton() ? undefined : interaction.fields.getTextInputValue('reason');

async function launchWorker({ host, board, interaction, channelId, id, epoch, state, task }: TaskControl, mode: Parameters<NonNullable<DiscordHost['swarm']>['launch']>[0]['mode']) {
  const swarm = host.swarm;
  if (!swarm) throw new Error('Swarm launches are disabled');
  if (!host.config.swarm?.launcherUserIds.includes(interaction.user.id)) throw new Error('Only a configured swarm launcher can start a worker');
  if (task.state === 'ready' && task.epoch === epoch) await host.boardInbox?.scan(task);
  if (closing(host) || board.inThread(channelId)?.recordAfter !== task.recordAfter)
    {throw new Error('This task post is no longer active');}
  await swarm.launch({ actor: interaction.user.id, request: interaction.id, channel: channelId, task: id, epoch, version: state, mode });
}

function holdTask({ board, interaction, actor, id, epoch, state, holdVersion }: TaskControl, modal: ModalSubmitInteraction) {
  board.act(actor,interaction.id,{action:'hold',id,reason:modal.fields.getTextInputValue('reason'),kind:modal.fields.getTextInputValue('kind').trim() || undefined,
    expectedState:state,expectedEpoch:epoch,expectedRevision:Number(holdVersion)});
}

async function unblockTask({ board, interaction, actor, id, epoch, state, task }: TaskControl) {
  if (state === undefined && task.ownerHold) throw new Error('This question is no longer active');
  await board.ownerControl(actor, interaction.id, {
    action: 'unblock',
    id,
    epoch,
    expectedRevision: state === undefined ? undefined : Number(state)
  });
}

async function ownerChange(control: TaskControl, action: 'cancel' | 'reopen') {
  const { host, board, interaction, actor, id, epoch, state } = control;
  if (!state) throw new Error('This task control is out of date');
  const change = { id, expectedEpoch: epoch, expectedState: state };
  await board.ownerControl(actor, interaction.id, action === 'cancel' ? { action, ...change, reason: formReason(interaction) } : { action, ...change });
  if (!board.transferred()) return;
  try { await host.deliverNativeCards(); }
  catch { throw new Error('The task change was recorded. A card update is queued for retry.'); }
}

async function applyControl(control: TaskControl) {
  const { board, interaction, actor, action, id, epoch } = control;
  if (isCardLaunch(action)) await launchWorker(control, action);
  else if (action === 'hold' && interaction.isModalSubmit()) holdTask(control, interaction);
  else if (action === 'unblock') await unblockTask(control);
  else if (action === 'cancel' || action === 'reopen') await ownerChange(control, action);
  else await board.workerControl({ actor, request: interaction.id, action, id, epoch, result: formReason(interaction) });
}

function controlTarget(board: BoardService, interaction: ControlInput) {
  const [, , action, id, epochText, state, holdVersion] = interaction.customId.split(':');
  const epoch = Number(epochText);
  const channelId = interaction.channelId;
  const bound = channelId ? board.inThread(channelId) : undefined;
  if (!channelId || !action || !id || bound?.id !== id || !Number.isSafeInteger(epoch) || epoch < 0) throw new Error('This control belongs to another task');
  return { action, id, epoch, state, holdVersion, channelId, bound };
}

async function readControl(host: DiscordHost, board: BoardService, interaction: ControlInput, actor: string): Promise<TaskControl> {
  const { action, id, epoch, state, holdVersion, channelId, bound } = controlTarget(board, interaction);
  const task = board.transferred() && interaction.isButton() ? await board.readTask(id) : bound;
  return { host, board, interaction, actor, channelId, action, id, epoch, state, holdVersion, task };
}

/** Shows the form a button opens; true once shown. Only a form submitted from its task card goes on. */
async function formStep(control: TaskControl, interaction: ControlInput) {
  const form = taskForms.get(control.action);
  if (interaction.isButton() && form) {
    await showTaskForm(control, interaction, form);
    return true;
  }
  if (!interaction.isButton() && (!interaction.isFromMessage() || !form)) throw new Error('Unknown task form');
  return false;
}

async function boardControl(host: DiscordHost, board: BoardService, interaction: ControlInput, actor: string): Promise<void> {
  let acknowledged = false;
  try {
    const control = await readControl(host, board, interaction, actor);
    if (await formStep(control, interaction)) return;
    await interaction.deferUpdate();
    acknowledged = true;
    if (closing(host) || board.inThread(control.channelId)?.id !== control.id)
      {throw new Error('This task post is no longer active');}
    await applyControl(control);
  } catch (error) {
    const response = { content: compactError(error), flags: MessageFlags.Ephemeral as const, allowedMentions: { parse: [] } };
    if (acknowledged) await interaction.followUp(response);
    else await interaction.reply(response);
  }
}

type BoardCommand = { host: DiscordHost; board: BoardService; interaction: ChatInputCommandInteraction; channel: ThreadChannel; forum: string; actor: string };

async function linkTask({ host, board, interaction, channel, forum, actor }: BoardCommand) {
  const id = interaction.options.getString('id', true);
  const current = board.tasks.get(id);
  if (current.channel && current.channel !== channel.id) {
    try { await host.channel(current.channel, false, true, forum); }
    catch (error) {
      if (!(error instanceof MissingThreadError)) throw error;
      board.unlink(current.channel);
    }
  }
  if (closing(host)) throw new Error('Diswarm is shutting down');
  return board.act(actor, interaction.id, { action: 'link', id, channel: channel.id, recordAfter: interaction.id });
}

async function createTask({ board, interaction, channel, actor }: BoardCommand) {
  const options = interaction.options;
  const needs = options.getString('needs')?.trim().split(/\s+/).filter(Boolean) ?? [];
  const text = options.getString('text') ?? channel.name;
  const pairs = discordLabelPairs(options.getString('labels'));
  const create = { action:'create' as const,text,needs,labels:pairs ? planLabels(labelEdits(pairs)) : undefined,assignee:options.getString('for') ?? undefined,channel:channel.id,recordAfter:interaction.id };
  return board.createTask({ actor, request: interaction.id, create, claim: !!booleanOption(options, 'claim') });
}

async function boardCommand(command: BoardCommand) {
  const { host, interaction, channel, forum } = command;
  if (closing(host)) throw new Error('Diswarm is shutting down');
  const parent = channel.parent ?? await host.client.channels.fetch(forum);
  if (parent?.type !== ChannelType.GuildForum || parent.guildId !== host.config.guildId) throw new Error('Use the configured task forum');
  const sub = interaction.options.getSubcommand();
  if (sub === 'link') return linkTask(command);
  if (sub === 'create') return createTask(command);
  throw new Error('Unknown board action');
}

export async function interactBoard(host: DiscordHost, interaction: ChatInputCommandInteraction | ButtonInteraction | ModalSubmitInteraction): Promise<void> {
  const board = host.board;
  const forum = host.config.boardForumId;
  const channel = threadIn(interaction.channel, forum);
  const deny = async (content: string) => { await interaction.reply({ content, flags: MessageFlags.Ephemeral }); };
  if (!board) return deny('The task board is unavailable on this host.');
  if (!channel || !forum) return deny('Use a post in the configured task forum.');
  if (host.store.byChannel(channel.id)) return deny('This post carries an agent session. Create the task in its own post.');
  const actor = `discord:${interaction.user.id}`;
  if (!interaction.isChatInputCommand()) return boardControl(host, board, interaction, actor);
  await interaction.deferReply();
  try {
    const task = await boardCommand({ host, board, interaction, channel, forum, actor });
    void host.boardInbox?.scan(task).catch(error => console.error('Board history recovery:', error));
    await interaction.editReply('Accepted');
  } catch (error) {
    const response = { content: compactError(error), allowedMentions: { parse: [] } };
    await interaction.editReply(response);
  }
}
