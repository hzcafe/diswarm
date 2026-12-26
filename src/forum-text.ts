import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { RecordView } from './forum-agent.js';
import type { ForumMessage } from './forum-api.js';
import { isNote } from './forum-note-log.js';
import { draftBrief } from './forum-create.js';
import { pickupGuidance } from './forum-guidance.js';
import { taskHistory } from './forum-discussion.js';
import { readQuestion } from './forum-question.js';
import { compareIds, controlText, inboxReply, textLimit } from './forum-task.js';

export { textLimit };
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

function discussionControl(view: RecordView, message: ForumMessage) {
  if (!view.accepted.has(message.id)) return false;
  const text = message.content.trim();
  const body = /^!(?:ask|block)\s+([\s\S]+)$/.exec(text)?.[1];
  if (body) {
    readQuestion(view, body);
    return true;
  }
  return /^!(task|needs|clarify|reject|handoff)(?:\s|$)/.test(text);
}

export function discussion(view: RecordView, reviewer = view.task.review?.reviewer) {
  const { thread, task } = view;
  const authors = new Set([thread.owner_id, task.holder]);
  const review = task.review;
  const guidance = new Set(pickupGuidance(view).map(note => note.id));
  return taskHistory(view).filter(m => {
    if (m.webhook_id || isNote(m.content)) return false;
    if (guidance.has(m.id)) return true;
    if (controlText(m.content)) return discussionControl(view, m);
    // Before submission the author saw the original reviewer's files and comments.
    const peer = review?.originalReviewer && compareIds(m.id,review.message)<0 ? review.originalReviewer : reviewer;
    return authors.has(m.author.id) || m.author.id===peer;
  });
}

function inboxMessage({ thread,task,accepted }:RecordView, message:ForumMessage) {
  const creator = thread.owner_id;
  return accepted.has(message.id) && message.author.id === task.inboxBot && message.author.id !== creator &&
    message.content.trimStart().startsWith(inboxReply(task.inboxFor ?? creator, ''));
}

export function taskMessage(view: RecordView, message: ForumMessage) {
  const note = view.guidance?.find(g => g.id === message.id);
  if (note) return { id:note.id, author:message.author.id, text:note.text, operatorGuidance:{ member:note.member, via:message.author.id } };
  const { task, thread } = view;
  const entry = { id: message.id, author: message.author.id, text: draftBrief(message) ?? message.content };
  const creator = thread.owner_id;
  const member = task.inboxFor;
  if (!inboxMessage(view,message)) return entry;
  if (member) {return { ...entry, memberClarification: {
    member, creator, authorizedInboxBot: entry.author, question: message.message_reference?.message_id
  } };}
  return { ...entry, creatorClarification: {
    creator, authorizedInboxBot: entry.author, question: message.message_reference?.message_id
  } };
}
