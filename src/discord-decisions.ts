import { deferPanel, type PanelInput } from './discord-board-interaction.js';
import { textModal, textInput } from './components.js';
import { MessageFlags, TextInputStyle, type ButtonInteraction, type Embed, type StringSelectMenuInteraction } from 'discord.js';
import type { BoardDecisions } from './board-decisions.js';
import { compact } from './render.js';
import { inboxResponse } from './discord-decisions-inbox.js';

export { discordDecisionAccess, discordThreadAccess } from './discord-thread-access.js';
export { decisionCommands } from './discord-commands.js';

const answerLetters = new Map(Array.from('abcdefghijklmnopqrst', (letter, index) => [String(index), letter]));
type AnswerControl = ButtonInteraction | StringSelectMenuInteraction;

function answerControl(interaction: PanelInput, action: string | undefined): AnswerControl | undefined {
  if (interaction.isStringSelectMenu()) return action === 'choose' || action === 'chooseChat' ? interaction : undefined;
  return interaction.isButton() && (action === 'write' || action === 'writeChat') ? interaction : undefined;
}

// Interactions built outside a gateway message arrive without the message or its embeds.
function unsentNote(message: { embeds?: readonly Embed[] } | undefined) {
  return message?.embeds?.find(embed => embed.title === 'Unsent note')?.description;
}

async function showAnswerModal(interaction: AnswerControl, prefix: string, [action, param, ver]: string[]) {
  const choices = interaction.isStringSelectMenu() ? interaction.values.map(v => answerLetters.get(v)) : [];
  if (choices.includes(undefined) || new Set(choices).size !== choices.length) {
    await interaction.reply({ content: 'Select distinct choices from this question.', flags: MessageFlags.Ephemeral }); return;
  }
  const choice = choices.join('') || '-';
  const field = textInput('note', choices.length ? 'Optional note with your selection' : 'Your answer',
    1200, TextInputStyle.Paragraph).setRequired(!choices.length);
  const note = unsentNote(interaction.message);
  if (note) field.setValue(note);
  await interaction.showModal(textModal(
    prefix + ['ans', Number(param).toString(36), Number(ver).toString(36), choice].join(':'),
    action?.endsWith('Chat') ? 'Send answer to private agent chat' : 'Send answer to task post',
    field
  ));
}

export async function interactDecisions(interaction: PanelInput, decisions: BoardDecisions | undefined, forum?: string) {
  const owner = interaction.user.id;
  const prefix = 'dx:inbox:' + forum + ':' + owner + ':';
  if (!forum || !decisions || (!interaction.isChatInputCommand() && !interaction.customId.startsWith(prefix))) {
    await interaction.reply({ content: 'This Inbox control is unavailable.', flags: MessageFlags.Ephemeral }); return;
  }
  const args = interaction.isChatInputCommand() ? [interaction.options.getSubcommand()] : interaction.customId.slice(prefix.length).split(':');
  const [action, param, ver, selected, cursor] = args;
  const control = answerControl(interaction, action);
  if (control) { await showAnswerModal(control, prefix, args); return; }
  await deferPanel(interaction);
  try {
    const response = await inboxResponse({ interaction, decisions, prefix, args: { action, param, ver, selected, cursor } });
    await interaction.editReply({ embeds: [], ...response, allowedMentions: { parse: [] } });
  } catch (error) {
    await interaction.editReply({ content: compact(error instanceof Error ? error.message : 'Inbox unavailable.'), embeds: [], components: [], allowedMentions: { parse: [] } });
  }
}
