import { basename } from 'node:path';
import { MessageFlags, TextInputStyle, type ButtonInteraction, type ChatInputCommandInteraction, type ModalSubmitInteraction,
  type StringSelectMenuInteraction } from 'discord.js';
import { card, compact, compactError, inline } from './render.js';
import { approvalMenu } from './approvals.js';
import { chooseAnswers, replyToCodex } from './discord-questions.js';
import { textModal, textInput, discordPayload, discordEditPayload } from './components.js';
import { storedApproval, type Delivery } from './types.js';
import type { Bridge } from './bridge.js';
import { activeBridge, connectedBridge, type DiscordHost } from './discord-adapter-host.js';
import { hasSelectMenu } from './discord-adapter-guards.js';
import { interactTurnControl, type SessionPanels } from './discord-adapter-session-controls.js';

export type Control = ChatInputCommandInteraction | ButtonInteraction | ModalSubmitInteraction | StringSelectMenuInteraction;
export type Route = { slash: boolean; sub?: string | null; component: string };
type Command = { host: DiscordHost; interaction: Control; route: Route; channelId: string; panels: SessionPanels };
type Step = (command: Command) => Promise<boolean>;
type SlashResult = { result: string; delivery?: Delivery };

const formInput = (i: Control): i is ButtonInteraction | ModalSubmitInteraction => i.isButton() || i.isModalSubmit();

const cancelContinuation: Step = async ({ host, interaction, channelId }) => {
  if (!interaction.isButton() || !interaction.customId.startsWith('dx:cancel-continue:')) return false;
  const token = interaction.customId.slice('dx:cancel-continue:'.length);
  await interaction.deferUpdate();
  const bridge = connectedBridge(host);
  await bridge.serial(async () => bridge.cancelContinuation(channelId, interaction.user.id, token));
  void bridge.flush();
  return true;
};

const modelControl: Step = async ({ interaction, route, panels }) => {
  if (route.sub !== 'model' && route.component !== 'dx:model') return false;
  await panels.model(interaction);
  return true;
};

const goalControl: Step = async ({ interaction, route, panels }) => {
  if (route.sub !== 'goal' && route.component !== 'dx:goal') return false;
  await panels.goal(interaction);
  return true;
};

const chatAnswer: Step = async ({ host, interaction, route }) => {
  if (route.component !== 'dx:chat-answer' || !formInput(interaction)) return false;
  await replyToCodex(activeBridge(host), interaction);
  return true;
};

const selectMenu: Step = async ({ interaction }) => hasSelectMenu(interaction) && interaction.isStringSelectMenu();

const approverOnly: Step = async ({ host, interaction, route }) => {
  if (route.slash || host.config.approverUserIds.includes(interaction.user.id)) return false;
  await interaction.reply({ content: 'You are not configured as an approver', flags: MessageFlags.Ephemeral });
  return true;
};

const chooseAnswer: Step = async ({ host, interaction, route }) => {
  if (route.component !== 'dx:choose' || !formInput(interaction)) return false;
  await chooseAnswers(activeBridge(host), interaction);
  return true;
};

const answerForm: Step = async ({ host, interaction, channelId }) => {
  if (!interaction.isButton() || !interaction.customId.endsWith(':answer')) return false;
  const token = interaction.customId.split(':')[1] ?? '';
  const approval = connectedBridge(host).reviewApproval(token, channelId, interaction.user.id);
  const p = storedApproval(approval);
  if (approval.reviewDelivery !== 'ready' || !approvalMenu(p).card.some(choice => choice.action === 'answer')) throw new Error('The full input request has not been delivered here. Its prompt card explains the delivery status.');
  const fields = (p.params.questions ?? []).map((q, index) =>
    textInput(String(index), compact(q.header || q.question, 45), 4000, TextInputStyle.Paragraph)
      .setPlaceholder(compact((q.multiSelect ? 'One or more, comma-separated: ' : '') + (q.options?.map(o => o.label).join(' / ') || q.question), 100)));
  await interaction.showModal(textModal(`dx:${token}:answer`, 'Answer the agent', ...fields));
  return true;
};

async function sessionList(host: DiscordHost, bridge: Bridge, actor: string) {
  const sessions = await bridge.availableSessions(actor);
  const entries = sessions.map(t => {
    const binding = host.store.binding(t.id);
    const name = t.agentNickname || t.name || basename(t.cwd) || 'Session';
    return `${inline(name)} · ${t.status.type} · ${inline(t.id)}${binding ? ` · <#${binding.channelId}>` : ''}`;
  });
  return card(entries.join('\n') || 'No eligible sessions are loaded.', { title: 'Agent sessions' }, 'sessions.txt');
}

async function sessionsCommand(host: DiscordHost, bridge: Bridge, interaction: ChatInputCommandInteraction): Promise<SlashResult> {
  const id = interaction.options.getString('link')?.trim();
  if (!id) return { result: 'Done', delivery: await bridge.serial(() => sessionList(host, bridge, interaction.user.id)) };
  const binding = await bridge.serial(() => bridge.linkSession(id, interaction.user.id));
  return { result: `Connected to <#${binding.channelId}>` };
}

