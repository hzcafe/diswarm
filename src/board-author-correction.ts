import type { ReplyReplay } from './board-task-recovery.js';
import { sha256Hex, sha256Json } from './digest.js';
import type { Database } from 'bun:sqlite';
import { taskLog } from './board-journal.js';
import { refreshRecoveredCopy, type ManagedFile } from './board-recovered-files.js';
import { isDeepStrictEqual } from 'node:util';
import type { MessageView } from '@vercel/board';
import { matchesNativeRevision, type AuthorCorrection, type ReplySelection } from './board-reply-revision.js';
import { confirmedFiles } from './board-publication.js';
import type { BoardFact, Task } from './board.js';
import { replyTip } from './board-reply-tip.js';
import { acceptedReplyEntry, historyPartition, type JournalChange } from './board-managed-history.js';
import { z } from 'zod';
import { matchesFields } from './validation.js';
import type { ManagedReply, ReplyHistory } from './board-managed-replies.js';
import type { DiscussionCopy } from './board-task-discussion.js';
import { authorDelivery, revisedDelivery } from './board-author-delivery.js';
import { outboxDelivery, type Store } from './store.js';
import { sameNamedFile, sameArtifactFile, type Delivery } from './types.js';

export type { ReplySelection } from './board-reply-revision.js';
export class RetryCorrection extends Error {}
export class UnavailableReply extends Error {
  constructor() {
    super('This reply is unavailable for correction.');
  }
}
const invalid = () => new Error('The author correction differs from its original reply, revision or evidence.');
export function checkCorrectionText(text: string | null, files: readonly unknown[] | undefined) {
  if (text !== null && (text.length > 4000 || (!text.trim() && !files?.length)))
    {throw new Error('Supply a reply of up to 4000 characters.');}
}
export function correctionInput(selection: ReplySelection, revision: number, text: string | null) {
  return {
    action: 'correct-reply' as const,
    task: selection.task,
    channel: selection.channel,
    boundary: selection.boundary,
    entry: selection.entry,
    revision,
    text
  };
}
const correctionCopy = z.object({
  entry: z.number(), id: z.string(), event: z.string(), post: z.string(),
  boundary: z.string(), payload: z.string(), message: z.string().nullable()
});
export type CorrectionCopy = z.output<typeof correctionCopy>;
export function correctionCopyDigest(forum: string, ticket: string, copy: CorrectionCopy) {
  return sha256Json([
    forum,
    ticket,
    copy.entry,
    copy.id,
    copy.event,
    copy.post,
    copy.boundary,
    copy.message,
    JSON.parse(copy.payload)
  ]);
}
export function verifyCorrectionCopy(
  store: Store,
  forum: string,
  ticket: string,
  copy: CorrectionCopy,
  delivered: boolean
) {
  const proof = store.db
    .query<
      { digest: string; files: string | null },
      Array<number | string>
    >('SELECT digest,files FROM board_managed_corrections WHERE forum=? AND ticket=? AND entry=?')
    .get(forum, ticket, copy.entry);
  if (!copy.message || !proof || proof.digest !== correctionCopyDigest(forum, ticket, copy)) throw invalid();
  if (
    delivered &&
    (!proof.files ||
      !isDeepStrictEqual(
        JSON.parse(proof.files),
        settledFiles(store, copy.post, copy.message, JSON.parse(copy.payload))
      ))
  )
    {throw invalid();}
}
type CopyRow = {
  payload: string | null;
  message: string | null;
  delivered: number;
  revision?: number;
  generation?: number;
};
export function originalDelivery(
  store: Store,
  forum: string,
  ticket: string,
  selection: ReplySelection,
  member: string
) {
  const raw =
    outboxDelivery(store.db, 'board-entry:' + forum + ':' + selection.entry, selection.channel) ??
    store.db
      .query<
        CopyRow,
        Array<string | number>
      >(`SELECT payload,message,delivered FROM board_managed_replies WHERE forum=? AND ticket=? AND entry=? AND id=? AND post=? AND boundary=?`)
      .get(forum, ticket, selection.entry, selection.task, selection.channel, selection.boundary);
  if (!raw?.payload) return;
  const delivery: Delivery = JSON.parse(raw.payload);
  if (authorDelivery(delivery, forum, selection, member)) return { row: raw, delivery };
}

