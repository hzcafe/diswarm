import type { ReplyReplay } from './board-task-recovery.js';
import { observedReply, matchesNativeRevision, type DiscordEdit } from './board-reply-revision.js';
import type { Database } from 'bun:sqlite';
import type { MessageView } from '@vercel/board';
import { nativeAttachment } from './board-recovered-files.js';
import { isDeepStrictEqual } from 'node:util';
import { acceptedReplyEntry, type JournalChange } from './board-managed-history.js';
import { discordObservationMatches, type ReplyHistory } from './board-managed-replies.js';
import type { Task, TaskBoard } from './board.js';

export function latestDiscordEdit(
  db: Database, forum: string, ticket: string, { target, before }: { target: string; before?: number }
) {
  const row = db.query<{ native_cursor: number | null; files: string }, [string, string, string, number | null]>(
    `SELECT native_cursor,json_extract(command,'$.files') AS files FROM board_managed_requests
     WHERE forum=?1 AND ticket=?2 AND json_extract(command,'$.action')='discord-edit' AND json_extract(command,'$.target')=?3
     AND CASE WHEN ?4 IS NULL THEN response IS NOT NULL ELSE native_cursor<?4 END
     ORDER BY native_cursor DESC LIMIT 1`
  ).get(forum, ticket, target, before ?? null);
  return { revision: row?.native_cursor ?? Number(target), files: row?.files };
}

type Observed = NonNullable<ReturnType<typeof observedReply>>;

function keepsEvidence(c: DiscordEdit, prior: Observed, files: Array<DiscordEdit['files'][number]['artifact']>) {
  if (c.replacesFiles) return !files.some((file) => file.discordId && !c.source.attachmentIds?.includes(file.discordId));
  return isDeepStrictEqual(prior.files, files) &&
    (prior.attachmentIds === undefined || isDeepStrictEqual(prior.attachmentIds, c.source.attachmentIds));
}

function isLaterEdit(c: DiscordEdit, prior: Observed) {
  const editedAt = c.source.editedAt;
  return prior.replyTo === c.source.replyTo && typeof editedAt === 'number' && Number.isSafeInteger(editedAt) && prior.editedAt < editedAt;
}

export interface EditAuthor { actor: string; task: Task; previous: ReturnType<TaskBoard['source']> }
export interface EditEvidence { row: JournalChange; message: MessageView; forum: string }

export function discordEditFact(c: DiscordEdit, { actor, task, previous }: EditAuthor, { row, message, forum }: EditEvidence) {
  const prior = observedReply(c, actor, task, previous);
  const files = c.files.map((f) => f.artifact);
  if (!prior || !isLaterEdit(c, prior) || !keepsEvidence(c, prior, files) || !matchesNativeRevision(c, { actor, row, message, forum }))
    {throw new Error('The native edit differs from the recorded Discord author, revision or evidence.');}
  return {
    type: 'message.edited' as const,
    text: c.text,
    source: c.source,
    ...(files.length ? { files } : {}),
    ...(c.notices.length ? { notices: c.notices } : {})
  };
}

export function recoveredDiscordEdit(replay: ReplyReplay, c: DiscordEdit, receipt: ReplyHistory) {
  const { store, board, task, actor, copies, row, message: m, add } = replay;
  const { forum } = board;
  if (
    !copies.matchesIncoming(task.id, m.id, c) ||
    !discordObservationMatches(receipt.request, receipt.digest, task.id, c.source)
  )
    {throw new Error('The native edit is outside its original Discord post.');}
  const latest = latestDiscordEdit(store.db, forum, receipt.ticket, { target: m.id, before: row.idx });
  if (c.revision !== latest.revision) throw new Error('The previous native message revision changed.');
  const fact = discordEditFact(c, { actor, task, previous: board.source(c.source.channel, c.source.message) }, { row, message: m, forum });
  const seq = add(fact);
  if (seq !== acceptedReplyEntry(receipt.response)) throw new Error('The Discord edit lost its accepted history cursor.');
  if (c.replacesFiles) {
    copies.unlinkFiles(m.id);
    for (const file of c.files) {
      const saved = copies.restoreUpload(actor, row.created_at, nativeAttachment(file));
      if (saved?.digest !== file.artifact.hash)
        {throw new Error('The revised Discord evidence differs from the verified native upload.');}
    }
    copies.linkFiles(
      { task: task.id, message: m.id, entry: seq },
      m.attachments,
      c.files.map((f) => f.artifact.discordId)
    );
  }
  copies.revise(m.id, seq);
  board.activity.posted(task, { entry: c.original, seq, actor, text: c.text, edit: true });
  return seq;
}
