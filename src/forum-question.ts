import { z } from 'zod';
import { sha256Json } from './digest.js';
import type { RecordView } from './forum-agent.js';
import { attachmentVersion, messageVersion, type ForumMessage } from './forum-api.js';
import { taskHistory } from './forum-discussion.js';
import { discordId, inboxReply } from './forum-task.js';

export const questionSchema = z.strictObject({
  question: z.string().trim().min(1), options: z.array(z.string()).optional(), multiple: z.boolean().optional(),
  sources: z.array(z.string()).optional()
});
type Request = z.infer<typeof questionSchema>;
const marker = '\n\n**Inbox · ';
const single = 'Choose one**';
const many = 'Choose any**';
const sourceHeader = 'Evidence**';
const stale = 'The question evidence is unavailable or has changed. Check the original post.';

export function validChoices(input: string[]) {
  const labels = input.map(value => value.trim());
  return labels.length >= 2 && labels.length <= 12 && new Set(labels).size === labels.length &&
    labels.every(label => label.length > 0 && label.length <= 100 && !/[\x00-\x1f\x7f\u2028\u2029]/.test(label));
}

function choices(input: string[], multiple: boolean) {
  if (!input.length && !multiple) return [];
  if (!validChoices(input))
    {throw new Error('Supply 2–12 distinct single-line options of up to 100 characters.');}
  return input.map(value => value.trim());
}

function evidence(view: RecordView, ids: string[]) {
  if (ids.length > 3 || new Set(ids).size !== ids.length) throw new Error('Select up to three different messages in this post.');
  const history = ids.length ? taskHistory(view) : [];
  return ids.map(discordId).map(id => {
    const source = history.find(message => message.id === id);
    if (!source || source.webhook_id || source.channel_id !== view.thread.id) throw new Error(stale);
    return source;
  });
}

function links(view: RecordView) {
  return '<https://discord.com/channels/' + view.thread.guild_id + '/' + view.thread.id + '/';
}

// The original bot can go offline before anyone opens the Inbox.
function version(messages: ForumMessage[]) {
  const versions = messages.map(m => [attachmentVersion(m), m.author.bot, m.message_reference]);
  return '-# Evidence version `' + sha256Json(versions) + '`';
}

export function questionText(view: RecordView, input: Request) {
  const options = choices(input.options ?? [], !!input.multiple);
  const refs = evidence(view, input.sources ?? []);
  const question = input.question.trim();
  if (!question || question.includes(marker)) throw new Error('Supply a question without Inbox headings.');
  const parts = [question];
  if (options.length) parts.push([input.multiple ? many : single, ...options.map(label => '- ' + label)].join('\n'));
  if (refs.length) parts.push([sourceHeader, ...refs.map(m => links(view) + m.id + '>'), version(refs)].join('\n'));
  return parts.join(marker);
}

function readSources(view: RecordView, lines: string[]) {
  const prefix = links(view);
  const signature = lines.pop();
  const ids = lines.map(line => {
    if (!line.startsWith(prefix) || !line.endsWith('>')) throw new Error(stale);
    return line.slice(prefix.length, -1);
  });
  const refs = evidence(view, ids);
  if (!refs.length || version(refs) !== signature) throw new Error(stale);
  return refs;
}

export function readQuestion(view: RecordView, text = view.task.question) {
  const [question, ...groups] = text?.split(marker) ?? [];
  if (!question) throw new Error(stale);
  let options: string[] = []; let refs: ForumMessage[] = [];
  let multiple = false;
  for (const group of groups) {
    const [title, ...lines] = group.split('\n');
    if (title === sourceHeader) refs = readSources(view, lines);
    else {
      multiple = title === many;
      options = choices(lines.map(line => line.slice(2)), multiple);
    }
  }
  const ids = refs.map(m => m.id);
  if (groups.length && questionText(view, { question, options, multiple, sources: ids }) !== text) throw new Error(stale);
  return { question, options, multiple, sources: refs, detailed: !!groups.length };
}

export type Question = ReturnType<typeof readQuestion>;

export function pickAnswer({ options, multiple }: Question, values: string[]) {
  const selected = options.filter((_, i) => values.includes(String(i)));
  if (!selected.length || selected.length !== values.length || (!multiple && selected.length > 1))
    {throw new Error('Invalid option selection.');}
  return selected.length === 1 ? selected[0] ?? '' : selected.map(label => '- ' + label).join('\n');
}

function origin(view: RecordView, text: string) {
  try {
    const { question, options, multiple, sources } = readQuestion(view, text);
    return { question, options, multiple, sources: sources.map(m => ({ id: m.id, author: m.author.id, version: messageVersion(m) })) };
  } catch {
    return { unavailable: true as const };
  }
}

export function decisions(view: RecordView) {
  const { messages, accepted, thread, task } = view;
  const controls = messages.filter(m => accepted.has(m.id));
  const replies = new Map(controls.filter(m => /^!clarify\s/.test(m.content.trimStart())).map(m => [m.message_reference?.message_id, m]));
  const items = controls.flatMap(m => {
    const match = /^!(?:ask|block)\s+([\s\S]+)$/.exec(m.content.trim());
    if (!match?.[1]) return [];
    const reply = replies.get(m.id);
    const prefix = reply?.author.id === thread.owner_id ? '!clarify' : inboxReply(task.inboxFor ?? thread.owner_id, '');
    const answer = reply && { id: reply.id, author: reply.author.id, creator: thread.owner_id,
      ...task.inboxFor && { member: task.inboxFor }, text: reply.content.trimStart().slice(prefix.length).trim() };
    return [{ id: m.id, author: m.author.id, pending: task.questionId === m.id, answer, ...origin(view, match[1]) }];
  });
  return items.length ? { decisions: items } : {};
}
