import type { Database } from 'bun:sqlite';
import { taskLog } from './board-task-stage.js';
import { refreshRecoveredCopy, linkRecoveredFiles } from './board-recovered-files.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { MessageView } from '@vercel/board';
import { boardPrincipal } from './board-authority.js';
import { confirmedFiles } from './board-publication.js';
import { withdrawnReplyText, type BoardFact, type TaskBoard, type Task } from './board.js';
import { replyTip } from './board-reply-tip.js';
import { historyPartition } from './board-managed-history.js';
import type { JournalChange } from './board-managed-create.js';
import type { ManagedReply } from './board-managed-replies.js';
import type { DiscussionCopy } from './board-task-discussion.js';
import { card } from './render.js';
import type { Store } from './store.js';
import type { Delivery, UploadedFile } from './types.js';

export type ReplySelection = { task: string; channel: string; boundary: string; entry: number };
export class RetryCorrection extends Error {}
export class UnavailableReply extends Error {
  constructor() {
    super('This reply is unavailable for correction.');
  }
}
const invalid = () => new Error('The author correction differs from its original reply, revision or evidence.');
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
export type AuthorCorrection = {
  action: 'correct-reply';
  id: string;
  root: string;
  target: string;
  revision: number;
  selection: ReplySelection;
  previous: number;
  text: string | null;
  message: string;
  files: ManagedReply['files'];
};
export const observation = (actor: string, command: AuthorCorrection) =>
  createHash('sha256')
    .update(JSON.stringify([actor, command]))
    .digest('hex');
export function authorDelivery(
  delivery: Delivery | undefined,
  forum: string,
  selection: ReplySelection,
  member: string
) {
  const task = delivery?.boardTask,
    author = task?.contributor;
  return !!(
    task &&
    task.id === selection.task &&
    task.forum === forum &&
    task.entry === selection.entry &&
    !task.assigned &&
    !task.publication &&
    !task.decision &&
    !task.plan &&
    author?.member === member &&
    author.recordAfter === selection.boundary &&
    author.marker &&
    delivery.card?.subtitle === 'discord:' + member &&
    delivery.card.footer
  );
}
export function revisedDelivery(
  before: Delivery,
  entry: number,
  message: string,
  previous: number,
  previousFiles: UploadedFile[],
  text: string | null,
  ticket?: string
): Delivery {
  const task = before.boardTask!,
    author = task.contributor!;
  return {
    ...card(
      text === null ? withdrawnReplyText : text || 'Attached evidence',
      { ...before.card!, footer: 'Board reply ' + task.entry + ' · Revision ' + entry + ' · ' + author.marker },
      'reply.txt'
    ),
    artifacts: text === null ? [] : before.artifacts,
    boardTask: {
      ...task,
      managedReply: undefined,
      contributor: {
        ...author,
        correction: {
          message,
          previous,
          previousFooter: before.card!.footer!,
          previousFiles,
          ...(ticket ? { ticket } : {})
        }
      }
    }
  };
}

export type CorrectionCopy = {
  entry: number;
  id: string;
  event: string;
  post: string;
  boundary: string;
  payload: string;
  message: string | null;
};
export function correctionCopyDigest(forum: string, ticket: string, copy: CorrectionCopy) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        forum,
        ticket,
        copy.entry,
        copy.id,
        copy.event,
        copy.post,
        copy.boundary,
        copy.message,
        JSON.parse(copy.payload)
      ])
    )
    .digest('hex');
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
      (number | string)[]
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
    throw invalid();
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
    store.db
      .query<
        CopyRow,
        [string, string]
      >('SELECT payload,message,revision,generation,(pending=0 AND partial=0 AND blocked=0 AND failure IS NULL) AS delivered FROM outbox WHERE key=? AND channel=?')
      .get('board-entry:' + forum + ':' + selection.entry, selection.channel) ??
    store.db
      .query<
        CopyRow,
        (string | number)[]
      >(`SELECT payload,message,delivered FROM board_managed_replies WHERE forum=? AND ticket=? AND entry=? AND id=? AND post=? AND boundary=?`)
      .get(forum, ticket, selection.entry, selection.task, selection.channel, selection.boundary);
  if (!raw?.payload) return;
  const delivery: Delivery = JSON.parse(raw.payload);
  if (authorDelivery(delivery, forum, selection, member)) return { row: raw, delivery };
}

