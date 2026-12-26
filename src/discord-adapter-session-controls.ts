import { MessageFlags, TextInputStyle, type ButtonInteraction, type ChatInputCommandInteraction, type InteractionCallbackResponse,
  type ModalSubmitInteraction } from 'discord.js';
import { deferPanel, formPanel, menuPanel, type PanelInput } from './discord-board-interaction.js';
import { card, compactError } from './render.js';
import { textModal, textInput, discordPayload, discordEditPayload } from './components.js';
import { goalCard, parseGoalControl, type GoalAction } from './goals.js';
import { modelPickerPayload, parseModelControl } from './models.js';
import type { SteerStatus } from './store.js';
import type { Delivery } from './types.js';
import type { Bridge } from './bridge.js';
import { activeBridge, connectedBridge, type DiscordHost } from './discord-adapter-host.js';
import { hasSelectMenu } from './discord-adapter-guards.js';
import { turnControlCard } from './discord-adapter-messages.js';

export type SessionPanels = { model: (input: PanelInput) => Promise<void> | undefined; goal: (input: PanelInput) => Promise<void> | undefined };
type TurnAction = 'steer' | 'stop';

/** The current value. A shutdown can begin while a control waits on Discord. */
const closing = (host: DiscordHost) => host.closed;

type Deferred = InteractionCallbackResponse;

async function requestControl(host: DiscordHost, interaction: ChatInputCommandInteraction, { action, channelId, deferred }: { action: TurnAction; channelId: string; deferred: Deferred }) {
  const responseId = action === 'steer' ? deferred.interaction.responseMessageId ?? (await interaction.fetchReply()).id : undefined;
  if (closing(host)) throw new Error('Diswarm is shutting down. Try again after it reconnects.');
  const bridge = connectedBridge(host);
  const result = await bridge.serial(() => bridge.control({ channelId, action, text: interaction.options.getString('message') ?? undefined,
    userId: interaction.user.id, name: interaction.user.username, interactionId: interaction.id, responseId }));
  return { responseId, result };
}

async function showControlResult(host: DiscordHost, interaction: ChatInputCommandInteraction, { responseId, result }: { responseId?: string; result: SteerStatus }) {
  let status = result;
  if (responseId && status === 'Unconfirmed' && !closing(host)) status = host.store.steerStatus(interaction.id) ?? status;
  const edit = interaction.editReply(discordEditPayload(turnControlCard(status, status === 'Accepted' ? 'success' : 'warning')));
  if (!responseId) {
    await edit;
    return;
  }
  if (status === 'Unconfirmed') {
    host.unconfirmedSteerEdits.set(responseId, edit);
    try { await edit; } finally { host.unconfirmedSteerEdits.delete(responseId); }
    return;
  }
  await edit;
  if (!closing(host)) host.store.steerReplyDelivered(interaction.id, responseId);
}

export async function interactTurnControl(host: DiscordHost, interaction: ChatInputCommandInteraction, action: TurnAction): Promise<void> {
  const bridge = connectedBridge(host);
  const binding = host.store.byChannel(interaction.channelId);
  if (!binding || !bridge.eligible(binding)) {
    await interaction.reply(discordPayload(turnControlCard('Use this command in an eligible linked thread.', 'warning')));
    return;
  }
  const deferred = await interaction.deferReply({ withResponse: true });
  let sent: { responseId?: string; result: SteerStatus };
  try {
    sent = await requestControl(host, interaction, { action, channelId: binding.channelId, deferred });
  } catch (error) {
    await interaction.editReply(discordEditPayload(turnControlCard(compactError(error), 'warning')));
    return;
  }
  await showControlResult(host, interaction, sent);
}

function modelPanel(host: DiscordHost) {
  return menuPanel(async interaction => {
    const channel = interaction.channelId; const actor = interaction.user.id;
    const control = interaction.isChatInputCommand() ? undefined : parseModelControl(interaction.customId);
    const selection = hasSelectMenu(interaction) && interaction.isStringSelectMenu() ? interaction.values : undefined;
    if (control && !!selection !== ['model', 'effort'].includes(control.action)) throw new Error('Unknown model control. Run `/diswarm model` again.');
    await deferPanel(interaction);
    const bridge = activeBridge(host);
    const picker = control ? await bridge.modelAction(channel, actor, control, selection?.[0])
      : await bridge.modelPicker(channel, actor);
    await interaction.editReply(modelPickerPayload(picker));
  });
}

type GoalInteraction = ButtonInteraction | ModalSubmitInteraction;
type GoalControl = { host: DiscordHost; bridge: Bridge; channelId: string; reply: (delivery: Delivery) => Promise<string> };

