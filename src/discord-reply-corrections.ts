import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  escapeMarkdown,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ModalSubmitInteraction
} from 'discord.js';
import type { BoardService } from './board-service.js';
import { RetryCorrection, type ReplySelection } from './board-reply-corrections.js';
import { compact } from './render.js';

const button = (action: string, token: string, label: string, style: ButtonStyle) =>
  new ButtonBuilder()
    .setCustomId('dx:correction:' + action + ':' + token)
    .setLabel(label)
    .setStyle(style);

export async function correctionLink(board: BoardService, member: string, selection: ReplySelection, revision: number) {
  if (!(await board.corrections.offers(member, selection))) return [];
  const token = board.browser.save(member, selection.channel, { ...selection, kind: 'correction', revision });
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(button('open', token, 'Manage my reply', ButtonStyle.Secondary))
  ];
}

export async function interactCorrection(
  input: ButtonInteraction | ModalSubmitInteraction,
  board: BoardService | undefined,
  forum?: string
) {
  const member = input.user.id,
    channel = input.channelId!;
  const hidden = { flags: MessageFlags.Ephemeral as const, allowedMentions: { parse: [] } };
  try {
    if (!board || !forum || !input.channel?.isThread() || input.channel.parentId !== forum)
      throw new Error('Open this control in the recorded task post.');
    const [, , action, token] = input.customId.split(':');
    if (
      !token ||
      !['open', 'edit', 'save', 'remove', 'confirm'].includes(action!) ||
      input.isModalSubmit() !== (action === 'save')
    )
      throw new Error('Open your reply from task history again.');
    const draft = board.browser.load(member, channel, token);
    if (draft.kind !== 'correction' || draft.channel !== channel)
      throw new Error('Open your reply from task history again.');
    const selection: ReplySelection = { task: draft.task, channel, boundary: draft.boundary, entry: draft.entry };
    if (action !== 'edit') await input.deferUpdate();
    let text = draft.text;
    let notice = '';
    if (action === 'save' || action === 'confirm') {
      if (action === 'confirm' && !draft.confirm) throw new Error('Confirm withdrawal on the current panel.');
      if (input.isModalSubmit()) {
        text = input.fields.getTextInputValue('text');
        board.browser.rememberReplyDraft(member, channel, token, text);
      }
      try {
        const change = await board.corrections.change(
          member,
          action + '-' + token,
          selection,
          draft.revision,
          action === 'confirm' ? null : text!
        );
        await input.editReply({
          content: (action === 'save' ? 'Correction' : 'Withdrawal') + ' recorded at entry ' + change.seq + '.',
          attachments: [],
          components: [],
          allowedMentions: { parse: [] }
        });
        return;
      } catch (error) {
        if (!(error instanceof RetryCorrection)) throw error;
        notice = error.message;
      }
    }
    const current = await board.corrections.read(member, selection);
    if (action === 'edit' && input.isButton() && !current.removed && current.revision === draft.revision) {
      const field = new TextInputBuilder()
        .setCustomId('text')
        .setLabel('Reply')
        .setStyle(TextInputStyle.Paragraph)
        .setMaxLength(4000)
        .setRequired(!current.files.length);
      const value = text ?? current.text;
      if (value) field.setValue(value);
      await input.showModal(
        new ModalBuilder()
          .setTitle('Edit reply #' + current.entry)
          .setCustomId('dx:correction:save:' + token)
          .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(field))
      );
      return;
    }
    if (!input.deferred) await input.deferUpdate();
    const confirm = action === 'remove' && current.revision === draft.revision && !current.removed;
    const next = board.browser.save(member, channel, {
      ...selection,
      kind: 'correction',
      revision: current.revision,
      text,
      ...(confirm ? { confirm: true } : {})
    });
    const controls = new ActionRowBuilder<ButtonBuilder>();
    if (!current.removed) {
      if (confirm)
        controls.addComponents(
          button('confirm', next, 'Confirm withdrawal', ButtonStyle.Danger),
          button('open', next, 'Keep reply', ButtonStyle.Secondary)
        );
      else
        controls.addComponents(
          button('edit', next, text === undefined ? 'Edit reply' : 'Edit saved draft', ButtonStyle.Primary),
          button('remove', next, 'Withdraw', ButtonStyle.Secondary)
        );
    }
    if (current.removed) notice = 'This reply was withdrawn.';
    else if (confirm) notice = 'Withdraw the text and files from this reply? Child replies will stay in the thread.';
    else if (action !== 'open' && current.revision !== draft.revision)
      notice = 'The reply changed. Review its current version before continuing.';
    const heading = ['**Reply #' + current.entry + '** · revision ' + current.revision, notice]
      .filter(Boolean)
      .join('\n');
    const detail = [current.text, ...current.files.map((f) => f.name + ' · SHA-256 ' + f.hash)]
      .filter(Boolean)
      .join('\n');
    const rendered = escapeMarkdown(detail);
    const attach = heading.length + rendered.length > 1950;
    await input.editReply({
      content: heading + (attach ? '\nFull reply attached.' : detail ? '\n' + rendered : ''),
      files: attach ? [{ name: 'reply-' + current.entry + '.txt', attachment: Buffer.from(detail) }] : [],
      attachments: [],
      components: controls.components.length ? [controls] : [],
      allowedMentions: { parse: [] }
    });
  } catch (error) {
    const content = compact((error as Error).message);
    if (input.deferred)
      await input.editReply({ content, components: [], attachments: [], allowedMentions: { parse: [] } });
    else await input.reply({ ...hidden, content });
  }
}
