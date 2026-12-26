import { sha256Hex, sha256Json } from './digest.js';
import type { ManagedFile } from './board-recovered-files.js';
import { isDeepStrictEqual } from 'node:util';
import type { MessageView } from '@vercel/board';
import { matchesNativeRevision, type AuthorCorrection, type ReplySelection } from './board-reply-revision.js';
import { confirmedFiles } from './board-publication.js';
import type { BoardFact, Task } from './board.js';
import { replyTip } from './board-reply-tip.js';
import { historyPartition, type JournalChange } from './board-managed-history.js';
import { z } from 'zod';
import { matchesFields } from './validation.js';
import type { ManagedReply } from './board-managed-replies.js';
import type { DiscussionCopy } from './board-task-discussion.js';
import { authorDelivery } from './board-author-delivery.js';
import { outboxDelivery, type Store } from './store.js';
import { sameNamedFile, sameArtifactFile, type Delivery } from './types.js';

export type { ReplySelection } from './board-reply-revision.js';
export class RetryCorrection extends Error {}
export class UnavailableReply extends Error {
  constructor() {
    super('This reply is unavailable for correction.');
  }
}
export const invalidCorrection = () => new Error('The author correction differs from its original reply, revision or evidence.');
const invalid = invalidCorrection;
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
export const parseCorrectionCopy = (value: unknown) => correctionCopy.safeParse(value).data;
/** The managed ledger a correction belongs to. */
export interface CorrectionLedger { forum: string; ticket: string }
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
export function verifyCorrectionCopy(store: Store, { forum, ticket }: CorrectionLedger, copy: CorrectionCopy, delivered: boolean) {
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
export function originalDelivery(store: Store, { forum, ticket }: CorrectionLedger, selection: ReplySelection, member: string) {
  const raw =
    outboxDelivery(store.db, 'board-entry:' + forum + ':' + selection.entry, selection.channel) ??
    store.db
      .query<
        CopyRow,
        Array<string | number>
      >(`SELECT payload,message,delivered FROM board_managed_replies WHERE forum=? AND ticket=? AND entry=? AND id=? AND post=? AND boundary=?`)
      .get(forum, ticket, selection.entry, selection.task, selection.channel, selection.boundary);
  if (!raw?.payload) return undefined;
  const delivery: Delivery = JSON.parse(raw.payload);
  return authorDelivery(delivery, forum, selection, member) ? { row: raw, delivery } : undefined;
}

export function matchesSelection(task: Task, selection: ReplySelection) {
  return matchesFields(task, { id: selection.task, channel: selection.channel, recordAfter: selection.boundary });
}

interface BindingContext { ticket: string; nativeOrigin: string; copies: readonly DiscussionCopy[] }
export interface BindingTarget { task: Task; selection: ReplySelection; actor: string }
type OriginalCopy = NonNullable<ReturnType<typeof originalDelivery>>;
interface Binding extends BindingTarget {
  store: Store; forum: string; ctx: BindingContext; copy: OriginalCopy; message: string;
}
interface Origin { files: ManagedFile[]; target: string; initial: number }

function stagedMatches(staged: DiscussionCopy, { row, delivery }: OriginalCopy, frozen: ReturnType<typeof replyTip>) {
  const sent = staged.delivery;
  return sent?.revision === row.revision && sent?.generation === row.generation &&
    frozen.revision === staged.revision && frozen.removed === !!staged.withdrawn &&
    sha256Hex(frozen.text) === staged.textSha256 && (delivery.boardTask.replyTo ?? null) === staged.replyTo;
}

function stagedOrigin({ store, forum, task, selection, copy, message }: Binding, staged: DiscussionCopy): Origin {
  const frozen = replyTip(store.db, forum, task, { selected: selection.entry });
  const settled = settledFiles(store, selection.channel, message, copy.delivery);
  if (!stagedMatches(staged, copy, frozen)) throw invalid();
  const files = staged.files.map((f, i) => {
    const artifact = copy.delivery.artifacts?.[i];
    if (
      !artifact ||
      !sameArtifactFile(artifact, f) ||
      !settled.some((u) => u.id === f.discordId && sameNamedFile(u, f))
    )
      {throw invalid();}
    return { native: f.native, type: f.type, artifact };
  });
  return { files, target: staged.native, initial: staged.revision };
}

function managedRequest({ store, forum, ctx, task, selection, actor, copy }: Binding) {
  const managed = copy.delivery.boardTask.managedReply;
  if (!managed) throw new UnavailableReply();
  const row = store.db
    .query<{ command: string; native_cursor: number }, Array<string | number>>(
      `SELECT r.command,r.native_cursor FROM board_managed_requests r JOIN board_events e ON e.forum=? AND e.root=? AND e.seq=? AND e.actor=r.actor
       AND json_extract(e.fact,'$.nativeEvent')=r.event AND json_extract(e.fact,'$.nativePosition')=r.native_cursor
       WHERE r.forum=? AND r.ticket=? AND r.actor=? AND r.event=? AND json_extract(r.command,'$.action')='post' AND json_extract(r.response,'$.seq')=e.seq`
    )
    .get(historyPartition(forum, ctx.ticket), task.id, selection.entry, forum, ctx.ticket, actor, managed.marker);
  if (
    !row ||
    !matchesFields(managed, { origin: ctx.nativeOrigin, marker: copy.delivery.boardTask.contributor.marker,
      native: String(row.native_cursor), recordAfter: selection.boundary })
  )
    {throw new UnavailableReply();}
  const command: ManagedReply = JSON.parse(row.command);
  return { managed, command };
}

function managedOrigin(binding: Binding): Origin {
  const { selection } = binding;
  const { managed, command: c } = managedRequest(binding);
  if (
    c.incoming ||
    !c.after ||
    c.scope ||
    !matchesFields(c, { key: managed.marker, id: selection.task, channel: selection.channel, boundary: selection.boundary })
  )
    {throw new UnavailableReply();}
  return { files: c.files, target: managed.native, initial: selection.entry };
}

function priorCorrection({ store, forum, ctx: { ticket }, selection, actor, message }: Binding, revision: number, target: string) {
  const prior = store.db
    .query<CorrectionCopy & { delivered: number; native_cursor: number; command: string }, Array<number | string>>(
      `SELECT p.*,r.native_cursor,r.command FROM board_managed_replies p JOIN board_managed_requests r ON r.forum=p.forum AND r.ticket=p.ticket AND r.event=p.event
    WHERE p.forum=? AND p.ticket=? AND p.entry=? AND p.post=? AND p.boundary=? AND p.id=? AND r.actor=? AND json_extract(r.command,'$.action')='correct-reply'`
    )
    .get(forum, ticket, revision, selection.channel, selection.boundary, selection.task, actor);
  if (!prior || prior.message !== message || !prior.payload || JSON.parse(prior.command).target !== target)
    {throw invalid();}
  verifyCorrectionCopy(store, { forum, ticket }, prior, !!prior.delivered);
  const revised: Delivery = JSON.parse(prior.payload);
  if (
    !authorDelivery(revised, forum, selection, actor.slice(8)) ||
    revised.boardTask.contributor.correction?.ticket !== ticket
  )
    {throw invalid();}
  return { before: revised, revision: prior.native_cursor, delivered: prior.delivered };
}

export function authorBinding(store: Store, forum: string, ctx: BindingContext, { task, selection, actor }: BindingTarget) {
  if (
    !/^discord:\d{1,20}$/.test(actor) ||
    !matchesSelection(task, selection)
  )
    {throw new UnavailableReply();}
  const copy = originalDelivery(store, { forum, ticket: ctx.ticket }, selection, actor.slice(8));
  if (!copy) throw new UnavailableReply();
  if (!copy.row.delivered || !copy.row.message)
    {throw new RetryCorrection('Wait for Discord to confirm the previous version of this reply.');}
  const message = copy.row.message;
  const binding: Binding = { store, forum, ctx, task, selection, actor, copy, message };
  const staged = ctx.copies.find(c => matchesFields(c, {
    direction: 'outgoing', task: selection.task, entry: selection.entry, post: selection.channel,
    message, boundary: selection.boundary, actor
  }));
  return latestCopy(binding, staged ? stagedOrigin(binding, staged) : managedOrigin(binding));
}

function latestCopy(binding: Binding, { files, target, initial }: Origin) {
  const { store, forum, ctx, task, selection, actor, copy, message } = binding;
  const tip = replyTip(store.db, forum, task, { partition: historyPartition(forum, ctx.ticket), selected: selection.entry });
  if (tip.actor !== actor || tip.entry !== selection.entry) throw new UnavailableReply();
  const { before, revision, delivered } = tip.revision === initial
    ? { before: copy.delivery, revision: Number(target), delivered: copy.row.delivered }
    : priorCorrection(binding, tip.revision, target);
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

export interface NativeCorrection { actor: string; row: JournalChange; message: MessageView; forum: string; before: Delivery }
export function verifiedCorrection(command: AuthorCorrection, { actor, row, message, forum, before }: NativeCorrection) {
  if (
    !authorDelivery(before, forum, command.selection, actor.slice(8)) ||
    command.id !== command.selection.task ||
    !isDeepStrictEqual(before.artifacts ?? [], command.files.map(file => file.artifact)) ||
    !matchesNativeRevision(command, { actor, row, message, forum })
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
