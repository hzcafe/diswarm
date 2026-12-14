import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { RecordView } from './forum-agent.js';
import type { ForumMessage } from './forum-api.js';
import { controlText, inboxReply } from './forum-task.js';

export const textLimit = 65536;
const exec = promisify(execFile);

export async function gitBytes(cwd: string, args: string[], input?: string, maxBuffer = textLimit) {
  const task = exec('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never', '--literal-pathspecs', ...args], {
    cwd, encoding: 'buffer', maxBuffer,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
  });
  if (input !== undefined) task.child.stdin?.end(input);
  return (await task).stdout;
}

export function stagedDiff(cwd: string) {
  return gitBytes(cwd, ['diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', 'HEAD', '--']);
}

export function discussion({ thread, task, messages, accepted }: RecordView, reviewer = task.review?.reviewer) {
  const start = messages.findIndex(m => accepted.has(m.id));
  const authors = new Set([thread.owner_id, task.holder, reviewer]);
  return messages.slice(start).filter(m => {
    if (m.webhook_id) return false;
    if (!controlText(m.content)) return authors.has(m.author.id);
    // A new holder needs the question that gave meaning to the creator's reply.
    return accepted.has(m.id) && /^!(task|ask|clarify|block|reject|handoff)(?:\s|$)/.test(m.content.trimStart());
  });
}

export function taskMessage({ task, thread, accepted }: RecordView, message: ForumMessage) {
  const entry = { id: message.id, author: message.author.id, text: message.content };
  const creator = thread.owner_id;
  if (!accepted.has(message.id) || entry.author !== task.inboxBot || entry.author === creator ||
      !entry.text.trimStart().startsWith(inboxReply(creator, ''))) return entry;
  return { ...entry, creatorClarification: {
    creator, authorizedInboxBot: entry.author, question: message.message_reference?.message_id
  } };
}

export function textHistory(view: RecordView, reviewer?: string) {
  return discussion(view, reviewer).map(m => {
    if (m.attachments.length || m.components.length || m.embeds.length) throw Error('Review non-text discussion with checkout.');
    return taskMessage(view, m);
  });
}
