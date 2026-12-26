import { sha256Hex, sha256Json } from './digest.js';
import type { RecordView } from './forum-agent.js';
import { attachmentVersion, type ForumMessage } from './forum-api.js';
import { replyTo } from './forum-task.js';
import { maxNoteBytes } from './note-text.js';

export const isNote = (text: string) => /^!notes(?:\s|$)/.test(text.trimStart());
export const noteHeader = (digest: string) => '!notes\n-# notes.md · SHA-256 ' + digest;

function fileNote(message: ForumMessage) {
  const [file] = message.attachments;
  const hash = message.content.slice(-64);
  if (!message.author.bot || message.content !== noteHeader(hash) || !/^[a-f0-9]{64}$/.test(hash)) return undefined;
  if (message.attachments.length !== 1 || !file || file.filename !== 'notes.md' ||
      !Number.isSafeInteger(file.size) || file.size < 1 || file.size > maxNoteBytes) return undefined;
  return { digest: hash, bytes: file.size };
}

function describe(message: ForumMessage) {
  if (message.webhook_id || message.edited_timestamp || message.components.length) return undefined;
  if (message.attachments.length) return fileNote(message);
  if (message.content !== '!notes' && !message.content.startsWith('!notes\n')) return undefined;
  if (message.author.bot && message.content !== '!notes') return undefined;
  const text = message.content.slice(7);
  return { digest: sha256Hex(text), bytes: Buffer.byteLength(text) };
}

export type NoteEntry = {
  version: string; author: string; digest: string; bytes: number; base: string; message: ForumMessage; fingerprint: string;
};

function start({ thread, messages, accepted, task }: RecordView) {
  const opening = messages.find(m => accepted.has(m.id));
  if (!opening || task.state === 'discussion' || messages[0]?.webhook_id) throw new Error('Open a forum task to read public notes.');
  return { opening, messages, thread };
}

function edit(message: ForumMessage, log: ReturnType<typeof start>, known: Set<string>) {
  if (!isNote(message.content)) return undefined;
  const parent = replyTo(message, log.thread);
  if (!parent || !known.has(parent)) return undefined;
  if (parent === log.opening.id && message.author.id !== log.thread.owner_id) return undefined;
  const info = describe(message);
  return info && { ...info, base: parent === log.opening.id ? '0' : parent, author: message.author.id };
}

export function noteLog(view: RecordView) {
  const log = start(view);
  const { opening, messages, thread } = log;
  const revisions: NoteEntry[] = [];
  const conflicts = [];
  const known = new Set([opening.id]);
  let fingerprint = attachmentVersion(opening);
  for (const message of messages) {
    const info = edit(message, log, known);
    const previous = revisions.at(-1);
    if (!info || previous?.digest === info.digest) continue;
    if (previous && previous.version !== info.base) {
      conflicts.push({ ...info, message: message.id, current: previous.version });
      continue;
    }
    fingerprint = sha256Json([fingerprint, attachmentVersion(message)]);
    revisions.push({ ...info, version: message.id, message, fingerprint });
    known.add(message.id);
  }
  return { opening: opening.id, revisions, conflicts, latest: revisions.at(-1), thread };
}

export function notesVersion(view: RecordView) {
  if (view.task.state === 'discussion' || view.messages[0]?.webhook_id || !view.messages.some(m => isNote(m.content))) return {};
  const current = noteLog(view).latest;
  return current ? { notesVersion: current.version } : {};
}
