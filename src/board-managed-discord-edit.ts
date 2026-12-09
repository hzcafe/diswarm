import type { ReplyReplay } from './board-task-recovery.js';
import { matchesNativeRevision, type DiscordEdit } from './board-reply-revision.js';
import type { MessageView } from '@vercel/board';
import {
  linkRecoveredFiles,
  matchesRecoveredIncoming,
  nativeAttachment,
  restoreReplyUpload,
  reviseRecoveredCopy,
  unlinkRecoveredFiles
} from './board-recovered-files.js';
import { isDeepStrictEqual } from 'node:util';
import { acceptedReplyEntry, type JournalChange } from './board-managed-history.js';
import { discordObservationMatches } from './board-managed-replies.js';
import type { Task, TaskBoard } from './board.js';

export function discordEditFact(
  c: DiscordEdit,
  actor: string,
  task: Task,
  prior: ReturnType<TaskBoard['source']>,
  row: JournalChange,
  m: MessageView,
  forum: string
) {
  const files = c.files.map((f) => f.artifact);
  if (
    !/^discord:\d{1,20}$/.test(actor) ||
    !prior ||
    prior.actor !== actor ||
    prior.task !== task.id ||
    prior.type === 'message.deleted' ||
    prior.seq !== c.previous ||
    prior.replyTo !== c.source.replyTo ||
    !Number.isSafeInteger(c.source.editedAt) ||
    prior.editedAt >= c.source.editedAt! ||
    (c.replacesFiles
      ? files.some((file) => file.discordId && !c.source.attachmentIds?.includes(file.discordId))
      : !isDeepStrictEqual(prior.files, files) ||
        (prior.attachmentIds !== undefined && !isDeepStrictEqual(prior.attachmentIds, c.source.attachmentIds))) ||
    task.id !== c.id ||
    task.channel !== c.source.channel ||
    task.recordAfter !== c.boundary ||
    BigInt(c.source.message) <= BigInt(c.boundary) ||
    !matchesNativeRevision(c, actor, row, m, forum)
  )
    throw new Error('The native edit differs from the recorded Discord author, revision or evidence.');
  return {
    type: 'message.edited' as const,
    text: c.text,
    source: c.source,
    ...(files.length ? { files } : {}),
    ...(c.notices.length ? { notices: c.notices } : {})
  };
}

export function recoveredDiscordEdit(replay: ReplyReplay, ticket: string) {
  const { store, board, task, actor, origin, row, message: m, add } = replay;
  const { forum } = board;
  const receipt = store.db
    .query<
      { actor: string; request: string; digest: string; command: string; response: string },
      string[]
    >("SELECT actor,request,digest,command,response FROM board_managed_requests WHERE forum=? AND ticket=? AND event=? AND json_extract(command,'$.action')='discord-edit'")
    .get(forum, ticket, row.event_id);
  if (!receipt || receipt.actor !== actor) throw new Error('The native edit is missing its Discord observation.');
  const c: DiscordEdit = JSON.parse(receipt.command);
  if (
    !matchesRecoveredIncoming(store.db, forum, origin, task.id, m.id, c) ||
    !discordObservationMatches(receipt.request, receipt.digest, task.id, c.source)
  )
    throw new Error('The native edit is outside its original Discord post.');
  const priorRevision =
    store.db
      .query<
        { n: number | null },
        [string, string, string, number]
      >("SELECT MAX(native_cursor) AS n FROM board_managed_requests WHERE forum=? AND ticket=? AND json_extract(command,'$.action')='discord-edit' AND json_extract(command,'$.target')=? AND native_cursor<?")
      .get(forum, ticket, m.id, row.idx)!.n ?? Number(m.id);
  if (c.revision !== priorRevision) throw new Error('The previous native message revision changed.');
  const fact = discordEditFact(c, actor, task, board.source(c.source.channel, c.source.message), row, m, forum);
  const seq = add(fact);
  if (seq !== acceptedReplyEntry(receipt.response)) throw new Error('The Discord edit lost its accepted history cursor.');
  if (c.replacesFiles) {
    unlinkRecoveredFiles(store.db, forum, origin, m.id);
    for (const file of c.files) {
      const saved = restoreReplyUpload(replay, nativeAttachment(file));
      if (!saved || saved.sha256 !== file.artifact.hash)
        throw new Error('The revised Discord evidence differs from the verified native upload.');
    }
    linkRecoveredFiles(
      store.db,
      forum,
      origin,
      task.id,
      m.id,
      seq,
      m.attachments,
      c.files.map((f) => f.artifact.discordId)
    );
  }
  reviseRecoveredCopy(store.db, forum, origin, m.id, seq);
  board.activity.posted(task, c.original, seq, actor, c.text, true);
  return seq;
}
