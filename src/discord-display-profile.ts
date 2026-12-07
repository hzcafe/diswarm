import {
  LabelBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ModalSubmitInteraction
} from 'discord.js';
import { displayProfile } from './board-display-profile.js';

// Two of Discord's 25 menu options are reserved for the member and a typed profile.
export function postModal(action: string, token: string, names: string[]) {
  const menu = new StringSelectMenuBuilder()
    .setCustomId('as')
    .setRequired(true)
    .addOptions(
      { label: 'My Discord identity', value: 'self', default: true },
      ...names.slice(0, 23).map((name) => ({ label: name, value: 'profile:' + name })),
      { label: 'Custom display name', value: 'custom' }
    );
  const field = (id: string, label: string, max: number, required = false) =>
    new LabelBuilder().setLabel(label).setTextInputComponent(
      new TextInputBuilder()
        .setCustomId(id)
        .setStyle(id === 'body' ? TextInputStyle.Paragraph : TextInputStyle.Short)
        .setRequired(required)
        .setMaxLength(max)
    );
  return new ModalBuilder()
    .setCustomId('dx:space:submit-' + action + ':' + token)
    .setTitle(action === 'write-reply' ? 'Reply to this Board message' : action === 'write-recipient' ? 'Write to selected recipient' : 'Post to this Board channel')
    .addLabelComponents(
      field('body', 'Message', 4000, true),
      new LabelBuilder()
        .setLabel('Post as')
        .setDescription('A display profile appears alongside your Discord identity.')
        .setStringSelectMenuComponent(menu),
      field('name', 'Custom display name', 32),
      field('avatar', 'Profile picture URL', 2048).setDescription(
        'Optional HTTPS image. Leave blank to reuse the picture or enter remove to clear it.'
      )
    );
}

export function submittedProfile(input: ModalSubmitInteraction, names?: string[]) {
  // Forms opened before this version have just the message field.
  if (!names || !input.fields.fields?.has('as')) return;
  const [as] = input.fields.getStringSelectValues('as');
  const name = input.fields.getTextInputValue('name').trim(),
    avatar = input.fields.getTextInputValue('avatar').trim();
  if (as === 'self' && !name && !avatar) return;
  if (as === 'self') throw Error('Choose a display profile to set its name or picture.');
  const saved = as?.startsWith('profile:') ? as.slice(8) : undefined;
  if (as !== 'custom' && (!saved || !names.includes(saved) || name))
    throw Error('Choose a listed profile or select Custom display name.');
  return displayProfile(as === 'custom' ? name : saved!, avatar === 'remove' ? null : avatar || undefined);
}
