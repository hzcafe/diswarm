import { threadIn, type PanelInput } from './discord-board-interaction.js';
import { fileField, modalText, selectRow, discordButton, actionRow as row } from './components.js';
import {
  ButtonBuilder,
  ButtonStyle,
  LabelBuilder,
  ModalBuilder,
  TextInputStyle,
  MessageFlags
} from 'discord.js';
import { decodeNote, maxNoteBytes, NotesConflict } from './board-notes.js';
import type { BoardService } from './board-service.js';
import { downloadBoardAttachment } from './inbound-media.js';
import { compact } from './render.js';


export async function interactNotes(input: PanelInput, board: BoardService | undefined, forum?: string) {
  let draft: string | undefined;
  let current: ButtonBuilder | undefined;
  try {
    const thread = threadIn(input.channel, forum);
    if (!board?.notes || !thread)
      {throw new Error('Open an adopted task post with notes enabled.');}
    const member = input.user.id;
      const channel = thread.id;
    const [, , action = 'read', boundary, position] = input.isChatInputCommand() ? [] : input.customId.split(':');
    const notes = board.notes;
      const access = notes.member(member, channel, boundary);
    const id = (name: string, arg = '') => ['dx', 'notes', name, access.boundary, arg].join(':');
    const button = (name: string, label: string, arg = '', primary = false) =>
      discordButton(id(name, arg), label, primary ? ButtonStyle.Primary : ButtonStyle.Secondary);
    const version = input.isChatInputCommand()
      ? (input.options.getInteger('version') ?? undefined)
      : input.isStringSelectMenu()
        ? Number(input.values[0])
        : position && action !== 'history'
          ? Number(position)
          : undefined;
    if (input.isButton() && (action === 'edit' || action === 'upload')) {
      await access.check(true);
      const modal = new ModalBuilder()
        .setCustomId(id(action === 'edit' ? 'save' : 'replace', position))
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
      return;
    }
    if ((input.isButton() && action !== 'download') || input.isStringSelectMenu()) await input.deferUpdate();
    else await input.deferReply({ flags: MessageFlags.Ephemeral });
    if (input.isModalSubmit() && (action === 'save' || action === 'replace')) {
      if (action === 'save') draft = input.fields.getTextInputValue('body');
      else {
        await access.check(true);
        const file = input.fields.getUploadedFiles('file', true).first();
        if (!file) throw new Error('Select one Markdown file.');
        draft = decodeNote(await downloadBoardAttachment(file, maxNoteBytes));
      }
      current = button('read', 'Open current notes');
      const saved = await notes.save(access, input.id, version!, draft);
      await input.editReply({
        content: 'Task notes saved · v' + saved.version,
        allowedMentions: { parse: [] },
        components: [row(button('read', 'Open notes'))]
      });
      return;
    }
    if (action === 'history') {
      const token = position && board.browser.load(member, channel, position);
      if (token && (token.kind !== 'noteHistory' || token.boundary !== access.boundary))
        {throw new Error('Open the note history again.');}
      const page = await notes.history(access, token ? token.before : undefined);
      const actions = [button('read', 'Current notes')];
      if (page.older)
        {actions.push(
          button('history', 'Older versions', board.browser.noteHistory(member, channel, access.boundary, page.older))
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
          ...(options.length ? [selectRow(id('read'), 'Read a version', options)] : []),
          row(...actions)
        ]
      });
      return;
    }
    if (action !== 'read' && action !== 'download') throw new Error('Open the task notes again.');
    const note = await notes.read(access, version);
    const v = String(note.version);
    if (action === 'download') {
      await input.editReply({
        content: 'Task notes · v' + v + (note.bytes ? '' : ' · Empty document'),
        files: note.bytes ? [{ attachment: Buffer.from(note.body), name: 'notes-v' + v + '.md' }] : [],
        allowedMentions: { parse: [] }
      });
      return;
    }
    const controls = [button('history', 'History')];
    if (note.bytes) controls.push(button('download', 'Download', v));
    if (version !== undefined) controls.push(button('read', 'Current notes'));
    else {
      if (note.body.length <= 4000) controls.push(button('edit', 'Edit', v, true));
      controls.push(button('upload', 'Upload Markdown', v));
    }
    const preview = note.body ? '\n\n' + compact(note.body, 1200) : '';
    await input.editReply({
      content: '**Task notes** · v' + v + (note.author ? ' · ' + note.author : ' · Empty') + preview,
      allowedMentions: { parse: [] },
      attachments: [],
      components: [row(...controls)],
      flags: MessageFlags.SuppressEmbeds
    });
  } catch (error) {
    const content = error instanceof Error ? error.message : 'Task notes are unavailable.';
    const payload = {
      content: content + (error instanceof NotesConflict && draft === '' ? ' Your draft was empty.' : ''),
      components:
        error instanceof NotesConflict && current ? [row(current)] : [],
      attachments: [],
      allowedMentions: { parse: [] },
      files: error instanceof NotesConflict && draft ? [{ name: 'your-draft.md', attachment: Buffer.from(draft) }] : []
    };
    if (input.deferred || input.replied) await input.editReply(payload);
    else await input.reply({ ...payload, flags: MessageFlags.Ephemeral });
  }
}
