import type { ReplyReplay } from './board-task-recovery.js';
import { sha256Json } from './digest.js';
import type { Database } from 'bun:sqlite';
import { taskLog } from './board-journal.js';
import { refreshRecoveredCopy } from './board-recovered-files.js';
import { isDeepStrictEqual } from 'node:util';
import type { AuthorCorrection } from './board-reply-revision.js';
import type { Task } from './board.js';
import { replyTip } from './board-reply-tip.js';
import { acceptedReplyEntry } from './board-managed-history.js';
import { matchesFields } from './validation.js';
import type { ReplyHistory } from './board-managed-replies.js';
import { revisedDelivery } from './board-author-delivery.js';
import {
  correctionInput,
  invalidCorrection as invalid,
  matchesSelection,
  parseCorrectionCopy,
  settledFiles,
  verifiedCorrection,
  verifyCorrectionCopy,
  type CorrectionCopy
} from './board-author-correction.js';
import { sameNamedFile } from './types.js';

interface Recovery {
  replay: ReplyReplay;
  command: AuthorCorrection;
  receipt: ReplyHistory;
  delivery: CorrectionCopy;
  key: string;
}

function recoveredCopy({ replay: { store, board, copies, task, message }, command: { selection, message: sent }, key }: Recovery) {
  return store.db
    .query<{ revision: number; payload: string }, Array<string | number>>(
      `SELECT c.revision,b.payload FROM board_native_discussion_copies c JOIN outbox b ON b.key=? AND b.channel=c.channel AND b.message=c.message
    WHERE c.forum=? AND c.authority=? AND c.native=? AND c.task=? AND c.entry=? AND c.channel=? AND c.boundary=? AND c.message=? AND c.direction='outgoing' AND b.pending=0 AND b.partial=0 AND b.blocked=0 AND b.failure IS NULL`
    )
    .get(key, board.forum, copies.origin, message.id, task.id, selection.entry, selection.channel, selection.boundary, sent);
}

function previousRevision(journal: Database, { row, message }: ReplyReplay) {
  const found = journal
    .query<
      { n: number | null },
      Array<string | number>
    >("SELECT MAX(idx) AS n FROM a2_events WHERE session_id=? AND idx<? AND event_type IN ('message.edited','message.deleted') AND json_extract(payload,'$.id')=CAST(? AS INTEGER)")
    .get(taskLog, row.idx, message.id);
  return found?.n ?? Number(message.id);
}

function recoveryMatches({ replay, command, receipt, delivery }: Recovery, copy: { revision: number }, previous: number) {
  const { store, board, task, actor } = replay;
  const { selection } = command;
  const prior = replyTip(store.db, board.forum, task, { selected: selection.entry });
  return copy.revision === command.previous &&
    command.revision === previous &&
    !prior.removed && matchesFields(prior, { actor, entry: selection.entry, revision: command.previous }) &&
    matchesSelection(task, selection) &&
    matchesFields(delivery, { id: task.id, post: selection.channel, boundary: selection.boundary, message: command.message }) &&
    delivery.entry === acceptedReplyEntry(receipt.response) &&
    receipt.digest === sha256Json(correctionInput(selection, command.previous, command.text));
}

function restoreFiles({ store, board, copies, actor, task, message, row }: ReplyReplay, command: AuthorCorrection) {
  for (const { native, type, artifact } of command.files) {
    const file = store.db
      .query<{ bytes: Uint8Array }, Array<string | number>>(
        `SELECT b.bytes FROM board_native_files b JOIN board_native_file_links l ON l.forum=b.forum AND l.authority=b.authority AND l.id=b.id
      WHERE b.forum=? AND b.authority=? AND b.id=? AND b.type=? AND b.name=? AND b.size=? AND b.sha256=? AND b.owner=? AND l.message=? AND l.task=? AND l.live=1`
      )
      .get(board.forum, copies.origin, native, type, artifact.name, artifact.size, artifact.hash, actor, message.id, task.id);
    if (!file) throw invalid();
    if (command.text !== null)
      {store.db
        .query('INSERT OR IGNORE INTO artifact_blobs(hash,content,touchedAt) VALUES(?,?,?)')
        .run(artifact.hash, file.bytes, row.created_at);}
  }
}

function applyRecovery(recovery: Recovery, { fact, before }: ReturnType<typeof verifiedCorrection>) {
  const { replay: { store, add }, command, receipt: { ticket }, delivery, key } = recovery;
  const { selection } = command;
  const files = settledFiles(store, selection.channel, command.message, before);
  const payload = revisedDelivery(before, {
    entry: delivery.entry, message: command.message, previous: command.previous, previousFiles: files, text: command.text, ticket
  });
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(payload)), JSON.parse(delivery.payload))) throw invalid();
  const settled = settledFiles(store, selection.channel, command.message, payload);
  const seq = add(fact);
  if (seq !== delivery.entry) throw invalid();
  store.revise(key, revisedDelivery(before, { entry: seq, message: command.message, previous: command.previous, previousFiles: files, text: command.text }));
  store.db.query('UPDATE outbox SET pending=0 WHERE key=?').run(key);
  store.setMeta('attachments:' + selection.channel + ':' + command.message, JSON.stringify(settled));
  return { seq, settled };
}

function relink({ replay, command }: Recovery, task: Task, { seq, settled }: ReturnType<typeof applyRecovery>) {
  const { store, board, copies, actor, message } = replay;
  const { selection } = command;
  copies.revise(message.id, seq);
  if (command.text === null) {
    refreshRecoveredCopy(store.db, board.forum, { channel: selection.channel, message: command.message, remaining: [] });
    board.activity.removed(task.id, selection.entry);
    return;
  }
  copies.linkFiles(
    { task: task.id, message: message.id, entry: seq },
    message.attachments,
    command.files.map(
      (artifact) => settled.find((u) => sameNamedFile(u, artifact.artifact))?.id
    )
  );
  board.activity.posted(task, { entry: selection.entry, seq, actor, text: command.text, edit: true });
}

export function recoverAuthorCorrection(
  replay: ReplyReplay,
  command: AuthorCorrection, receipt: ReplyHistory, journal: Database
) {
  const { store, board, task, actor, row, message } = replay;
  const { forum } = board; const { ticket } = receipt;
  const delivery = parseCorrectionCopy(receipt);
  if (!delivery || !receipt.delivered || receipt.native_cursor !== row.idx) throw invalid();
  verifyCorrectionCopy(store, { forum, ticket }, delivery, true);
  const recovery: Recovery = { replay, command, receipt, delivery, key: 'board-entry:' + forum + ':' + command.selection.entry };
  const copy = recoveredCopy(recovery);
  const previous = previousRevision(journal, replay);
  if (!copy || !recoveryMatches(recovery, copy, previous)) throw invalid();
  const verified = verifiedCorrection(command, { actor, row, message, forum, before: JSON.parse(copy.payload) });
  restoreFiles(replay, command);
  relink(recovery, task, applyRecovery(recovery, verified));
}
