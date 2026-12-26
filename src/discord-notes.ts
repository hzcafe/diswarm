import { threadIn, type PanelInput } from './discord-board-interaction.js';
import { fileField, modalText, selectRow, discordButton, actionRow as row } from './components.js';
import {
  ButtonBuilder,
  ButtonStyle,
  LabelBuilder,
  ModalBuilder,
  TextInputStyle,
  MessageFlags,
  type ButtonInteraction,
  type ModalSubmitInteraction
} from 'discord.js';
import { decodeNote, maxNoteBytes, NotesConflict } from './board-notes.js';
import type { BoardService } from './board-service.js';
import { downloadBoardAttachment } from './inbound-media.js';
import { compact } from './render.js';

type Notes = NonNullable<BoardService['notes']>;
type Note = Awaited<ReturnType<Notes['read']>>;
interface Draft { draft?: string | undefined; current?: ButtonBuilder | undefined }
interface NotesPanel {
  input: PanelInput; board: BoardService; notes: Notes; access: ReturnType<Notes['member']>;
  member: string; channel: string; action: string; position: string | undefined; version: number | undefined; state: Draft;
}

const id = ({ access }: NotesPanel, name: string, arg = '') => ['dx', 'notes', name, access.boundary, arg].join(':');
const button = (panel: NotesPanel, name: string, label: string, { arg = '', primary = false }: { arg?: string; primary?: boolean } = {}) =>
  discordButton(id(panel, name, arg), label, primary ? ButtonStyle.Primary : ButtonStyle.Secondary);

function requestedVersion(input: PanelInput, action: string, position: string | undefined) {
  if (input.isChatInputCommand()) return input.options.getInteger('version') ?? undefined;
  if (input.isStringSelectMenu()) return Number(input.values[0]);
  return position && action !== 'history' ? Number(position) : undefined;
}

function notesPanel(input: PanelInput, board: BoardService | undefined, forum: string | undefined, state: Draft): NotesPanel {
  const thread = threadIn(input.channel, forum);
  if (!board?.notes || !thread)
    {throw new Error('Open an adopted task post with notes enabled.');}
  const member = input.user.id;
  const channel = thread.id;
  const [, , action = 'read', boundary, position] = input.isChatInputCommand() ? [] : input.customId.split(':');
  const { notes } = board;
  const access = notes.member(member, channel, boundary);
  return { input, board, notes, access, member, channel, action, position, version: requestedVersion(input, action, position), state };
}

async function editorModal(panel: NotesPanel, input: ButtonInteraction) {
  const { access, notes, action, position, version } = panel;
  await access.check(true);
  const modal = new ModalBuilder()
    .setCustomId(id(panel, action === 'edit' ? 'save' : 'replace', position))
    .setTitle('Edit task notes · v' + version);
  if (action === 'edit') {
    const note = await notes.read(access, version);
    if (note.body.length > 4000)
      {throw new Error('Use Upload Markdown to replace a document over 4,000 characters.');}
    const text = modalText('body', 4000, TextInputStyle.Paragraph, false);
    if (note.body) text.setValue(note.body);
    modal.addLabelComponents(new LabelBuilder().setLabel('Shared Markdown').setTextInputComponent(text));
  } else {
    modal.addLabelComponents(fileField('file', 'Complete Markdown document', 'UTF-8, up to 200,000 bytes', true));
  }
  await input.showModal(modal);
}

async function submittedDraft({ action, access }: NotesPanel, input: ModalSubmitInteraction) {
  if (action === 'save') return input.fields.getTextInputValue('body');
  await access.check(true);
  const file = input.fields.getUploadedFiles('file', true).first();
  if (!file) throw new Error('Select one Markdown file.');
  return decodeNote(await downloadBoardAttachment(file, maxNoteBytes));
}

async function saveNotes(panel: NotesPanel, input: ModalSubmitInteraction) {
  const { state, notes, access, version } = panel;
  state.draft = await submittedDraft(panel, input);
  state.current = button(panel, 'read', 'Open current notes');
  if (version === undefined) throw new Error('Open the task notes again.');
  const saved = await notes.save(access, input.id, version, state.draft);
  await input.editReply({
    content: 'Task notes saved · v' + saved.version,
    allowedMentions: { parse: [] },
    components: [row(button(panel, 'read', 'Open notes'))]
  });
}