export function authorBinding(
  store: Store,
  forum: string,
  ticket: string,
  origin: string,
  copies: readonly DiscussionCopy[],
  task: Task,
  selection: ReplySelection,
  actor: string
) {
  if (
    !/^discord:\d{1,20}$/.test(actor) ||
    task.id !== selection.task ||
    task.channel !== selection.channel ||
    task.recordAfter !== selection.boundary
  )
    throw new UnavailableReply();
  const copy = originalDelivery(store, forum, ticket, selection, actor.slice(8));
  if (!copy) throw new UnavailableReply();
  if (!copy.row.delivered || !copy.row.message)
    throw new RetryCorrection('Wait for Discord to confirm the previous version of this reply.');
  const message = copy.row.message;
  const staged = copies.find(
    (c) =>
      c.direction === 'outgoing' &&
      c.task === selection.task &&
      c.entry === selection.entry &&
      c.post === selection.channel &&
      c.message === message &&
      c.boundary === selection.boundary &&
      c.actor === actor
  );
  let files: ManagedReply['files'], target: string, initial: number;
  if (staged) {
    const frozen = replyTip(store.db, forum, task, forum, selection.entry);
    const settled = settledFiles(store, selection.channel, message, copy.delivery);
    if (
      staged.delivery?.revision !== copy.row.revision ||
      staged.delivery?.generation !== copy.row.generation ||
      frozen.revision !== staged.revision ||
      frozen.removed !== !!staged.withdrawn ||
      createHash('sha256').update(frozen.text).digest('hex') !== staged.textSha256 ||
      (copy.delivery.boardTask!.replyTo ?? null) !== staged.replyTo
    )
      throw invalid();
    target = staged.native;
    initial = staged.revision;
    files = staged.files.map((f, i) => {
      const artifact = copy.delivery.artifacts?.[i];
      if (
        !artifact ||
        artifact.name !== f.name ||
        artifact.kind !== f.kind ||
        artifact.size !== f.size ||
        artifact.hash !== f.hash ||
        !settled.some((u) => u.id === f.discordId && u.hash === f.hash && u.name === f.name)
      )
        throw invalid();
      return { native: f.native, type: f.type, artifact };
    });
  } else {
    const managed = copy.delivery.boardTask!.managedReply;
    const row =
      managed &&
      store.db
        .query<{ command: string; native_cursor: number }, (string | number)[]>(
          `SELECT r.command,r.native_cursor FROM board_managed_requests r JOIN board_events e ON e.forum=? AND e.root=? AND e.seq=? AND e.actor=r.actor
           AND json_extract(e.fact,'$.nativeEvent')=r.event AND json_extract(e.fact,'$.nativePosition')=r.native_cursor
           WHERE r.forum=? AND r.ticket=? AND r.actor=? AND r.event=? AND json_extract(r.command,'$.action')='post' AND json_extract(r.response,'$.seq')=e.seq`
        )
        .get(historyPartition(forum, ticket), task.id, selection.entry, forum, ticket, actor, managed.marker);
    if (
      !managed ||
      !row ||
      managed.origin !== origin ||
      managed.marker !== copy.delivery.boardTask!.contributor!.marker ||
      managed.native !== String(row.native_cursor) ||
      managed.recordAfter !== selection.boundary
    )
      throw new UnavailableReply();
    const c: ManagedReply = JSON.parse(row.command);
    if (
      c.key !== managed.marker ||
      c.incoming ||
      !c.after ||
      c.scope ||
      c.id !== selection.task ||
      c.channel !== selection.channel ||
      c.boundary !== selection.boundary
    )
      throw new UnavailableReply();
    files = c.files;
    target = managed.native;
    initial = selection.entry;
  }
  const tip = replyTip(store.db, forum, task, historyPartition(forum, ticket), selection.entry);
  if (tip.actor !== actor || tip.entry !== selection.entry) throw new UnavailableReply();
  let before = copy.delivery,
    revision = Number(target),
    delivered = copy.row.delivered;
  if (tip.revision !== initial) {
    const prior = store.db
      .query<CorrectionCopy & { delivered: number; native_cursor: number; command: string }, (number | string)[]>(
        `SELECT p.*,r.native_cursor,r.command FROM board_managed_replies p JOIN board_managed_requests r ON r.forum=p.forum AND r.ticket=p.ticket AND r.event=p.event
      WHERE p.forum=? AND p.ticket=? AND p.entry=? AND p.post=? AND p.boundary=? AND p.id=? AND r.actor=? AND json_extract(r.command,'$.action')='correct-reply'`
      )
      .get(forum, ticket, tip.revision, selection.channel, selection.boundary, selection.task, actor);
    if (!prior || prior.message !== message || !prior.payload || JSON.parse(prior.command).target !== target)
      throw invalid();
    verifyCorrectionCopy(store, forum, ticket, prior, !!prior.delivered);
    before = JSON.parse(prior.payload);
    revision = prior.native_cursor;
    delivered = prior.delivered;
    if (
      !authorDelivery(before, forum, selection, actor.slice(8)) ||
      before.boardTask!.contributor!.correction?.ticket !== ticket
    )
      throw invalid();
  }
  if (
    !tip.removed &&
    !isDeepStrictEqual(
      before.artifacts ?? [],
      files.map((f) => f.artifact)
    )
  )
    throw invalid();
  return { before, message, files, revision, target, tip, delivered };
}

