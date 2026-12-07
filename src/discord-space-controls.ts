import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle
} from 'discord.js';
import { compact } from './render.js';

export type Rows = (ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>)[];
export const button = (label: string, action: string, key: string) =>
  new ButtonBuilder()
    .setLabel(label)
    .setStyle(ButtonStyle.Secondary)
    .setCustomId('dx:space:' + action + ':' + key);
export const row = (...items: ButtonBuilder[]) => new ActionRowBuilder<ButtonBuilder>().addComponents(items);
export const select = (label: string, action: string, key: string, values: string[]) =>
  new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setPlaceholder(label)
      .setCustomId('dx:space:' + action + ':' + key)
      .addOptions(values.map((label, i) => ({ label: compact(label, 100), value: String(i) })))
  );
export const field = (key: string, label: string, max: number, long = false, required = true) =>
  new ActionRowBuilder<TextInputBuilder>().addComponents(
    new TextInputBuilder()
      .setCustomId(key)
      .setLabel(label)
      .setStyle(long ? TextInputStyle.Paragraph : TextInputStyle.Short)
      .setMaxLength(max)
      .setRequired(required)
  );