/** Discord accepts a modal only as the initial response. Cached validation is fast; submission checks the current daemon state again before any mutation. */
async function showGoalForm({ bridge, channelId }: GoalControl, interaction: ButtonInteraction, control: ReturnType<typeof parseGoalControl>) {
  const { threadId, version, action } = control;
  if (action !== 'create' && action !== 'budget') return;
  const state = bridge.goalForm({ channelId, userId: interaction.user.id, threadId, version, action });
  const budget = textInput('budget', 'Total token budget (optional)', 16, TextInputStyle.Short).setRequired(false)
    .setPlaceholder('Blank removes the explicit budget; host limits still apply');
  if (action === 'budget' && state.goal?.tokenBudget != null) budget.setValue(String(state.goal.tokenBudget));
  await interaction.showModal(action === 'budget' ? textModal(interaction.customId, 'Edit goal budget', budget)
    : textModal(interaction.customId, 'Create session goal', textInput('objective', 'Objective (starts work immediately)', 4000, TextInputStyle.Paragraph), budget));
}

function goalInput(interaction: GoalInteraction, action: GoalAction) {
  const input: { objective?: string; budget?: string } = {};
  if (!interaction.isModalSubmit()) return input;
  if (action !== 'create' && action !== 'budget') throw new Error('Unknown goal form');
  input.budget = interaction.fields.getTextInputValue('budget');
  if (action === 'create') input.objective = interaction.fields.getTextInputValue('objective');
  return input;
}

async function refreshPrivateGoal({ host, channelId, reply }: GoalControl, interaction: GoalInteraction, action: GoalAction) {
  if (action !== 'refresh') {
    await interaction.deleteReply();
    return;
  }
  const binding = host.store.byChannel(channelId);
  const state = binding && host.store.goalCard(binding.threadId);
  if (!binding || !state) throw new Error('This session goal is no longer available. Run `/diswarm goal` again.');
  await reply(goalCard(binding, state));
}

/** A goal created from a private or finished card gets its own new reply; other controls update their card. */
async function acknowledgeGoal(host: DiscordHost, interaction: GoalInteraction, { action, threadId, privateSource }: { action: GoalAction; threadId: string; privateSource?: boolean }) {
  const newGoalReply = interaction.isModalSubmit() && action === 'create'
    && (privateSource || host.store.goalCard(threadId)?.goal?.status === 'complete');
  if (newGoalReply) await interaction.deferReply();
  else await interaction.deferUpdate();
  return newGoalReply;
}

async function goalControl(goal: GoalControl, interaction: GoalInteraction) {
  const { host, bridge, channelId, reply } = goal;
  const control = parseGoalControl(interaction.customId);
  const { threadId, version, action } = control;
  if (interaction.isButton() && (action === 'create' || action === 'budget')) return showGoalForm(goal, interaction, control);
  const privateSource = interaction.message?.flags.has(MessageFlags.Ephemeral);
  const newGoalReply = await acknowledgeGoal(host, interaction, { action, threadId, privateSource });
  try {
    await activeBridge(host).serial(async () => {
      const input = goalInput(interaction, action);
      await bridge.goalAction({ channelId, userId: interaction.user.id, threadId, version, action, input: { ...input, interactionId: interaction.id }, reply: newGoalReply ? { id: interaction.id, edit: reply } : undefined });
    });
  } catch (error) {
    if (!newGoalReply) throw error;
    await reply(card(compactError(error), { title: 'Session goal', tone: 'warning' }));
    return undefined;
  }
  await bridge.flush();
  if (privateSource && !newGoalReply) await refreshPrivateGoal(goal, interaction, action);
  return undefined;
}

function goalPanel(host: DiscordHost) {
  return formPanel(async interaction => {
    const bridge = connectedBridge(host);
    const channelId = interaction.channelId;
    if (!channelId) throw new Error('Use the configured Diswarm channel or a linked thread.');
    const reply = async (delivery: Delivery) =>
      (await interaction.editReply(discordEditPayload(delivery, [], [], host.config.artifacts))).id;
    if (!interaction.isChatInputCommand()) {
      await goalControl({ host, bridge, channelId, reply }, interaction);
      return;
    }
    await interaction.deferReply();
    await activeBridge(host).serial(() => bridge.showGoal(channelId, interaction.user.id, { id: interaction.id, edit: reply }));
    await bridge.flush();
  });
}

export function sessionPanels(host: DiscordHost): SessionPanels {
  return { model: modelPanel(host), goal: goalPanel(host) };
}
