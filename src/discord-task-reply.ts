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
  type ChatInputCommandInteraction,
  type ModalSubmitInteraction
} from 'discord.js';
import type { BoardService } from './board-service.js';
import type { ReplyDraft } from './board-browser.js';
import { ReplyConflict } from './board-reply-tip.js';
import { compact, inline } from './render.js';

type Input = ButtonInteraction | ChatInputCommandInteraction | ModalSubmitInteraction;

export async function interactTaskReply(input: Input, board: BoardService | undefined, forum?: string) {
  const member = input.user.id,
    channel = input.channelId!;
  const hidden = { flags: MessageFlags.Ephemeral as const, allowedMentions: { parse: [] } };
  try {
    if (!board || !forum || !input.channel?.isThread() || input.channel.parentId !== forum)
      throw new Error('Open the reply composer in a recorded task post.');
    const service = board;
    const opened = service.inThread(channel);
    if (!opened?.recordAfter) throw new Error('Open the reply composer in a recorded task post.');
    const task = opened.id,
      boundary = opened.recordAfter;
    const guard = async <T>(work: () => T) => {
      if (!(await service.postAccess(member, channel, 'write'))) throw new Error('The task post is unavailable.');
      service.checkOpen();
      const current = service.inThread(channel);
      if (current?.id !== task || current.recordAfter !== boundary) throw new Error('The recorded task post changed.');
      return work();
    };
    let draft: ReplyDraft | undefined;
    let token: string | undefined;
    if (!input.isChatInputCommand()) {
      const [, , action, key] = input.customId.split(':');
      if (!key || action !== (input.isButton() ? 'compose' : 'send')) throw new Error('Open the reply composer again.');
      const saved = service.browser.load(member, channel, key);
      if (saved.kind !== 'replyDraft' || saved.task !== task || saved.boundary !== boundary)
        throw new Error('Open the reply composer again.');
      token = key;
      draft = saved;
    }
    if (input.isButton() && draft) {
      await guard(() => {});
      const body = new TextInputBuilder()
        .setCustomId('text')
        .setLabel('Reply')
        .setStyle(TextInputStyle.Paragraph)
        .setMaxLength(4000)
        .setRequired(true);
      if (draft.text) body.setValue(draft.text);
      await input.showModal(
        new ModalBuilder()
          .setTitle('Reply after entry ' + draft.after)
          .setCustomId('dx:reply:send:' + token)
          .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(body))
      );
      return;
    }
    if (input.isModalSubmit() && input.isFromMessage()) await input.deferUpdate();
    else await input.deferReply(hidden);
    await guard(() => {});
    let body = '';
    if (input.isModalSubmit() && draft && token) {
      body = input.fields.getTextInputValue('text');
      service.browser.rememberReplyDraft(member, channel, token, body);
      try {
        const receipt = await service.postLocal('discord:' + member, 'reply-' + token, task, body, {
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
    const latest = await service.readReplyTip(task);
    const saved = await guard(() =>
      service.browser.save(member, channel, { kind: 'replyDraft', task, boundary, after: latest.entry, text: body })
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
    const compose = new ButtonBuilder()
      .setCustomId('dx:reply:compose:' + saved)
      .setLabel(body ? 'Edit saved draft' : 'Compose reply')
      .setStyle(ButtonStyle.Primary);
    await input.editReply({
      content: heading + '\n' + (attach ? compact(rendered, 1350) + '\nFull message attached.' : rendered),
      components: [new ActionRowBuilder<ButtonBuilder>().addComponents(compose)],
      attachments: [],
      files: attach ? [{ name: 'entry-' + latest.entry + '.txt', attachment: Buffer.from(detail) }] : [],
      allowedMentions: { parse: [] }
    });
  } catch (error) {
    const content = compact(error instanceof Error ? error.message : String(error));
    if (input.deferred)
      await input.editReply({ content, components: [], attachments: [], allowedMentions: { parse: [] } });
    else await input.reply({ ...hidden, content });
  }
}