async function history(panel: NotesPanel) {
  const { board, member, channel, position, access, notes, input } = panel;
  const token = position && board.browser.load(member, channel, position);
  if (token && (token.kind !== 'noteHistory' || token.boundary !== access.boundary))
    {throw new Error('Open the note history again.');}
  const page = await notes.history(access, token ? token.before : undefined);
  const actions = [button(panel, 'read', 'Current notes')];
  if (page.older)
    {actions.push(
      button(panel, 'history', 'Older versions', { arg: board.browser.noteHistory(member, channel, access.boundary, page.older) })
    );}
  const options = page.versions.map(saved => ({
    label: 'Version ' + saved.version,
    description: compact(saved.author + ' · ' + saved.bytes + ' bytes', 100),
    value: String(saved.version)
  }));
  await input.editReply({
    content: page.versions.length ? '**Note history**' : 'No saved versions yet.',
    allowedMentions: { parse: [] },
    attachments: [],
    components: [
      ...(options.length ? [selectRow(id(panel, 'read'), 'Read a version', options)] : []),
      row(...actions)
    ]
  });
}

async function download({ input }: NotesPanel, note: Note) {
  const v = String(note.version);
  await input.editReply({
    content: 'Task notes · v' + v + (note.bytes ? '' : ' · Empty document'),
    files: note.bytes ? [{ attachment: Buffer.from(note.body), name: 'notes-v' + v + '.md' }] : [],
    allowedMentions: { parse: [] }
  });
}

function noteControls(panel: NotesPanel, note: Note) {
  const v = String(note.version);
  const controls = [button(panel, 'history', 'History')];
  if (note.bytes) controls.push(button(panel, 'download', 'Download', { arg: v }));
  if (panel.version !== undefined) controls.push(button(panel, 'read', 'Current notes'));
  else {
    if (note.body.length <= 4000) controls.push(button(panel, 'edit', 'Edit', { arg: v, primary: true }));
    controls.push(button(panel, 'upload', 'Upload Markdown', { arg: v }));
  }
  return controls;
}

async function showNote(panel: NotesPanel) {
  const { action, notes, access, version, input } = panel;
  if (action !== 'read' && action !== 'download') throw new Error('Open the task notes again.');
  const note = await notes.read(access, version);
  if (action === 'download') { await download(panel, note); return; }
  const preview = note.body ? '\n\n' + compact(note.body, 1200) : '';
  await input.editReply({
    content: '**Task notes** · v' + note.version + (note.author ? ' · ' + note.author : ' · Empty') + preview,
    allowedMentions: { parse: [] },
    attachments: [],
    components: [row(...noteControls(panel, note))],
    flags: MessageFlags.SuppressEmbeds
  });
}

async function defer(input: PanelInput, action: string) {
  if ((input.isButton() && action !== 'download') || input.isStringSelectMenu()) await input.deferUpdate();
  else await input.deferReply({ flags: MessageFlags.Ephemeral });
}

async function respond(panel: NotesPanel) {
  const { input, action } = panel;
  if (input.isButton() && (action === 'edit' || action === 'upload')) { await editorModal(panel, input); return; }
  await defer(input, action);
  if (input.isModalSubmit() && (action === 'save' || action === 'replace')) await saveNotes(panel, input);
  else if (action === 'history') await history(panel);
  else await showNote(panel);
}

async function notesError(input: PanelInput, error: unknown, { draft, current }: Draft) {
  const content = error instanceof Error ? error.message : 'Task notes are unavailable.';
  const conflict = error instanceof NotesConflict;
  const payload = {
    content: content + (conflict && draft === '' ? ' Your draft was empty.' : ''),
    components: conflict && current ? [row(current)] : [],
    attachments: [],
    allowedMentions: { parse: [] },
    files: conflict && draft ? [{ name: 'your-draft.md', attachment: Buffer.from(draft) }] : []
  };
  if (input.deferred || input.replied) await input.editReply(payload);
  else await input.reply({ ...payload, flags: MessageFlags.Ephemeral });
}

export async function interactNotes(input: PanelInput, board: BoardService | undefined, forum?: string) {
  const state: Draft = {};
  try {
    await respond(notesPanel(input, board, forum, state));
  } catch (error) {
    await notesError(input, error, state);
  }
}
