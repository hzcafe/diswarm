import { ButtonStyle, MessageFlags, TextInputStyle, codeBlock, escapeMarkdown, type InteractionEditReplyOptions } from 'discord.js';
import type { BoardService } from './board-service.js';
import { buttonRows, discordButton, displayText, selectRow, textInput, textModal, type ControlRows } from './components.js';
import { citedPatch, type CitedPatch } from './discord-forum-evidence.js';
import { sha256Json } from './digest.js';
import { deferPanel, type PanelInput } from './discord-board-interaction.js';
import type { RecordView } from './forum-agent.js';
import { attachmentVersion } from './forum-api.js';
import { checkoutEvidence } from './forum-evidence.js';
import { pickAnswer, readQuestion, type Question } from './forum-question.js';
import { inboxReply } from './forum-task.js';
import { KeyedQueue } from './keyed-queue.js';

export type Reader = {
  board: BoardService; owner: string; guild: string; channel: string; prefix: string; exclude: (id: string) => boolean;
};
export type ForumAnswer = {
  kind: 'forumAnswer'; post: string; question: string; version: string; memberVersion: number;
  bot: string; page: number; number: number; text?: string;
};
const deliveries = new KeyedQueue();
const unavailable = 'Answer unavailable. Check the original post and refresh Forum questions.';
const maxLength = 1400;

export function answerVersion(view: RecordView) {
  const { thread, messages, accepted, task } = view;
  const history = messages.filter(m => m.id === thread.id || accepted.has(m.id)).map(attachmentVersion);
  return sha256Json([thread.name, task, history, checkoutEvidence(view)]);
}

export function answerButton(reader: Reader, draft: ForumAnswer, detailed = false) {
  const token = reader.board.browser.save(reader.owner, reader.channel, draft);
  return discordButton(reader.prefix + (detailed ? 'fOpen:' : 'fDraft:') + token, 'Answer ' + draft.number, ButtonStyle.Primary);
}

function current({ board, owner, exclude }: Reader, draft: ForumAnswer) {
  const member = board.memberAccess.status(owner);
  if (member.suspended || member.version !== draft.memberVersion || board.transferred() || exclude(draft.post))
    throw Error(unavailable);
}

async function access(reader: Reader, draft: ForumAnswer, message = draft.question) {
  current(reader, draft);
  if (!await reader.board.postAccess(reader.owner, draft.post, 'write', message)) throw Error(unavailable);
  current(reader, draft);
}

function validate(view: RecordView, reader: Reader, draft: ForumAnswer) {
  const { thread, task, messages } = view;
  if (thread.owner_id !== reader.owner || thread.thread_metadata?.archived || messages[0]?.webhook_id ||
      task.inboxBot !== draft.bot || task.questionId !== draft.question ||
      !task.question || answerVersion(view) !== draft.version) throw Error(unavailable);
  return readQuestion(view);
}

function link(reader: Reader, draft: ForumAnswer, message: string) {
  return 'https://discord.com/channels/' + reader.guild + '/' + draft.post + '/' + message;
}

function evidence(reader: Reader, draft: ForumAnswer, info: Question, patch: CitedPatch) {
  if (!info.sources.length) return [];
  const lines = info.sources.map((source, i) => {
    const header = '[Source ' + (i + 1) + '](' + link(reader, draft, source.id) + ') · <@' + source.author.id + '>\n';
    if (patch?.message === source.id) return header + patch.body;
    const files = source.attachments.map(file => file.filename).join(', ');
    const excerpt = displayText(source.content, 280);
    const label = files ? '\nFiles · ' + displayText(files, 140) : '';
    return header + (excerpt || 'Open the source to inspect it.') + label;
  });
  return [{ title: 'Evidence', description: lines.join('\n\n') }];
}

function heading(reader: Reader, draft: ForumAnswer, view: RecordView, question: string) {
  const destination = link(reader, draft, draft.question);
  const title = escapeMarkdown(view.thread.name.replaceAll('<', '‹'));
  return '[Question ' + draft.number + '](' + destination + ') in <#' + draft.post + '> · ' + title + '\n' +
    displayText(question, 1000);
}

type Detail = { view: RecordView; info: Question; patch: CitedPatch };

function choose(reader: Reader, draft: ForumAnswer, { view, info, patch }: Detail) {
  if (!info.detailed) throw Error(unavailable);
  const token = reader.board.browser.save(reader.owner, reader.channel, draft);
  const components: ControlRows = [];
  if (info.options.length) components.push(selectRow(reader.prefix + 'fPick:' + token,
    info.multiple ? 'Choose one or more' : 'Choose one', info.options.map((label, i) => ({ label, value: String(i) })),
    info.multiple ? info.options.length : 1));
  components.push(...buttonRows([
    discordButton(reader.prefix + 'fDraft:' + token, 'Write answer'),
    discordButton(reader.prefix + 'forum:' + draft.page, 'Back')
  ]));
  return {
    content: heading(reader, draft, view, info.question) + '\n\nYou’ll preview your public reply before posting.',
    embeds: evidence(reader, draft, info, patch), components
  };
}

