import { ActionRowBuilder, type AnyComponentBuilder, type APISelectMenuOption, AttachmentBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder,
  FileUploadBuilder, LabelBuilder, ModalBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
  FileBuilder, MediaGalleryBuilder, MediaGalleryItemBuilder, MessageFlags, TextDisplayBuilder, escapeMarkdown } from 'discord.js';
import { sameNamedFile, type Button, type Delivery, type UploadedFile, type UploadFile } from './types.js';
import { compact } from './render.js';
import { prepareUploads } from './uploads.js';
import type { ArtifactConfig } from './config.js';

export function discordButton(id: string, label: string, style = ButtonStyle.Secondary) {
  return new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
}

export function actionRow<T extends AnyComponentBuilder>(...components: T[]) {
  return new ActionRowBuilder<T>().addComponents(components);
}
export type ControlRows = Array<ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>>;
export const buttonRow = actionRow<ButtonBuilder>;
export function buttonRows(...groups: ButtonBuilder[][]) {
  return groups.filter(group => group.length).map(group => buttonRow(...group));
}

export function pageButtons(page: number, more: boolean, make: (label: string, target: number) => ButtonBuilder, first = 0) {
  const buttons: ButtonBuilder[] = [];
  if (page - 1 >= first) buttons.push(make('Previous', page - 1));
  if (more) buttons.push(make('Next', page + 1));
  return buttons;
}

export function selectRow(id: string, placeholder: string, options: APISelectMenuOption[], max?: number) {
  const menu = new StringSelectMenuBuilder().setCustomId(id).setPlaceholder(placeholder).addOptions(options);
  if (max !== undefined) menu.setMaxValues(max);
  return actionRow(menu);
}

export function indexedSelect(id: string, label: string, choices: readonly string[]) {
  return selectRow(id, label, choices.map((name, index) => ({ label: compact(name, 100), value: String(index) })));
}

export function modalText(id: string, maxLength: number, style = TextInputStyle.Short, required = true) {
  return new TextInputBuilder().setCustomId(id).setMaxLength(maxLength).setStyle(style).setRequired(required);
}

export function textInput(id: string, label: string, maxLength: number, style = TextInputStyle.Short) {
  return modalText(id, maxLength, style).setLabel(label);
}

export function fileField(id: string, label: string, description: string, required: boolean) {
  const upload = new FileUploadBuilder().setCustomId(id).setRequired(required).setMinValues(Number(required)).setMaxValues(1);
  return new LabelBuilder().setLabel(label).setDescription(description).setFileUploadComponent(upload);
}

export function textModal(id: string, title: string, ...fields: TextInputBuilder[]) {
  return new ModalBuilder().setCustomId(id).setTitle(title).addComponents(...fields.map(field => actionRow(field)));
}

export function entryDetail(heading: string, detail: string, kind: 'entry' | 'reply', id: number) {
  const body = escapeMarkdown(detail);
  if (heading.length + body.length > 1950) {
    return { content: `${heading}\nFull ${kind} attached.`, files: [{ name: `${kind}-${id}.txt`, attachment: Buffer.from(detail) }] };
  }
  return { content: detail ? heading + '\n' + body : heading, files: [] };
}

const displayMarks: Record<string, string> = { '<': '‹', '>': '›', '@': '＠' };

export function displayText(text: string, limit: number) {
  const escaped = text.replace(/[\r\n\s]+/g, ' ').replace(/[<>@]/g, ch => displayMarks[ch] ?? ch);
  return compact(escapeMarkdown(escaped), limit);
}

const tones = { neutral: 0x7b8497, info: 0x7289da, success: 0x3ba55d, warning: 0xf0b232, danger: 0xed4245 };
const icons = { neutral: '•', info: '◦', success: '✓', warning: '◼', danger: '✕' };
const styles = { primary: ButtonStyle.Primary, secondary: ButtonStyle.Secondary, success: ButtonStyle.Success, danger: ButtonStyle.Danger };
const heading = (value: string, limit: number) => compact(escapeMarkdown(value.replace(/[\r\n]+/g, ' ')), limit);

type Card = NonNullable<Delivery['card']>;
type Tone = NonNullable<Card['tone']>;
type Prepared = ReturnType<typeof prepareUploads>;

export function renderedFooter(footer:string,tone:Tone='info') {
  return `-# ${icons[tone]} ${heading(footer,180)}`;
}