export function correctionFact(
  command: AuthorCorrection,
  actor: string,
  row: JournalChange,
  message: MessageView,
  forum: string,
  before: Delivery
): BoardFact {
  const payload = JSON.parse(row.payload),
    by = { actor: boardPrincipal(actor), principal: boardPrincipal(actor), profile: null };
  const deleted = command.text === null,
    artifacts = command.files.map((file) => file.artifact);
  const attachments = command.files.map((file) => ({
    id: file.native,
    type: file.type,
    name: file.artifact.name,
    size: file.artifact.size
  }));
  if (
    !authorDelivery(before, forum, command.selection, actor.slice(8)) ||
    command.id !== command.selection.task ||
    !isDeepStrictEqual(before.artifacts ?? [], artifacts) ||
    !message ||
    row.event_type !== (deleted ? 'message.deleted' : 'message.edited') ||
    row.idx <= command.revision ||
    String(payload.id) !== command.target ||
    payload.thread !== message.thread ||
    !isDeepStrictEqual(payload.by, by) ||
    payload.from ||
    !isDeepStrictEqual(message.by, by) ||
    message.channel !== 'tasks/' + forum ||
    message.id !== command.target ||
    message.re !== command.root ||
    !message.noSync ||
    message.revision !== row.idx ||
    message.deleted !== deleted ||
    message.text !== (command.text ?? '') ||
    !isDeepStrictEqual(message.attachments, deleted ? [] : attachments) ||
    (!deleted &&
      (payload.text !== command.text ||
        !isDeepStrictEqual(payload.attachments, attachments) ||
        payload.discordObservation !== observation(actor, command) ||
        !message.editedAt ||
        Date.parse(message.editedAt) !== row.created_at))
  )
    throw invalid();
  return deleted
    ? { type: 'message.deleted', revises: command.selection.entry }
    : {
        type: 'message.edited',
        revises: command.selection.entry,
        text: command.text!,
        ...(before.artifacts ? { files: before.artifacts } : {}),
        ...(before.boardTask!.replyTo ? { replyTo: before.boardTask!.replyTo } : {})
      };
}
export function settledFiles(store: Store, channel: string, message: string, before: Delivery) {
  const files = confirmedFiles(store, channel, message, before);
  if (!files) throw new RetryCorrection('Wait for Discord to confirm the previous version of this reply.');
  return files;
}