function status(host: DiscordHost, bridge: Bridge, { channelId, actor }: { channelId: string; actor: string }): SlashResult {
  const providers = bridge.runtimes.status(actor);
  const binding = host.store.byChannel(channelId);
  if (binding && bridge.runtimes.canUse(binding, actor)) providers.push(bridge.runtimes.controls(binding, actor));
  const accessible = host.store.bindings().filter(b => bridge.runtimes.canUse(b, actor));
  const pending = host.store.pendingApprovals().filter(a => {
    const b = host.store.binding(a.threadId);
    return b && bridge.approvalActive(b, a, actor);
  });
  return { result: [...providers, `Linked agents you can use: ${accessible.length}`, `Prompts you can review: ${pending.length}`,
    `Blocked deliveries: ${host.store.blockedDeliveries().length}`].join('\n') };
}

async function slashCommand(host: DiscordHost, interaction: ChatInputCommandInteraction, { route, channelId }: Pick<Command, 'route' | 'channelId'>): Promise<SlashResult> {
  const bridge = activeBridge(host);
  const actor = interaction.user.id;
  // This read can wait on the account service without delaying approvals or turns.
  if (route.sub === 'usage') return { result: 'Done', delivery: await bridge.usage(channelId, actor) };
  if (route.sub === 'mode') {
    const mode = interaction.options.getString('mode') ?? undefined;
    const result = await bridge.serial(() => bridge.permissionMode(channelId, actor, mode));
    const delivery = card(result, { title: 'Approval settings', tone: 'info' }, 'approval-settings.txt');
    delivery.preserveReferences = true;
    return { result, delivery };
  }
  if (route.sub === 'sessions') return sessionsCommand(host, bridge, interaction);
  if (route.sub === 'status') return status(host, bridge, { channelId, actor });
  throw new Error('This command is no longer available. Open /diswarm to see the current commands.');
}

async function decide(host: DiscordHost, interaction: Exclude<Control, ChatInputCommandInteraction>, channelId: string) {
  const bridge = activeBridge(host);
  const [, token = '', action = ''] = interaction.customId.split(':');
  let answers: Record<string, string> | undefined;
  if (interaction.isModalSubmit()) {
    const approval = host.store.approval(token);
    if (!approval) throw new Error('Unknown prompt');
    const packet = storedApproval(approval);
    answers = Object.fromEntries((packet.params.questions ?? []).map((q, i) => [q.id, interaction.fields.getTextInputValue(String(i))]));
  }
  await bridge.serial(() => bridge.decide({ token, action, channelId, userId: interaction.user.id, answers, interactionId: interaction.id }));
  void bridge.flush();
}

const steps: Step[] = [cancelContinuation, modelControl, goalControl, chatAnswer, selectMenu, approverOnly, chooseAnswer, answerForm];

async function runCommand(command: Command) {
  for (const step of steps) if (await step(command)) return;
  const { host, interaction } = command;
  if (!interaction.isChatInputCommand()) {
    await interaction.deferUpdate();
    await decide(host, interaction, command.channelId);
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const { result, delivery } = await slashCommand(host, interaction, command);
  await interaction.editReply(discordEditPayload(delivery ?? card(result, { title: 'Diswarm', tone: 'info' }), [], [], host.config.artifacts));
}

async function commandFailed(interaction: Control, route: Route, error: unknown) {
  const content = compactError(error);
  const failure = card(content, { title: 'Unable to complete that action', tone: 'warning' });
  if (!interaction.isChatInputCommand()) {
    const shared = ['dx:goal', 'dx:model', 'dx:cancel-continue'].includes(route.component) &&
      interaction.message?.flags.has(MessageFlags.Ephemeral) === false;
    const payload = { ...discordPayload(failure), flags: shared
      ? MessageFlags.IsComponentsV2 : MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral };
    if (interaction.deferred || interaction.replied) await interaction.followUp(payload);
    else await interaction.reply(payload);
  } else if (interaction.deferred || interaction.replied) await interaction.editReply(discordEditPayload(failure));
  else await interaction.reply({ content, flags: MessageFlags.Ephemeral });
}

/** Session commands and approval controls, in the configured channel or a linked thread. */
export async function sessionCommand(host: DiscordHost, interaction: Control, { route, panels }: { route: Route; panels: SessionPanels }) {
  const channelId = interaction.channelId;
  if (!channelId || (channelId !== host.config.channelId && !host.store.byChannel(channelId))) {
    await interaction.reply({ content: 'Use the configured Diswarm channel or a linked thread.', flags: MessageFlags.Ephemeral }); return;
  }
  if (interaction.isChatInputCommand() && (route.sub === 'steer' || route.sub === 'stop')) {
    await interactTurnControl(host, interaction, route.sub);
    return;
  }
  try { await runCommand({ host, interaction, route, channelId, panels }); }
  catch (error) { await commandFailed(interaction, route, error); }
}
