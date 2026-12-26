import { replyDraftError, threadIn } from './discord-board-interaction.js';
import { textModal, actionRow, discordButton, textInput } from './components.js';
import {
  ButtonStyle,
  escapeMarkdown,
  MessageFlags,
  TextInputStyle,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type ModalSubmitInteraction
} from 'discord.js';
import type { BoardService } from './board-service.js';
import { ReplyConflict } from './board-reply-tip.js';
import { compact, inline } from './render.js';

type Input = ButtonInteraction | ChatInputCommandInteraction | ModalSubmitInteraction;

export async function interactTaskReply(input: Input, board: BoardService | undefined, forum?: string) {
  const member = input.user.id;
    const channel = input.channelId!;
  const hidden = { flags: MessageFlags.Ephemeral as const, allowedMentions: { parse: [] } };
  try {
    if (!board || !threadIn(input.channel, forum))
      {throw new Error('Open the reply composer in a recorded task post.');}
    const opened = board.inThread(channel);
    if (!opened?.recordAfter) throw new Error('Open the reply composer in a recorded task post.');
    const task = opened.id;
      const boundary = opened.recordAfter;
    const guard = async <T>(work: () => T) => {
      if (!(await board.postAccess(member, channel, 'write'))) throw new Error('The task post is unavailable.');
      board.checkOpen();
      if (!board.boundTask(task, channel, boundary)) throw new Error('The recorded task post changed.');
      return work();
    };
    let body = '';
    if (input.isChatInputCommand()) {
      await input.deferReply(hidden);
      await guard(() => {});
    } else {
      const [, , action, token] = input.customId.split(':');
      if (!token || action !== (input.isButton() ? 'compose' : 'send')) throw new Error('Open the reply composer again.');
      const draft = board.browser.load(member, channel, token, 'Open the reply composer again.', 'replyDraft');
      if (draft.task !== task || draft.boundary !== boundary)
        {throw new Error('Open the reply composer again.');}
      if (input.isButton()) {
        await guard(() => {});
        const field = textInput('text', 'Reply', 4000, TextInputStyle.Paragraph);
        if (draft.text) field.setValue(draft.text);
        await input.showModal(textModal('dx:reply:send:' + token, 'Reply after entry ' + draft.after, field));
        return;
      }
      if (input.isFromMessage()) await input.deferUpdate();
      else await input.deferReply(hidden);
      await guard(() => {});
      body = input.fields.getTextInputValue('text');
      board.browser.rememberReplyDraft(member, channel, token, body);
      try {
        const receipt = await board.postLocal('discord:' + member, 'reply-' + token, task, body, {
          withAccess: guard,
          after: draft.after
        });
        await input.editReply({
          content: 'Reply recorded at entry ' + receipt.seq + '.',
          components: [],
          files: [],
          attachments: [],
          allowedMentions: { parse: [] }
        });
        return;
      } catch (error) {
        if (!(error instanceof ReplyConflict)) throw error;
      }
    }
    const latest = await board.readReplyTip(task);
    const saved = await guard(() =>
      board.browser.save(member, channel, { kind: 'replyDraft', task, boundary, after: latest.entry, text: body })
    );
    const detail = [
      latest.removed ? 'This message was removed.' : latest.text,
      ...latest.notices,
      ...latest.files.map((f) => f.name + ' · SHA-256 ' + f.hash)
    ]
      .filter(Boolean)
      .join('\n');
    const heading =
      (body ? 'The latest message changed. Review it before sending your draft.\n' : '') +
      '**Latest message** · entry ' +
      latest.entry +
      (latest.revision === latest.entry ? '' : ' · revision ' + latest.revision) +
      ' · ' +
      inline(latest.actor);
    const rendered = escapeMarkdown(detail);
    const attach = heading.length + rendered.length > 1950;
    const compose = discordButton(
      'dx:reply:compose:' + saved,
      body ? 'Edit saved draft' : 'Compose reply',
      ButtonStyle.Primary
    );
    await input.editReply({
      content: heading + '\n' + (attach ? compact(rendered, 1350) + '\nFull message attached.' : rendered),
      components: [actionRow(compose)],
      attachments: [],
      files: attach ? [{ name: 'entry-' + latest.entry + '.txt', attachment: Buffer.from(detail) }] : [],
      allowedMentions: { parse: [] }
    });
  } catch (error) {
    await replyDraftError(input, error);
  }
}
