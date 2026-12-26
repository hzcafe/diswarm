import { ButtonStyle, MessageFlags, TextInputStyle, codeBlock, escapeMarkdown, type InteractionEditReplyOptions } from 'discord.js';
import { buttonRows, discordButton, displayText, selectRow, textInput, textModal, type ControlRows } from './components.js';
import { citedPatch, type CitedPatch } from './discord-forum-evidence.js';
import { deferPanel, type PanelInput } from './discord-board-interaction.js';
import type { ForumAgent, RecordView } from './forum-agent.js';
import { decisions, pickAnswer, readQuestion, type Question } from './forum-question.js';
import { inboxReply } from './forum-task.js';
import { access, connect, current, deliveries, forumVersion, link, questionOwner, replyOnce, type ForumTarget, type Reader } from './discord-forum-inbox.js';

export type ForumAnswer = ForumTarget & { kind: 'forumAnswer'; publisher?: string; question: string; text?: string };
const unavailable = 'Answer unavailable. Check the original post and refresh Forum questions.';
const maxLength = 1400;

export function answerButton(reader: Reader, draft: ForumAnswer, detailed = false) {
  const token = reader.board.browser.save(reader.owner, reader.channel, draft);
  return discordButton(reader.prefix + (detailed ? 'fOpen:' : 'fDraft:') + token, 'Answer ' + draft.number, ButtonStyle.Primary);
}

function validate(view: RecordView, reader: Reader, draft: ForumAnswer) {
  const { thread, task, messages } = view;
  if (!questionOwner(reader, view, draft.bot) || thread.thread_metadata?.archived || messages[0]?.webhook_id ||
      task.inboxBot !== draft.bot || task.questionId !== draft.question ||
      !task.question || forumVersion(view) !== draft.version) throw new Error(unavailable);
  return readQuestion(view);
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
    displayText(question, 1000) + (draft.publisher ? '\n-# Published by <@' + draft.publisher + '>' : '');
}

type Detail = { view: RecordView; info: Question; patch: CitedPatch };

function choose(reader: Reader, draft: ForumAnswer, { view, info, patch }: Detail) {
  if (!info.detailed) throw new Error(unavailable);
  const token = reader.board.browser.save(reader.owner, reader.channel, draft);
  const components: ControlRows = [];
  if (info.options.length) {components.push(selectRow(reader.prefix + 'fPick:' + token,
    info.multiple ? 'Choose one or more' : 'Choose one', info.options.map((label, i) => ({ label, value: String(i) })),
    info.multiple ? info.options.length : 1));}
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
  if (input.isChatInputCommand()) throw new Error(unavailable);
  const text = input.isStringSelectMenu() ? pickAnswer(info, input.values) : input.fields.getTextInputValue('answer').trim();
  if (!text || text.length > maxLength) throw new Error(unavailable);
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

function result(reader: Reader, draft: ForumAnswer, receipt: string, existing?: string) {
  const title = existing ? 'Already answered' : 'Answer posted';
  return {
    content: '[' + title + '](' + receipt + ') in <#' + draft.post + '>.' +
      (existing ? '\n' + displayText(existing, 1200) + '\n-# Your draft was not posted.' : ''),
    components: buttonRows([discordButton(reader.prefix + 'forum:' + draft.page, 'Forum questions'),
      discordButton(reader.prefix + 'fAnswered:0', 'Answered')])
  };
}

async function respond(input: PanelInput, reader: Reader, draft: ForumAnswer, action: string) {
  await access(reader, draft, draft.question, action === 'fPost' ? 'read' : 'write');
  const agent = await connect(input, reader, draft.bot);
  const read = () => agent.snapshot(reader.exclude)(draft.post);
  const view = await read();
  if (view.thread.owner_id !== (draft.publisher ?? reader.owner) || !questionOwner(reader, view, agent.me)) throw new Error(unavailable);
  if (action === 'fPost') return postAnswer(agent, reader, draft, view);
  const patch = await citedPatch(view, validate(view, reader, draft));
  const fresh = patch ? await read() : view;
  await access(reader, draft, draft.question);
  return preview(reader, draft, input, { view: fresh, info: validate(fresh, reader, draft), patch });
}

async function postAnswer(agent: ForumAgent, reader: Reader, draft: ForumAnswer, view: RecordView) {
  if (!draft.text || view.task.inboxBot !== draft.bot) throw new Error(unavailable);
  if (view.task.questionId !== draft.question) {
    const answer = decisions(view).decisions?.find(item => item.id === draft.question)?.answer;
    if (!answer) throw new Error(unavailable);
    await access(reader, draft, answer.id, 'read');
    const same = answer.author === agent.me && answer.text === draft.text;
    return result(reader, draft, link(reader, draft, answer.id), same ? undefined : answer.text);
  }
  await access(reader, draft, draft.question);
  const receipt = await replyOnce(agent, reader, view, {
    draft, expected: draft.question, content: inboxReply(reader.owner, draft.text),
    prepare: () => citedPatch(view, validate(view, reader, draft)), validate: fresh => validate(fresh, reader, draft)
  });
  return result(reader, draft, receipt);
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
      !input.message?.flags.has(MessageFlags.Ephemeral)) throw new Error(unavailable);
  const draft = reader.board.browser.load(reader.owner, reader.channel, token, unavailable, 'forumAnswer');
  current(reader, draft);
  if (draft.publisher && reader.questionOwners?.[draft.publisher] !== reader.owner) throw new Error(unavailable);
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
  await input.editReply({ embeds: [], ...response, flags: action === 'fPost' ? MessageFlags.SuppressEmbeds : [], allowedMentions: { parse: [] } });
}
