import { ButtonBuilder, ButtonStyle, MessageFlags, escapeMarkdown, type InteractionEditReplyOptions } from 'discord.js';
import type { BoardService } from './board-service.js';
import { buttonRows, discordButton, pageButtons } from './components.js';
import { deferPanel, type PanelInput } from './discord-board-interaction.js';
import { interactDecisions } from './discord-decisions.js';
import { answerButton, answerControl, answerVersion, interactAnswer, type Reader } from './discord-forum-answers.js';
import type { RecordView } from './forum-agent.js';
import { readQuestion } from './forum-question.js';
import { compareIds, discordId } from './forum-task.js';
import { pageOf } from './pagination.js';
import type { Store } from './store.js';

const unavailable = 'Forum questions are unavailable. Check your access and refresh the Inbox.';

function question(view: RecordView, bot: string) {
  const { task, thread, messages } = view;
  if (task.state !== 'blocked' || !task.question || messages[0]?.webhook_id) return [];
  const source = messages.find(m => m.id === task.questionId);
  if (!source || !view.accepted.has(source.id)) return [];
  return [{
    post: thread.id, name: thread.name, id: discordId(source.id), author: discordId(source.author.id),
    kind: task.review ? 'Review' : 'Work', ...details(view, bot)
  }];
}

function details(view: RecordView, bot: string) {
  try {
    const info = readQuestion(view);
    return { text: info.question, detailed: info.detailed, version: view.task.inboxBot === bot ? answerVersion(view) : undefined };
  } catch {
    return { text: 'Evidence unavailable. Check the original question.', detailed: false, version: undefined };
  }
}

type Question = ReturnType<typeof question>[number];

async function readable({ board, owner }: Reader, questions: Question[]) {
  const ids = questions.map(item => item.post);
  if (board.postAccess.readPosts && ids.length) {
    const allowed = await board.postAccess.readPosts(owner, ids);
    if (!allowed) throw Error(unavailable);
    return questions.filter(item => allowed.has(item.post));
  }
  const result = [];
  for (const item of questions) if (await board.postAccess(owner, item.post, 'read')) result.push(item);
  if (!await board.postAccess(owner, board.tasks.forum, 'read')) throw Error(unavailable);
  return result;
}

async function loadQuestions(input: PanelInput, reader: Reader) {
  const { board, owner, guild, exclude } = reader;
  const before = board.memberAccess.status(owner);
  const forum = board.tasks.forum;
  if (before.suspended || board.transferred() || !await board.postAccess(owner, forum, 'read')) throw Error(unavailable);
  const { ForumAgent } = await import('./forum-agent.js');
  const agent = await ForumAgent.connect(input.client.rest, forum);
  if (agent.guild !== guild) throw Error(unavailable);
  const own = (await agent.threads(false)).filter(t => t.owner_id === owner && !t.thread_metadata?.archived);
  const { views } = await agent.collect(own, undefined, exclude);
  const pending = views.flatMap(view => view ? question(view, agent.me) : []);
  const visible = await readable(reader, pending);
  if (board.memberAccess.status(owner).version !== before.version || board.transferred()) throw Error(unavailable);
  const items = visible.filter(item => !exclude(item.post)).toSorted((a, b) => compareIds(b.id, a.id));
  return { items, bot: agent.me, memberVersion: before.version, partial: views.includes(undefined) || items.length !== pending.length };
}

function label(value: string, size: number) {
  const plain = value.replace(/\s+/g, ' ').replaceAll('<', '‹').replaceAll('>', '›').trim();
  const text = Array.from(plain);
  return escapeMarkdown(text.length > size ? text.slice(0, size).join('') + '…' : plain);
}

function panel(data: Awaited<ReturnType<typeof loadQuestions>>, reader: Reader, requested: number): InteractionEditReplyOptions {
  const { prefix, guild } = reader;
  const page = pageOf(data.items, 3, requested);
  const lines = ['**Forum questions** · ' + data.items.length + ' waiting'];
  if (page.pages > 1) lines.push('-# Page ' + (page.index + 1) + ' of ' + page.pages);
  if (page.items.length) lines.push('Use Answer where available or reply directly with `!clarify your answer`. Replies are public and resume the task.');
  else lines.push('No pending questions found in your active forum posts.');
  const links = page.items.map((item, i) => {
    const n = String(i + 1);
    lines.push('', '**' + n + ' · ' + label(item.name, 48) + '**', label(item.text, 150), '-# ' + item.kind + ' · <@' + item.author + '>');
    return new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Open ' + n)
      .setURL('https://discord.com/channels/' + guild + '/' + item.post + '/' + item.id);
  });
  if (data.partial) lines.push('', 'Some posts could not be checked. Refresh to retry.');
  const answers = page.items.flatMap((item, i) => item.version ? [answerButton(reader, {
    kind: 'forumAnswer', post: item.post, question: item.id, version: item.version, bot: data.bot,
    memberVersion: data.memberVersion, number: i + 1, page: page.index
  }, item.detailed)] : []);
  const navigate = (title: string, n: number) => discordButton(prefix + 'forum:' + n, title);
  const buttons = pageButtons(page.index, page.more, navigate);
  buttons.push(navigate('Refresh', page.index), discordButton(prefix + 'resume', 'Private Inbox'));
  return { content: lines.join('\n'), embeds: [], components: buttonRows(links, answers, buttons), allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds };
}

function pageNumber(input: PanelInput, prefix: string) {
  if (input.isChatInputCommand())
    return input.options.getSubcommand() === 'inbox' && input.options.getString('view') === 'forum' ? 0 : undefined;
  if (!input.customId.startsWith(prefix + 'forum:')) return undefined;
  const value = input.customId.slice(prefix.length + 'forum:'.length);
  return input.isButton() && input.message.flags.has(MessageFlags.Ephemeral) && /^\d{1,9}$/.test(value) ? Number(value) : -1;
}

function location(input: PanelInput, board: BoardService | undefined, forum: string | undefined, store: Store) {
  const guild = input.guildId;
  const channel = input.channelId;
  if (!guild || !channel || !board || board.tasks.forum !== forum) return undefined;
  const exclude = (id: string) => !!store.byChannel(id) || !!board.inThread(id);
  return { board, guild, channel, exclude };
}

export async function interactInbox(input: PanelInput, board: BoardService | undefined, forum: string | undefined, store: Store) {
  const owner = input.user.id;
  const prefix = 'dx:inbox:' + forum + ':' + owner + ':';
  const page = pageNumber(input, prefix);
  const answer = answerControl(input, prefix);
  if (page === undefined && !answer) return interactDecisions(input, board?.decisions, forum);
  const site = location(input, board, forum, store);
  if (!site || page === -1) {
    await input.reply({ content: unavailable, flags: MessageFlags.Ephemeral });
    return;
  }
  const reader = { ...site, owner, prefix };
  if (answer) return interactAnswer(input, reader, answer);
  await deferPanel(input);
  let response: InteractionEditReplyOptions;
  try {
    response = panel(await loadQuestions(input, reader), reader, page ?? 0);
  } catch {
    response = { content: unavailable, embeds: [], components: [], allowedMentions: { parse: [] } };
  }
  await input.editReply(response);
}