function matchesSelection(task: Task, selection: ReplySelection) {
  return matchesFields(task, { id: selection.task, channel: selection.channel, recordAfter: selection.boundary });
}
export function authorBinding(
  store: Store,
  forum: string,
  { ticket, nativeOrigin: origin, copies }: { ticket: string; nativeOrigin: string; copies: readonly DiscussionCopy[] },
  task: Task,
  selection: ReplySelection,
  actor: string
) {
  if (
    !/^discord:\d{1,20}$/.test(actor) ||
    !matchesSelection(task, selection)
  )
    {throw new UnavailableReply();}
  const copy = originalDelivery(store, forum, ticket, selection, actor.slice(8));
  if (!copy) throw new UnavailableReply();
  if (!copy.row.delivered || !copy.row.message)
    {throw new RetryCorrection('Wait for Discord to confirm the previous version of this reply.');}
  const message = copy.row.message;
  const staged = copies.find(c => matchesFields(c, {
    direction: 'outgoing', task: selection.task, entry: selection.entry, post: selection.channel,
    message, boundary: selection.boundary, actor
  }));
  let files: ManagedFile[]; let target: string; let initial: number;
  if (staged) {
    const frozen = replyTip(store.db, forum, task, forum, selection.entry);
    const settled = settledFiles(store, selection.channel, message, copy.delivery);
    if (
      staged.delivery?.revision !== copy.row.revision ||
      staged.delivery?.generation !== copy.row.generation ||
      frozen.revision !== staged.revision ||
      frozen.removed !== !!staged.withdrawn ||
      sha256Hex(frozen.text) !== staged.textSha256 ||
      (copy.delivery.boardTask.replyTo ?? null) !== staged.replyTo
    )
      {throw invalid();}
    target = staged.native;
    initial = staged.revision;
    files = staged.files.map((f, i) => {
      const artifact = copy.delivery.artifacts?.[i];
      if (
        !artifact ||
        !sameArtifactFile(artifact, f) ||
        !settled.some((u) => u.id === f.discordId && sameNamedFile(u, f))
      )
        {throw invalid();}
      return { native: f.native, type: f.type, artifact };
    });
  } else {
    const managed = copy.delivery.boardTask.managedReply;
    const row =
      managed &&
      store.db
        .query<{ command: string; native_cursor: number }, Array<string | number>>(
          `SELECT r.command,r.native_cursor FROM board_managed_requests r JOIN board_events e ON e.forum=? AND e.root=? AND e.seq=? AND e.actor=r.actor
           AND json_extract(e.fact,'$.nativeEvent')=r.event AND json_extract(e.fact,'$.nativePosition')=r.native_cursor
           WHERE r.forum=? AND r.ticket=? AND r.actor=? AND r.event=? AND json_extract(r.command,'$.action')='post' AND json_extract(r.response,'$.seq')=e.seq`
        )
        .get(historyPartition(forum, ticket), task.id, selection.entry, forum, ticket, actor, managed.marker);
    if (
      !managed ||
      !row ||
      !matchesFields(managed, { origin, marker: copy.delivery.boardTask.contributor.marker,
        native: String(row.native_cursor), recordAfter: selection.boundary })
    )
      {throw new UnavailableReply();}
    const c: ManagedReply = JSON.parse(row.command);
    if (
      c.incoming ||
      !c.after ||
      c.scope ||
      !matchesFields(c, { key: managed.marker, id: selection.task, channel: selection.channel, boundary: selection.boundary })
    )
      {throw new UnavailableReply();}
    files = c.files;
    target = managed.native;
    initial = selection.entry;
  }
  const tip = replyTip(store.db, forum, task, historyPartition(forum, ticket), selection.entry);
  if (tip.actor !== actor || tip.entry !== selection.entry) throw new UnavailableReply();
  let before = copy.delivery;
    let revision = Number(target);
    let delivered = copy.row.delivered;
  if (tip.revision !== initial) {
    const prior = store.db
      .query<CorrectionCopy & { delivered: number; native_cursor: number; command: string }, Array<number | string>>(
        `SELECT p.*,r.native_cursor,r.command FROM board_managed_replies p JOIN board_managed_requests r ON r.forum=p.forum AND r.ticket=p.ticket AND r.event=p.event
      WHERE p.forum=? AND p.ticket=? AND p.entry=? AND p.post=? AND p.boundary=? AND p.id=? AND r.actor=? AND json_extract(r.command,'$.action')='correct-reply'`
      )
      .get(forum, ticket, tip.revision, selection.channel, selection.boundary, selection.task, actor);
    if (!prior || prior.message !== message || !prior.payload || JSON.parse(prior.command).target !== target)
      {throw invalid();}
    verifyCorrectionCopy(store, forum, ticket, prior, !!prior.delivered);
    const revised: Delivery = JSON.parse(prior.payload);
    revision = prior.native_cursor;
    delivered = prior.delivered;
    if (
      !authorDelivery(revised, forum, selection, actor.slice(8)) ||
      revised.boardTask.contributor.correction?.ticket !== ticket
    )
      {throw invalid();}
    before = revised;
  }
  if (
    !tip.removed &&
    !isDeepStrictEqual(
      before.artifacts ?? [],
      files.map((f) => f.artifact)
    )
  )
    {throw invalid();}
  return { before, message, files, revision, target, tip, delivered };
}

export function verifiedCorrection(
  command: AuthorCorrection,
  actor: string,
  row: JournalChange,
  message: MessageView,
  forum: string,
  before: Delivery
) {
  if (
    !authorDelivery(before, forum, command.selection, actor.slice(8)) ||
    command.id !== command.selection.task ||
    !isDeepStrictEqual(before.artifacts ?? [], command.files.map(file => file.artifact)) ||
    !matchesNativeRevision(command, actor, row, message, forum)
  )
    {throw invalid();}
  const fact: BoardFact = command.text === null
    ? { type: 'message.deleted', revises: command.selection.entry }
    : {
        type: 'message.edited',
        revises: command.selection.entry,
        text: command.text,
        ...(before.artifacts ? { files: before.artifacts } : {}),
        ...(before.boardTask.replyTo ? { replyTo: before.boardTask.replyTo } : {})
      };
  return { fact, before };
}
export function settledFiles(store: Store, channel: string, message: string, before: Delivery) {
  const files = confirmedFiles(store, channel, message, before);
  if (!files) throw new RetryCorrection('Wait for Discord to confirm the previous version of this reply.');
  return files;
}