function compactLine({ delivery, files }: Prepared, meta: Card | undefined): meta is Card {
  if (!meta?.compact || meta.footer || files.length || delivery.artifactNotes.length) return false;
  return !delivery.buttons?.length && delivery.content.length < 500;
}

function cardHeader(meta: Card | undefined, title: string) {
  if (meta?.hideHeader) return '';
  return `**${title}**${meta?.subtitle ? ` · ${heading(meta.subtitle, 220)}` : ''}`;
}

function addAttachments(container: ContainerBuilder, files: UploadFile[]) {
  const media = files.filter(f => f.kind === 'image' || f.kind === 'video');
  if (media.length) {container.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(media.map(f =>
    new MediaGalleryItemBuilder().setURL(`attachment://${f.name}`).setDescription(f.name))));}
  for (const file of files.filter(f => f.kind === 'file')) container.addFileComponents(new FileBuilder().setURL(`attachment://${file.name}`));
}

function addFooter({ container, notes, text, footer, tone }: {
  container: ContainerBuilder; notes: string[]; text: string; footer: string | undefined; tone: Tone;
}) {
  const budget = Math.min(700, 3900 - text.length - (footer?.length ?? 0));
  if (notes.length && budget > 30) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(compact(notes.map(note => escapeMarkdown(note)).join('\n'), budget)));
  }
  if (footer) container.addTextDisplayComponents(new TextDisplayBuilder().setContent(renderedFooter(footer, tone)));
}

function buttonStyle(button: Button) {
  return styles[button.style ?? (button.danger ? 'danger' : 'primary')];
}

function cardContainer({ delivery, files }: Prepared, title: string, tone: Tone) {
  const meta = delivery.card;
  // Keep the body compact; a separate subtext footer stays outside code blocks
  // and gives replies a small attribution line without a heading or divider.
  const text = [cardHeader(meta, title), delivery.content].filter(Boolean).join('\n');
  const container = new ContainerBuilder().setAccentColor(tones[tone])
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(text || 'Diswarm'));
  addAttachments(container, files);
  addFooter({ container, notes: delivery.artifactNotes, text, footer: meta?.footer, tone });
  const buttons = delivery.buttons ?? [];
  if (buttons.length) {container.addActionRowComponents(actionRow(...buttons.map(button =>
    discordButton(button.id, button.label, buttonStyle(button)))));}
  return container;
}

/** Serialize both new cards and persisted legacy deliveries using Components V2. */
export function prepareDiscordPayload(source: Delivery, artifacts: UploadFile[] = [], retained: UploadedFile[] = [], limits?: ArtifactConfig) {
  const prepared = prepareUploads(source, artifacts, limits);
  const { delivery, files } = prepared;
  const meta = delivery.card;
  const tone = meta?.tone ?? 'info';
  const title = heading(meta?.title ?? 'Diswarm', 180);
  const components: Array<ContainerBuilder | TextDisplayBuilder> = compactLine(prepared, meta)
    ? [new TextDisplayBuilder().setContent(`-# ${icons[tone]} ${delivery.content}${meta.hideHeader ? '' : ` · ${title}`}`)]
    : [cardContainer(prepared, title, tone)];
  return { source, files, approvalReview: delivery.approvalReview,
    retained: retained.filter(r => files.some(f => sameNamedFile(f, r))), payload: {
    flags: MessageFlags.IsComponentsV2 as const,
    components,
    files: files.filter(file => !retained.some(r => sameNamedFile(r, file)))
      .map(file => new AttachmentBuilder(file.data, { name: file.name })),
    allowedMentions: { parse: [] as const, repliedUser: false },
  } };
}

export function discordPayload(delivery: Delivery, artifacts: UploadFile[] = [], retained: UploadedFile[] = [], limits?: ArtifactConfig) {
  return prepareDiscordPayload(delivery, artifacts, retained, limits).payload;
}

/** V2 is irreversible per message; clear legacy text/embeds when converting an edit. */
export function asDiscordEdit(prepared: ReturnType<typeof prepareDiscordPayload>) {
  return { ...prepared.payload, content: null, embeds: [],
    attachments: prepared.retained.map(r => ({ id: r.id, filename: r.name })) };
}

export function discordEditPayload(delivery: Delivery, artifacts: UploadFile[] = [], retained: UploadedFile[] = [], limits?: ArtifactConfig) {
  return asDiscordEdit(prepareDiscordPayload(delivery, artifacts, retained, limits));
}
