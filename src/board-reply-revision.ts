import type { MessageView } from '@vercel/board';
import { matchesFields, wireValue } from './validation.js';
import { boardAuthor } from './board-authority.js';
import { z } from 'zod';
import { boardEntrySource, type Task, type TaskBoard } from './board.js';
import { journalPayload, type JournalChange } from './board-managed-history.js';
import { nativeAttachment, storedManagedFiles } from './board-recovered-files.js';
import { sha256Json } from './digest.js';

const replySelection = z.object({ task: z.string(), channel: z.string(), boundary: z.string(), entry: z.number() });
export type ReplySelection = z.output<typeof replySelection>;
const replyRevision = z.object({
  id: z.string(), root: z.string(), target: z.string(), revision: z.number(), previous: z.number()
});
export const authorCorrection = replyRevision.extend({
  action: z.literal('correct-reply'), files: storedManagedFiles, selection: replySelection, text: z.string().nullable(), message: z.string()
});
export type AuthorCorrection = z.output<typeof authorCorrection>;
const incomingRevision = replyRevision.extend({
  original: z.number(), boundary: z.string(), source: boardEntrySource
});
export const discordRemoval = wireValue(incomingRevision.extend({
  action: z.literal('discord-remove'), source: boardEntrySource.pick({ channel: true, message: true }),
  thread: z.string(), author: z.string()
}));
export type DiscordRemoval = z.output<typeof discordRemoval>;
export const discordEdit = incomingRevision.extend({
  action: z.literal('discord-edit'), replacesFiles: z.literal(true).optional(),
  files: storedManagedFiles, text: z.string(), notices: z.array(z.string())
});
export type DiscordEdit = z.output<typeof discordEdit>;
export function observedReply(
  command: DiscordEdit | DiscordRemoval, actor: string, task: Task, prior: ReturnType<TaskBoard['source']>
) {
  return /^discord:\d{1,20}$/.test(actor) && prior && prior.type !== 'message.deleted' &&
    matchesFields(prior, { actor, task: command.id, seq: command.previous }) &&
    matchesFields(task, { id: command.id, channel: command.source.channel, recordAfter: command.boundary }) &&
    BigInt(command.source.message) > BigInt(command.boundary) ? prior : undefined;
}

export type Revision = AuthorCorrection | DiscordEdit;
export const revisionObservation = (actor: string, command: Revision) => sha256Json([actor, command]);

const editBody = (c: DiscordEdit) => {
  const body = [c.text, ...c.notices].filter(Boolean).join('\n');
  return c.replacesFiles && !body.trim() ? '' : body;
};

export function nativeRevision(actor: string, command: Revision) {
  const { revision } = command;
  if (command.text === null) return { action: 'delete', body: { revision } } as const;
  const text = command.action === 'discord-edit' ? editBody(command) : command.text;
  const discordEvidence = command.action === 'correct-reply' || command.replacesFiles
    ? { attachments: command.files.map(file => file.native), observation: revisionObservation(actor, command) }
    : undefined;
  return { action: 'edit', body: { revision, text, discordEvidence } } as const;
}

export type NativeRevisionEvidence = {
  actor: string; row: JournalChange; message: MessageView | undefined; forum: string;
};
type RevisionShape = {
  command: Revision; row: JournalChange; message: MessageView; forum: string;
  by: MessageView['by']; deleted: boolean; text: string; attachments: Array<ReturnType<typeof nativeAttachment>>;
};

function matchesJournalRow({ command, row, message, by, deleted }: RevisionShape) {
  const payload = journalPayload(row);
  return row.event_type === (deleted ? 'message.deleted' : 'message.edited') &&
    row.idx > command.revision &&
    message.noSync && !payload.from && String(payload.id) === command.target &&
    matchesFields(payload, { thread: message.thread, by });
}

function matchesMessage({ command, row, message, forum, by, deleted, text, attachments }: RevisionShape) {
  return matchesFields(message, {
    revision: row.idx, deleted, by, id: command.target, re: command.root,
    channel: 'tasks/' + forum, text: deleted ? '' : text, attachments
  });
}

export function matchesNativeRevision(command: Revision, { actor, row, message, forum }: NativeRevisionEvidence) {
  if (!message) return false;
  const { action, body } = nativeRevision(actor, command);
  const deleted = action === 'delete';
  const text = body.text ?? '';
  const attachments = deleted ? [] : command.files.map(nativeAttachment);
  const shape = { command, row, message, forum, by: boardAuthor(actor), deleted, text, attachments };
  if (!matchesJournalRow(shape) || !matchesMessage(shape)) return false;
  return deleted || matchesEdit(shape, body.discordEvidence);
}

function matchesEdit({ row, message, text, attachments }: RevisionShape, evidence?: { observation: string }) {
  return !!message.editedAt && Date.parse(message.editedAt) === row.created_at &&
    matchesFields(journalPayload(row), {
      text,
      attachments: evidence && attachments,
      discordObservation: evidence?.observation
    });
}
