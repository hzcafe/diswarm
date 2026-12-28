import { replyDraftError, threadIn } from './discord-board-interaction.js';
import { textModal, actionRow, discordButton, entryDetail, textInput } from './components.js';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  TextInputStyle,
  type ButtonInteraction,
  type ModalSubmitInteraction
} from 'discord.js';
import type { BoardService } from './board-service.js';
import { RetryCorrection, type ReplySelection } from './board-reply-corrections.js';

const button = (action: string, token: string, label: string, style: ButtonStyle) =>
  discordButton('dx:correction:' + action + ':' + token, label, style);

export async function correctionLink(board: BoardService, member: string, selection: ReplySelection, revision: number) {
  if (!(await board.corrections.offers(member, selection))) return [];
  const token = board.browser.save(member, selection.channel, { ...selection, kind: 'correction', revision });
  return [
    actionRow(button('open', token, 'Manage my reply', ButtonStyle.Secondary))
  ];
}

type Input = ButtonInteraction | ModalSubmitInteraction;
type Draft = Extract<ReturnType<BoardService['browser']['load']>, { kind: 'correction' }>;
type Reply = Awaited<ReturnType<BoardService['corrections']['read']>>;
interface Correction {
  input: Input; board: BoardService; member: string; channel: string; action: string; token: string;
  draft: Draft; selection: ReplySelection;
}
const reopen = 'Open your reply from task history again.';
const actions = ['open', 'edit', 'save', 'remove', 'confirm'];

function correction(input: Input, board: BoardService | undefined, forum: string | undefined): Correction {
  const member = input.user.id;
  const channel = input.channelId;
  if (!board || !channel || !threadIn(input.channel, forum))
    {throw new Error('Open this control in the recorded task post.');}
  const [, , action = '', token] = input.customId.split(':');
  if (!token || !actions.includes(action) || input.isModalSubmit() !== (action === 'save')) throw new Error(reopen);
  const draft = board.browser.load(member, channel, token, reopen, 'correction');
  if (draft.channel !== channel) throw new Error(reopen);
  const selection: ReplySelection = { task: draft.task, channel, boundary: draft.boundary, entry: draft.entry };
  return { input, board, member, channel, action, token, draft, selection };
}

function submittedText({ input, board, member, channel, token, draft }: Correction) {
  if (!input.isModalSubmit()) return draft.text;
  const text = input.fields.getTextInputValue('text');
  board.browser.rememberReplyDraft(member, channel, token, text);
  return text;
}

/** Records a correction or withdrawal; returns the text and notice to show again when the reply moved on meanwhile. */
async function record(ctx: Correction): Promise<{ text: string | undefined; notice: string } | undefined> {
  const { input, board, member, action, token, draft, selection } = ctx;
  if (action !== 'save' && action !== 'confirm') return { text: draft.text, notice: '' };
  if (action === 'confirm' && !draft.confirm) throw new Error('Confirm withdrawal on the current panel.');
  const text = submittedText(ctx);
  try {
    const change = await board.corrections.change(member, action + '-' + token, selection,
      { revision: draft.revision, text: action === 'confirm' ? null : text ?? '' });
    await input.editReply({
      content: (action === 'save' ? 'Correction' : 'Withdrawal') + ' recorded at entry ' + change.seq + '.',
      attachments: [],
      components: [],
      allowedMentions: { parse: [] }
    });
    return undefined;
  } catch (error) {
    if (!(error instanceof RetryCorrection)) throw error;
    return { text, notice: error.message };
  }
}

function controlRow(next: string, current: Reply, { confirm, text }: { confirm: boolean; text: string | undefined }) {
  const controls = new ActionRowBuilder<ButtonBuilder>();
  if (current.removed) return controls;
  if (confirm) {
    return controls.addComponents(
      button('confirm', next, 'Confirm withdrawal', ButtonStyle.Danger),
      button('open', next, 'Keep reply', ButtonStyle.Secondary)
    );
  }
  return controls.addComponents(
    button('edit', next, text === undefined ? 'Edit reply' : 'Edit saved draft', ButtonStyle.Primary),
    button('remove', next, 'Withdraw', ButtonStyle.Secondary)
  );
}

function panelNotice({ action, draft }: Correction, current: Reply, { confirm, notice }: { confirm: boolean; notice: string }) {
  if (current.removed) return 'This reply was withdrawn.';
  if (confirm) return 'Withdraw the text and files from this reply? Child replies will stay in the thread.';
  if (action !== 'open' && current.revision !== draft.revision) return 'The reply changed. Review its current version before continuing.';
  return notice;
}

async function showPanel(ctx: Correction, current: Reply, { text, notice }: { text: string | undefined; notice: string }) {
  const { input, board, member, channel, action, draft, selection } = ctx;
  if (!input.deferred) await input.deferUpdate();
  const confirm = action === 'remove' && current.revision === draft.revision && !current.removed;
  const next = board.browser.save(member, channel, {
    ...selection,
    kind: 'correction',
    revision: current.revision,
    text,
    ...(confirm ? { confirm: true } : {})
  });
  const controls = controlRow(next, current, { confirm, text });
  const heading = ['**Reply #' + current.entry + '** · revision ' + current.revision, panelNotice(ctx, current, { confirm, notice })]
    .filter(Boolean)
    .join('\n');
  const detail = [current.text, ...current.files.map((f) => f.name + ' · SHA-256 ' + f.hash)]
    .filter(Boolean)
    .join('\n');
  await input.editReply({
    ...entryDetail(heading, detail, 'reply', current.entry),
    attachments: [],
    components: controls.components.length ? [controls] : [],
    allowedMentions: { parse: [] }
  });
}

async function respond(ctx: Correction) {
  const { input, board, member, action, token, draft, selection } = ctx;
  if (action !== 'edit') await input.deferUpdate();
  const shown = await record(ctx);
  if (!shown) return;
  const current = await board.corrections.read(member, selection);
  if (action === 'edit' && input.isButton() && !current.removed && current.revision === draft.revision) {
    const field = textInput('text', 'Reply', 4000, TextInputStyle.Paragraph).setRequired(!current.files.length);
    const value = shown.text ?? current.text;
    if (value) field.setValue(value);
    await input.showModal(textModal('dx:correction:save:' + token, 'Edit reply #' + current.entry, field));
    return;
  }
  await showPanel(ctx, current, shown);
}

export async function interactCorrection(input: Input, board: BoardService | undefined, forum?: string) {
  try {
    await respond(correction(input, board, forum));
  } catch (error) {
    await replyDraftError(input, error);
  }
}
