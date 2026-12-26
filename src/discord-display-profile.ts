import { modalText } from './components.js';
import {
  LabelBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputStyle,
  type ModalSubmitInteraction
} from 'discord.js';
import { displayProfile } from './board-display-profile.js';

// Two of Discord's 25 menu options are reserved for the member and a typed profile.
export function postModal(id: string, title: string, names: string[]) {
  const menu = new StringSelectMenuBuilder()
    .setCustomId('as')
    .setRequired(true)
    .addOptions(
      { label: 'My Discord identity', value: 'self', default: true },
      ...names.slice(0, 23).map((name) => ({ label: name, value: 'profile:' + name })),
      { label: 'Custom display name', value: 'custom' }
    );
  const field = (key: string, label: string, max: number, style = TextInputStyle.Short, required = false) =>
    new LabelBuilder().setLabel(label).setTextInputComponent(modalText(key, max, style, required));
  return new ModalBuilder()
    .setCustomId(id)
    .setTitle(title)
    .addLabelComponents(
      field('body', 'Message', 4000, TextInputStyle.Paragraph, true),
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
  if (!names || !input.fields.fields?.has('as')) return undefined;
  const [as] = input.fields.getStringSelectValues('as');
  const name = input.fields.getTextInputValue('name').trim();
    const avatar = input.fields.getTextInputValue('avatar').trim();
  if (as === 'self') {
    if (name || avatar) throw new Error('Choose a display profile to set its name or picture.');
    return undefined;
  }
  const picture = avatar === 'remove' ? null : avatar || undefined;
  if (as === 'custom') return displayProfile(name, picture);
  const saved = names.find(profile => as === 'profile:' + profile);
  if (!saved || name) throw new Error('Choose a listed profile or select Custom display name.');
  return displayProfile(saved, picture);
}
