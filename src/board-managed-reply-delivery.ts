import { verifyCorrectionCopy, type CorrectionCopy } from './board-author-correction.js';
import type { ManagedCommand } from './board-managed-writer.js';
import { retainBoardFile } from './artifacts.js';
import { confirmedFiles } from './board-publication.js';
import type { ManagedUploads } from './board-managed-uploads.js';
import type { Store } from './store.js';
import type { ArtifactConfig } from './config.js';
import type { Delivery } from './types.js';

export type ReplySender = (
  channel: string,
  payload: Delivery,
  retry: boolean,
  message: string | null
) => Promise<{ id: string; complete: boolean }>;

type PendingReply = CorrectionCopy & { attempts: number };
export interface ReplyOutbox { store: Store; forum: string; limits: ArtifactConfig }
interface ReplyTicket { ticket: string; uploads: ManagedUploads }

function claimNext({ store, forum }: ReplyOutbox, ticket: string) {
  const next = store.db
    .query<PendingReply, [string, string, number]>(
      `SELECT r.* FROM board_managed_replies r WHERE r.forum=? AND r.ticket=? AND r.delivered=0 AND r.retry_at<=?
           AND NOT EXISTS (SELECT 1 FROM board_managed_cards c WHERE c.forum=r.forum AND c.ticket=r.ticket AND c.id=r.id AND c.message IS NULL)
           ORDER BY r.entry LIMIT 1`
    )
    .get(forum, ticket, Date.now());
  if (!next) return undefined;
  store.db
    .query(
      'UPDATE board_managed_replies SET attempts=attempts+1,retry_at=?+MIN(300000,1000*(1<<MIN(attempts,9))) WHERE forum=? AND ticket=? AND entry=?'
    )
    .run(Date.now(), forum, ticket, next.entry);
  return next;
}

function replyRequest({ store, forum }: ReplyOutbox, ticket: string, next: PendingReply, payload: Delivery) {
  const record = store.db
    .query<
      { actor: string; command: string },
      string[]
    >('SELECT actor,command FROM board_managed_requests WHERE forum=? AND ticket=? AND event=? AND response IS NOT NULL')
    .get(forum, ticket, next.event);
  if (!record) throw new Error('Missing native reply request.');
  const command: ManagedCommand = JSON.parse(record.command);
  if (command.action === 'correct-reply') verifyCorrectionCopy(store, { forum, ticket }, next, false);
  else if (command.action !== 'post' || payload.boardTask?.contributor?.correction)
    {throw new Error('The delivery differs from its native reply request.');}
  return { actor: record.actor, command };
}

async function stageEvidence(
  outbox: ReplyOutbox,
  ctx: ReplyTicket,
  request: ReturnType<typeof replyRequest> & { next: PendingReply },
  payload: Delivery
) {
  const { store, forum, limits } = outbox;
  const { command, next } = request;
  for (const a of payload.artifacts ?? []) {
    if (!limits.enabled || a.size > Math.min(limits.maxFileBytes, limits.maxTotalBytes))
      {throw new Error('Current Discord file sharing settings do not permit this evidence.');}
    if (store.artifactBlob(a.hash)) continue;
    const source = command.files.find((f) => f.artifact.hash === a.hash);
    if (!source) throw new Error('Missing native attachment binding.');
    const file = await ctx.uploads.read(request.actor, source.native, a, 'Native attachment differs from the pending delivery.');
    const pin = 'board-entry:' + forum + ':' + next.entry;
    retainBoardFile(store, { id: pin + ':' + a.hash, delivery: pin, file: { ...a, data: file.bytes }, limits });
  }
}

function checkReceipt(next: PendingReply, sent: { id: string }) {
  if (
    !/^\d{1,20}$/.test(sent.id) ||
    BigInt(sent.id) <= BigInt(next.boundary) ||
    (next.message && sent.id !== next.message)
  )
    {throw new Error('Invalid Discord evidence receipt.');}
}

export async function deliverPendingReply(outbox: ReplyOutbox, ctx: ReplyTicket, send: ReplySender) {
  const { store, forum } = outbox;
  const next = claimNext(outbox, ctx.ticket);
  if (!next) return undefined;
  const key = [forum, ctx.ticket, next.entry] as const;
  const payload: Delivery = JSON.parse(next.payload);
  const request = replyRequest(outbox, ctx.ticket, next, payload);
  await stageEvidence(outbox, ctx, { ...request, next }, payload);
  const sent = await send(next.post, payload, next.attempts > 0, next.message);
  checkReceipt(next, sent);
  const files = sent.complete ? confirmedFiles(store, next.post, sent.id, payload) : undefined;
  const complete = !!files;
  store.db
    .transaction(() => {
      if (files && request.command.action === 'correct-reply')
        {store.db
          .query('UPDATE board_managed_corrections SET files=? WHERE forum=? AND ticket=? AND entry=?')
          .run(JSON.stringify(files), ...key);}
      store.db
        .query('UPDATE board_managed_replies SET message=?,delivered=? WHERE forum=? AND ticket=? AND entry=?')
        .run(sent.id, complete ? 1 : 0, ...key);
    })
    .immediate();
  if (!complete) throw new Error('The Discord evidence is awaiting confirmed attachments.');
  return true;
}