export function recoverAuthorCorrection(
  store: Store,
  board: TaskBoard,
  journal: Database,
  forum: string,
  ticket: string,
  origin: string,
  task: Task,
  actor: string,
  row: JournalChange,
  message: MessageView,
  add: (fact: BoardFact) => number
) {
  const receipt = store.db
    .query<
      CorrectionCopy & {
        actor: string;
        digest: string;
        command: string;
        response: string;
        delivered: number;
        native_cursor: number;
      },
      string[]
    >(
      `SELECT p.*,r.actor,r.digest,r.command,r.response,r.native_cursor FROM board_managed_requests r JOIN board_managed_replies p ON p.forum=r.forum AND p.ticket=r.ticket AND p.event=r.event WHERE r.forum=? AND r.ticket=? AND r.event=? AND json_extract(r.command,'$.action')='correct-reply'`
    )
    .get(forum, ticket, row.event_id);
  if (!receipt || receipt.actor !== actor || !receipt.delivered || receipt.native_cursor !== row.idx) throw invalid();
  verifyCorrectionCopy(store, forum, ticket, receipt, true);
  const command: AuthorCorrection = JSON.parse(receipt.command),
    selection = command.selection;
  const key = 'board-entry:' + forum + ':' + selection.entry;
  const copy = store.db
    .query<{ revision: number; payload: string }, (string | number)[]>(
      `SELECT c.revision,b.payload FROM board_native_discussion_copies c JOIN outbox b ON b.key=? AND b.channel=c.channel AND b.message=c.message
    WHERE c.forum=? AND c.authority=? AND c.native=? AND c.task=? AND c.entry=? AND c.channel=? AND c.boundary=? AND c.message=? AND c.direction='outgoing' AND b.pending=0 AND b.partial=0 AND b.blocked=0 AND b.failure IS NULL`
    )
    .get(
      key,
      forum,
      origin,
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
        (string | number)[]
      >("SELECT MAX(idx) AS n FROM a2_events WHERE session_id=? AND idx<? AND event_type IN ('message.edited','message.deleted') AND json_extract(payload,'$.id')=CAST(? AS INTEGER)")
      .get(taskLog, row.idx, message.id)!.n ?? Number(message.id);
  if (
    !copy ||
    copy.revision !== command.previous ||
    command.revision !== previous ||
    prior.actor !== actor ||
    prior.removed ||
    prior.entry !== selection.entry ||
    prior.revision !== command.previous ||
    receipt.id !== task.id ||
    selection.task !== task.id ||
    task.channel !== selection.channel ||
    receipt.post !== selection.channel ||
    task.recordAfter !== selection.boundary ||
    receipt.boundary !== selection.boundary ||
    receipt.message !== command.message ||
    receipt.entry !== JSON.parse(receipt.response).seq ||
    receipt.digest !==
      createHash('sha256')
        .update(JSON.stringify(correctionInput(selection, command.previous, command.text)))
        .digest('hex')
  )
    throw invalid();
  const before: Delivery = JSON.parse(copy.payload);
  const fact = correctionFact(command, actor, row, message, forum, before);
  for (const { native, type, artifact } of command.files) {
    const file = store.db
      .query<{ bytes: Uint8Array }, (string | number)[]>(
        `SELECT b.bytes FROM board_native_files b JOIN board_native_file_links l ON l.forum=b.forum AND l.authority=b.authority AND l.id=b.id
      WHERE b.forum=? AND b.authority=? AND b.id=? AND b.type=? AND b.name=? AND b.size=? AND b.sha256=? AND b.owner=? AND l.message=? AND l.task=? AND l.live=1`
      )
      .get(forum, origin, native, type, artifact.name, artifact.size, artifact.hash, actor, message.id, task.id);
    if (!file) throw invalid();
    if (command.text !== null)
      store.db
        .query('INSERT OR IGNORE INTO artifact_blobs(hash,content,touchedAt) VALUES(?,?,?)')
        .run(artifact.hash, file.bytes, row.created_at);
  }
  const files = settledFiles(store, selection.channel, command.message, before);
  const payload = revisedDelivery(
    before,
    receipt.entry,
    command.message,
    command.previous,
    files,
    command.text,
    ticket
  );
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(payload)), JSON.parse(receipt.payload))) throw invalid();
  const settled = settledFiles(store, selection.channel, command.message, payload);
  const seq = add(fact);
  if (seq !== receipt.entry) throw invalid();
  store.revise(key, revisedDelivery(before, seq, command.message, command.previous, files, command.text));
  store.db.query('UPDATE outbox SET pending=0 WHERE key=?').run(key);
  store.setMeta('attachments:' + selection.channel + ':' + command.message, JSON.stringify(settled));
  store.db
    .query('UPDATE board_native_discussion_copies SET revision=? WHERE forum=? AND authority=? AND native=?')
    .run(seq, forum, origin, message.id);
  if (command.text === null) {
    refreshRecoveredCopy(store.db, forum, selection.channel, command.message, []);
    board.activity.removed(task.id, selection.entry);
  } else {
    linkRecoveredFiles(
      store.db,
      forum,
      origin,
      task.id,
      message.id,
      seq,
      message.attachments,
      command.files.map(
        (artifact) => settled.find((u) => u.hash === artifact.artifact.hash && u.name === artifact.artifact.name)?.id
      )
    );
    board.activity.posted(task, selection.entry, seq, actor, command.text, true);
  }
}
