import type { MessageView } from '@vercel/board';
import { matchesFields } from './validation.js';
import { boardAuthor } from './board-authority.js';
import type { BoardEntry } from './board.js';
import { journalPayload, type JournalChange } from './board-managed-history.js';
import { nativeAttachment, type ManagedFile } from './board-recovered-files.js';
import { sha256Json } from './digest.js';

type ReplyRevision = {
  id: string;
  root: string;
  target: string;
  revision: number;
  previous: number;
  files: ManagedFile[];
};
export type ReplySelection = { task: string; channel: string; boundary: string; entry: number };
export type AuthorCorrection = ReplyRevision & {
  action: 'correct-reply';
  selection: ReplySelection;
  text: string | null;
  message: string;
};
export type DiscordEdit = ReplyRevision & {
  action: 'discord-edit';
  replacesFiles?: true;
  original: number;
  boundary: string;
  source: NonNullable<BoardEntry['source']>;
  text: string;
  notices: string[];
};
type Revision = AuthorCorrection | DiscordEdit;
export const revisionObservation = (actor: string, command: Revision) => sha256Json([actor, command]);

export const editBody = (c: DiscordEdit) => {
  const body = [c.text, ...c.notices].filter(Boolean).join('\n');
  return c.replacesFiles && !body.trim() ? '' : body;
};

export function matchesNativeRevision(
  command: Revision, actor: string, row: JournalChange, message: MessageView | undefined, forum: string
) {
  const payload = journalPayload(row);
  const text = command.action === 'discord-edit' ? editBody(command) : command.text;
  const deleted = text === null;
  const by = boardAuthor(actor);
  const attachments = deleted ? [] : command.files.map(nativeAttachment);
  if (
    !message ||
    row.event_type !== (deleted ? 'message.deleted' : 'message.edited') ||
    row.idx <= command.revision ||
    !message.noSync || payload.from || String(payload.id) !== command.target ||
    !matchesFields(payload, { thread: message.thread, by }) ||
    !matchesFields(message, {
      revision: row.idx, deleted, by, id: command.target, re: command.root,
      channel: 'tasks/' + forum, text: text ?? '', attachments
    })
  ) return false;
  if (deleted) return true;
  if (payload.text !== text || !message.editedAt || Date.parse(message.editedAt) !== row.created_at) return false;
  if (command.action === 'discord-edit' && !command.replacesFiles)
    return payload.attachments === undefined && payload.discordObservation === undefined;
  return matchesFields(payload, { attachments, discordObservation: revisionObservation(actor, command) });
}