export function recoverAuthorCorrection(
  { store, board, task, actor, copies, row, message, add }: ReplyReplay,
  command: AuthorCorrection, receipt: ReplyHistory, journal: Database
) {
  const { forum } = board; const { selection } = command; const { ticket } = receipt;
  const delivery = correctionCopy.safeParse(receipt).data;
  if (!delivery || !receipt.delivered || receipt.native_cursor !== row.idx) throw invalid();
  verifyCorrectionCopy(store, forum, ticket, delivery, true);
  const key = 'board-entry:' + forum + ':' + selection.entry;
  const copy = store.db
    .query<{ revision: number; payload: string }, Array<string | number>>(
      `SELECT c.revision,b.payload FROM board_native_discussion_copies c JOIN outbox b ON b.key=? AND b.channel=c.channel AND b.message=c.message
    WHERE c.forum=? AND c.authority=? AND c.native=? AND c.task=? AND c.entry=? AND c.channel=? AND c.boundary=? AND c.message=? AND c.direction='outgoing' AND b.pending=0 AND b.partial=0 AND b.blocked=0 AND b.failure IS NULL`
    )
    .get(
      key,
      forum,
      copies.origin,
      message.id,
      task.id,
      selection.entry,
      selection.channel,
      selection.boundary,
      command.message
    );
  const prior = replyTip(store.db, forum, task, forum, selection.entry);
  const previous =
    journal
      .query<
        { n: number | null },
        Array<string | number>
      >("SELECT MAX(idx) AS n FROM a2_events WHERE session_id=? AND idx<? AND event_type IN ('message.edited','message.deleted') AND json_extract(payload,'$.id')=CAST(? AS INTEGER)")
      .get(taskLog, row.idx, message.id)!.n ?? Number(message.id);
  if (
    !copy ||
    copy.revision !== command.previous ||
    command.revision !== previous ||
    prior.removed || !matchesFields(prior, { actor, entry: selection.entry, revision: command.previous }) ||
    !matchesSelection(task, selection) ||
    !matchesFields(delivery, { id: task.id, post: selection.channel, boundary: selection.boundary, message: command.message }) ||
    delivery.entry !== acceptedReplyEntry(receipt.response) ||
    receipt.digest !==
      sha256Json(correctionInput(selection, command.previous, command.text))
  )
    {throw invalid();}
  const { fact, before } = verifiedCorrection(command, actor, row, message, forum, JSON.parse(copy.payload));
  for (const { native, type, artifact } of command.files) {
    const file = store.db
      .query<{ bytes: Uint8Array }, Array<string | number>>(
        `SELECT b.bytes FROM board_native_files b JOIN board_native_file_links l ON l.forum=b.forum AND l.authority=b.authority AND l.id=b.id
      WHERE b.forum=? AND b.authority=? AND b.id=? AND b.type=? AND b.name=? AND b.size=? AND b.sha256=? AND b.owner=? AND l.message=? AND l.task=? AND l.live=1`
      )
      .get(forum, copies.origin, native, type, artifact.name, artifact.size, artifact.hash, actor, message.id, task.id);
    if (!file) throw invalid();
    if (command.text !== null)
      {store.db
        .query('INSERT OR IGNORE INTO artifact_blobs(hash,content,touchedAt) VALUES(?,?,?)')
        .run(artifact.hash, file.bytes, row.created_at);}
  }
  const files = settledFiles(store, selection.channel, command.message, before);
  const payload = revisedDelivery(
    before,
    delivery.entry,
    command.message,
    command.previous,
    files,
    command.text,
    ticket
  );
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(payload)), JSON.parse(delivery.payload))) throw invalid();
  const settled = settledFiles(store, selection.channel, command.message, payload);
  const seq = add(fact);
  if (seq !== delivery.entry) throw invalid();
  store.revise(key, revisedDelivery(before, seq, command.message, command.previous, files, command.text));
  store.db.query('UPDATE outbox SET pending=0 WHERE key=?').run(key);
  store.setMeta('attachments:' + selection.channel + ':' + command.message, JSON.stringify(settled));
  copies.revise(message.id, seq);
  if (command.text === null) {
    refreshRecoveredCopy(store.db, forum, selection.channel, command.message, []);
    board.activity.removed(task.id, selection.entry);
  } else {
    copies.linkFiles(
      task.id,
      message.id,
      seq,
      message.attachments,
      command.files.map(
        (artifact) => settled.find((u) => sameNamedFile(u, artifact.artifact))?.id
      )
    );
    board.activity.posted(task, selection.entry, seq, actor, command.text, true);
  }
}
