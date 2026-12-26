import { modalText } from './components.js';
import {
  LabelBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputStyle,
  type ModalSubmitInteraction
} from 'discord.js';
import { displayProfile } from './board-display-profile.js';

const field = (key: string, label: string, { max, style = TextInputStyle.Short, required = false }: { max: number; style?: TextInputStyle; required?: boolean }) =>
  new LabelBuilder().setLabel(label).setTextInputComponent(modalText(key, max, style, required));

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
  return new ModalBuilder()
    .setCustomId(id)
    .setTitle(title)
    .addLabelComponents(
      field('body', 'Message', { max: 4000, style: TextInputStyle.Paragraph, required: true }),
      new LabelBuilder()
        .setLabel('Post as')
        .setDescription('A display profile appears alongside your Discord identity.')
        .setStringSelectMenuComponent(menu),
      field('name', 'Custom display name', { max: 32 }),
      field('avatar', 'Profile picture URL', { max: 2048 }).setDescription(
        'Optional HTTPS image. Leave blank to reuse the picture or enter remove to clear it.'
      )
    );
}

// Forms opened before this version have just the message field, and replayed submissions can omit the field map.
function hasProfileField(fields: { fields?: { has: (key: string) => boolean } }) {
  return Boolean(fields.fields?.has('as'));
}

function chosenProfile(as: string | undefined, names: string[], { name, picture }: { name: string; picture: string | null | undefined }) {
  if (as === 'custom') return displayProfile(name, picture);
  const saved = names.find(profile => as === 'profile:' + profile);
  if (!saved || name) throw new Error('Choose a listed profile or select Custom display name.');
  return displayProfile(saved, picture);
}

export function submittedProfile(input: ModalSubmitInteraction, names?: string[]) {
  if (!names || !hasProfileField(input.fields)) return undefined;
  const [as] = input.fields.getStringSelectValues('as');
  const name = input.fields.getTextInputValue('name').trim();
  const avatar = input.fields.getTextInputValue('avatar').trim();
  if (as === 'self') {
    if (name || avatar) throw new Error('Choose a display profile to set its name or picture.');
    return undefined;
  }
  return chosenProfile(as, names, { name, picture: avatar === 'remove' ? null : avatar || undefined });
}
