import { matchesFields } from './validation.js';
import type { ReplyReplay } from './board-task-recovery.js';
import { artifactKind } from './artifacts.js';
import { confirmedFiles } from './board-publication.js';
import { isDeepStrictEqual } from 'node:util';
import { boardPrincipal } from './board-authority.js';
import { nativeAttachment } from './board-recovered-files.js';
import { acceptedReplyEntry } from './board-managed-history.js';
import {
  checkReplyGrant, discordObservationMatches, matchesReply, replyDelivery, replyFact, type ManagedReply, type ReplyHistory
} from './board-managed-replies.js';

const invalid = () =>
  new Error('The managed evidence differs from its native message, task grant or Discord receipt.');

function matchesReceipt({ task, actor, message: m }: ReplyReplay, c: ManagedReply, receipt: ReplyHistory) {
  const principal = boardPrincipal(actor);
  if (!receipt.delivered || !matchesFields(m.by, { actor: principal, principal }) || m.by.profile) return false;
  if (c.incoming && !discordObservationMatches(receipt.request, receipt.digest, task.id, c.incoming.source)) return false;
  return receipt.post === task.channel && receipt.boundary === (task.recordAfter ?? null) &&
    c.files.length === m.attachments.length && receipt.entry === acceptedReplyEntry(receipt.response);
}

function checkReplyParent({ store, board: { forum }, copies: { origin }, task, message: m }: ReplyReplay, c: ManagedReply) {
  if (!m.replyTo) return;
  const replyTo = c.incoming?.source.replyTo;
  if (
    !task.channel || !task.recordAfter || !replyTo ||
    !store.db
      .query(
        'SELECT 1 FROM board_native_discussion_copies WHERE forum=? AND authority=? AND native=? AND task=? AND channel=? AND boundary=? AND message=?'
      )
      .get(forum, origin, m.replyTo, task.id, task.channel, task.recordAfter, replyTo)
  )
    {throw invalid();}
}

type Binding = ManagedReply['files'][number];
const observedAttachment = (c: ManagedReply, discordId: string) => !!c.incoming?.source.attachmentIds?.includes(discordId);

function restoreFile(replay: ReplyReplay, c: ManagedReply, binding: Binding, attachment: ReplyReplay['message']['attachments'][number] | undefined) {
  if (!attachment || !matchesFields(attachment, nativeAttachment(binding))) throw invalid();
  const saved = replay.copies.restoreUpload(replay.actor, replay.row.created_at, attachment);
  if (!saved) throw invalid();
  const { discordId, name, size } = binding.artifact;
  if (discordId && !observedAttachment(c, discordId)) throw invalid();
  const kind = c.incoming ? 'file' as const : artifactKind(name, saved.bytes);
  const file = { ...(discordId ? { discordId } : {}), name, size, hash: saved.digest, kind };
  if (!isDeepStrictEqual(file, binding.artifact)) throw invalid();
  return file;
}

function restoreFiles(replay: ReplyReplay, c: ManagedReply) {
  return c.files.map((binding, i) => restoreFile(replay, c, binding, replay.message.attachments[i]));
}

// The Discord message a delivered reply landed on, when it lies after the task's recording boundary.
function deliveredMessage({ message }: ReplyHistory, boundary: string | undefined) {
  if (!boundary || !message || !/^\d{1,20}$/.test(message) || BigInt(message) <= BigInt(boundary)) return undefined;
  return message;
}

function checkUndelivered(c: ManagedReply, receipt: ReplyHistory) {
  if (receipt.message !== (c.incoming?.source.message ?? null) || receipt.payload) throw invalid();
}

function restoreReplyDelivery(replay: ReplyReplay, c: ManagedReply, receipt: ReplyHistory, seq: number) {
  const { store, board: { forum }, task, actor, copies: { origin }, message: m } = replay;
  const payload = replyDelivery({ forum, origin }, { actor, command: c, task }, { seq, native: m.id });
  if (!payload || !task.channel) {
    checkUndelivered(c, receipt);
    return;
  }
  const message = deliveredMessage(receipt, task.recordAfter);
  if (
    !message ||
    !isDeepStrictEqual(JSON.parse(JSON.stringify(payload)), JSON.parse(receipt.payload ?? 'null')) ||
    !confirmedFiles(store, task.channel, message, payload)
  )
    {throw invalid();}
  store.restoreDelivery('board-entry:' + forum + ':' + seq, task.channel, message, payload);
}

export function recoverManagedReply(
  replay: ReplyReplay, c: ManagedReply, receipt: ReplyHistory, previousCondition: () => NonNullable<ManagedReply['after']>
) {
  const { task, actor, row, message: m, add } = replay;
  if (!matchesReceipt(replay, c, receipt) || !matchesReply(c, task, { row, message: m })) throw invalid();
  checkReplyGrant(actor, task, c, row.created_at);
  if (c.after && !isDeepStrictEqual(c.after,previousCondition()))
    {throw new Error('The guarded reply no longer identifies the reviewed native message.');}
  checkReplyParent(replay, c);
  const files = restoreFiles(replay, c);
  const seq = add(replyFact(c, actor, files));
  if (seq !== receipt.entry) throw invalid();
  restoreReplyDelivery(replay, c, receipt, seq);
  if (receipt.message) {
    if (!task.channel || !task.recordAfter) throw invalid();
    replay.copies.record({
      native: m.id, task: task.id, entry: seq, revision: seq, post: task.channel,
      message: receipt.message, boundary: task.recordAfter, direction: c.incoming ? 'incoming' : 'outgoing'
    });
  }
  return seq;
}