function preview(reader: Reader, draft: ForumAnswer, input: PanelInput, detail: Detail) {
  if (input.isButton()) return choose(reader, draft, detail);
  const { view, info, patch } = detail;
  if (input.isChatInputCommand()) throw Error(unavailable);
  const text = input.isStringSelectMenu() ? pickAnswer(info, input.values) : input.fields.getTextInputValue('answer').trim();
  if (!text || text.length > maxLength) throw Error(unavailable);
  const token = reader.board.browser.save(reader.owner, reader.channel, { ...draft, text });
  return {
    content: '**Public reply preview** · ' + heading(reader, draft, view, info.question) +
      '\n\n<@' + draft.bot + '> will reply in that post and credit <@' + reader.owner + '>. This resumes the task.',
    embeds: [{ description: codeBlock(text.replaceAll('`', '`\u200b')) }, ...evidence(reader, draft, info, patch)],
    components: buttonRows([
      discordButton(reader.prefix + 'fPost:' + token, 'Post answer', ButtonStyle.Primary),
      discordButton(reader.prefix + 'fDraft:' + token, 'Edit'),
      discordButton(reader.prefix + 'forum:' + draft.page, 'Back')
    ])
  };
}

async function respond(input: PanelInput, reader: Reader, draft: ForumAnswer, action: string) {
  await access(reader, draft);
  const { ForumAgent } = await import('./forum-agent.js');
  const agent = await ForumAgent.connect(input.client.rest, reader.board.tasks.forum);
  if (agent.guild !== reader.guild || agent.me !== draft.bot) throw Error(unavailable);
  const read = () => agent.snapshot(reader.exclude)(draft.post);
  const view = await read();
  if (action !== 'fPost') {
    const patch = await citedPatch(view, validate(view, reader, draft));
    const fresh = patch ? await read() : view;
    await access(reader, draft);
    return preview(reader, draft, input, { view: fresh, info: validate(fresh, reader, draft), patch });
  }
  if (!draft.text) throw Error(unavailable);
  const content = inboxReply(reader.owner, draft.text);
  const previous = view.messages.find(m => view.accepted.has(m.id) && m.author.id === agent.me &&
    m.content === content && m.message_reference?.message_id === draft.question);
  let receipt = previous?.id;
  if (!receipt) {
    await citedPatch(view, validate(view, reader, draft));
    const result = await agent.change(draft.post, content, {
      owner: reader.owner, expected: draft.question, exclude: reader.exclude,
      check: async fresh => {
        validate(fresh, reader, draft);
        await access(reader, draft);
      }
    });
    receipt = result.receipt?.revision ?? result.revision;
  }
  await access(reader, draft, receipt);
  return {
    content: '[Answer posted](' + link(reader, draft, receipt) + ') in <#' + draft.post + '>.',
    components: buttonRows([discordButton(reader.prefix + 'forum:' + draft.page, 'Forum questions')])
  };
}

export function answerControl(input: PanelInput, prefix: string) {
  if (input.isChatInputCommand() || !input.customId.startsWith(prefix)) return undefined;
  return /^(fDraft|fPreview|fPost|fOpen|fPick):([\da-f-]{36})$/.exec(input.customId.slice(prefix.length));
}

function matches(input: PanelInput, action: string) {
  if (action === 'fPreview') return input.isModalSubmit() && input.isFromMessage();
  if (action === 'fPick') return input.isStringSelectMenu();
  return input.isButton();
}

function load(input: PanelInput, reader: Reader, match: RegExpExecArray) {
  const [, action, token] = match;
  if (input.isChatInputCommand() || !token || !action || !matches(input, action) ||
      !input.message?.flags.has(MessageFlags.Ephemeral)) throw Error(unavailable);
  const draft = reader.board.browser.load(reader.owner, reader.channel, token, unavailable, 'forumAnswer');
  current(reader, draft);
  return { draft, token, action };
}

export async function interactAnswer(input: PanelInput, reader: Reader, match: RegExpExecArray) {
  let request;
  try {
    request = load(input, reader, match);
  } catch {
    await input.reply({ content: unavailable, flags: MessageFlags.Ephemeral });
    return;
  }
  const { draft, token, action } = request;
  if (action === 'fDraft' && input.isButton()) {
    const field = textInput('answer', 'Answer for the public post', maxLength, TextInputStyle.Paragraph);
    if (draft.text) field.setValue(draft.text);
    await input.showModal(textModal(reader.prefix + 'fPreview:' + token, 'Preview answer ' + draft.number, field));
    return;
  }
  await deferPanel(input);
  let response: InteractionEditReplyOptions;
  try {
    response = await deliveries.run(draft.post, () => respond(input, reader, draft, action));
  } catch {
    response = { content: unavailable, components: buttonRows([discordButton(reader.prefix + 'forum:' + draft.page, 'Forum questions')]) };
  }
  await input.editReply({ embeds: [], ...response, flags: [], allowedMentions: { parse: [] } });
}
