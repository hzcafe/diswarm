import { z } from 'zod';
import { authorCorrection, discordEdit } from './board-reply-revision.js';
import { checked, matchesFields, wireValue } from './validation.js';
import type { ReplyReplay } from './board-task-recovery.js';
import { sha256Hex, sha256Json } from './digest.js';
import type { ManagedCommand } from './board-managed-writer.js';
import { verifyCorrectionCopy, type CorrectionCopy } from './board-author-correction.js';
import { replyTip } from './board-reply-tip.js';
import { taskLog } from './board-journal.js';
import type { Database } from 'bun:sqlite';
import { artifactKind, retainBoardFile } from './artifacts.js';
import { confirmedFiles } from './board-publication.js';
import { managedUploadTables, type ManagedUploads } from './board-managed-uploads.js';
import { isDeepStrictEqual } from 'node:util';
import type { MessageView } from '@vercel/board';
import type { Store } from './store.js';
import type { ArtifactConfig } from './config.js';
import { assignmentGrant, boardEntrySource, taskScope, type BoardEntry, type Task } from './board.js';
import type { Artifact, Delivery } from './types.js';
import { boardAuthor, boardPrincipal } from './board-authority.js';
import { nativeAttachment, storedManagedFiles } from './board-recovered-files.js';
import { acceptedReplyEntry, historyPartition, isLocalPost, journalPayload, nativeFactWriter, type JournalChange } from './board-managed-history.js';
import { taskReplyCard } from './render.js';

const incoming = z.object({ source: boardEntrySource, notices: z.array(z.string()), parent: z.string().optional() });
const replyDestination = z.union([
  z.object({ incoming, scope: taskScope.optional(), channel: z.string(), boundary: z.string() }),
  z.object({ incoming: z.undefined().optional(), scope: taskScope.optional(), channel: z.string().nullable(), boundary: z.string().optional() })
]);
export type ReplyDestination = z.output<typeof replyDestination>;
const managedPost = replyDestination.and(z.object({
  action: z.literal('post'), id: z.string(), key: z.string(), root: z.string(), text: z.string(), files: storedManagedFiles,
  audit: z.literal(true).optional(), after: z.object({ entry: z.number(), native: z.string() }).optional()
}));
export type ManagedReply = z.output<typeof managedPost>;
// The native guard counts original posts, including tombstones. Gateway arrivals can reach the registry
// out of order, so the tip comes from the journal order and the bridge's delivery map.
export function nativeReplyTip(
  store: Store,
  forum: string,
  task: Task,
  context: {
    journal: Database;
    root: string;
    partition?: string;
    before?: number;
    entryOf: (native: string, event: string) => number | undefined;
  }
) {
  const last = context.journal
    .query<{ idx: number; event_id: string }, [string, number, number]>(
      `SELECT idx,event_id FROM a2_events WHERE session_id=? AND idx<? AND event_type='message.posted'
     AND json_extract(payload,'$.re')=? ORDER BY idx DESC LIMIT 1`
    )
    .get(taskLog, context.before ?? Number.MAX_SAFE_INTEGER, Number(context.root));
  const native = last ? String(last.idx) : context.root;
  const selected = last ? context.entryOf(native, last.event_id) : 'root';
  if (selected === undefined) throw new Error('The latest native reply is outside the mapped task discussion.');
  const tip = replyTip(store.db, forum, task, context.partition, selected);
  return { tip, condition: { entry: tip.entry, native } };
}
export function discordObservationMatches(
  request: string,
  digest: string,
  task: string,
  source: NonNullable<BoardEntry['source']>
) {
  // Older bridge receipts key the observation on its Discord ID and edit timestamp. The native message binds its file IDs.
  const { attachmentIds, ...identity } = source;
  const input = { action: 'discord-post', task, source: identity };
  return (
    request === 'discord-message:' + source.message + ':' + (source.editedAt ?? 0) &&
    sha256Json(input) === digest
  );
}
// Keep the visible Discord identity on the canonical native message. The snapshot digest binds
// notices and original text even for an attachment-only message that could not be downloaded.
export function replyContent(c: ManagedReply): Pick<MessageView, 'text' | 'labels'> {
  if (!c.incoming)
    {return {
      text: c.text,
      labels: c.after
        ? { 'discordex.after-entry': String(c.after.entry), 'discordex.after-native': c.after.native }
        : {}
    };}
  const { source, notices } = c.incoming;
  const observedIds = c.files.map((f) => f.artifact.discordId);
  const snapshot = JSON.stringify([
    c.text,
    notices,
    source.editedAt ?? null,
    ...(source.attachmentIds ? [source.attachmentIds] : []),
    ...(observedIds.some(Boolean) ? [observedIds] : [])
  ]);
  return {
    text: [c.text, ...notices].filter(Boolean).join('\n'),
    labels: {
      'discord.post': source.channel,
      'discord.message': source.message,
      'discord.boundary': c.boundary,
      'discord.snapshot': sha256Hex(snapshot),
      ...(source.replyTo ? { 'discord.reply-to': source.replyTo } : {})
    }
  };
}

function replyFact(c: ManagedReply, actor: string, files: Artifact[]) {
  const entry = {
    type: 'message.replied' as const,
    text: c.text,
    ...(files.length ? { files } : {}),
    ...(c.after ? { after: c.after.entry } : {})
  };
  if (!c.incoming) return entry;
  const { source, notices, parent } = c.incoming;
  if (
    !/^discord:\d{1,20}$/.test(actor) ||
    source.channel !== c.channel ||
    !/^\d{1,20}$/.test(source.message) ||
    !c.boundary ||
    BigInt(source.message) <= BigInt(c.boundary) ||
    (source.replyTo !== undefined && !/^\d{1,20}$/.test(source.replyTo)) ||
    (parent && !source.replyTo) ||
    (source.editedAt !== undefined && (!Number.isSafeInteger(source.editedAt) || source.editedAt < 0))
  )
    {throw new Error('Invalid Discord source on the native task reply.');}
  return { ...entry, source, ...(notices.length ? { notices } : {}) };
}
export const replyTables = managedUploadTables + `CREATE TABLE IF NOT EXISTS board_managed_replies (
  forum TEXT,ticket TEXT,entry INTEGER,id TEXT,event TEXT NOT NULL,post TEXT,boundary TEXT,
  payload TEXT,message TEXT,delivered INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,retry_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(forum,ticket,entry),UNIQUE(forum,ticket,event));
  CREATE TABLE IF NOT EXISTS board_managed_corrections(forum TEXT NOT NULL,ticket TEXT NOT NULL,entry INTEGER NOT NULL,digest TEXT NOT NULL,files TEXT,PRIMARY KEY(forum,ticket,entry));
  CREATE INDEX IF NOT EXISTS board_managed_reply_queue ON board_managed_replies(forum,ticket,retry_at,entry) WHERE delivered=0;
  CREATE INDEX IF NOT EXISTS board_managed_discord_message ON board_managed_replies(forum,ticket,post,message) WHERE delivered=1;`;

function checkReplyGrant(actor: string, task: Task, c: ManagedReply, at: number) {
  if (actor.startsWith('agent:')) {
    const { scope } = assignmentGrant(task, actor, at);
    if (!c.scope || !isDeepStrictEqual(c.scope, scope))
      {throw new Error('The managed evidence differs from its task grant.');}
  } else if (c.scope) throw new Error('Unexpected task grant for the managed reply.');
}

function matchesReply(c: ManagedReply, task: Task, row: JournalChange, message: MessageView, content = replyContent(c)) {
  return c.key === row.event_id && !message.deleted && !message.editedAt &&
    matchesFields(task, { id: c.id, channel: c.channel, recordAfter: c.boundary }) &&
    matchesFields(message, { ...content, re: c.root, replyTo: c.incoming?.parent ?? null, revision: row.idx });
}

export function recordManagedReply(
  store: Store,
  forum: string,
  ticket: string,
  origin: string,
  actor: string,
  c: ManagedReply,
  task: Task,
  row: JournalChange,
  m: MessageView
) {
  const by = boardAuthor(actor);
  const files = c.files.map((f) => f.artifact);
  const attachments = c.files.map(nativeAttachment);
  const raw = journalPayload(row);
  const post: Record<string, unknown> = { ...raw, labels: raw.labels ?? {}, attachments: raw.attachments ?? [], links: raw.links ?? [] };
  const content = replyContent(c);
  const evidence = { channel: 'tasks/' + forum, by, attachments, links: [] };
  const parent = c.incoming?.parent ?? null;
  if (
    !store.db.inTransaction ||
    row.event_type !== 'message.posted' ||
    !matchesReply(c, task, row, m, content) ||
    !matchesFields(m, { ...evidence, id: String(row.idx) }) ||
    !isLocalPost(m) || !isLocalPost(post) ||
    !matchesFields(post, { ...content, ...evidence, thread: m.thread }) ||
    String(post.re) !== c.root ||
    (post.replyTo == null ? null : String(post.replyTo)) !== parent
  )
    {throw new Error('The native reply differs from its accepted author, evidence or task post.');}
  checkReplyGrant(actor, task, c, row.created_at);
  const fact = replyFact(c, actor, files);
  const append = nativeFactWriter(store.db, historyPartition(forum, ticket));
  const seq = append(c.id, actor, row, fact);
  const delivery = replyDelivery(forum, origin, actor, c, task, seq, m.id);
  store.db
    .query(
      'INSERT INTO board_managed_replies(forum,ticket,entry,id,event,post,boundary,payload,delivered,message) VALUES(?,?,?,?,?,?,?,?,?,?)'
    )
    .run(
      forum,
      ticket,
      seq,
      c.id,
      c.key,
      c.channel,
      c.boundary ?? null,
      delivery ? JSON.stringify(delivery) : null,
      delivery ? 0 : 1,
      c.incoming?.source.message ?? null
    );
  return { seq };
}

export function replyDelivery(
  forum: string,
  origin: string,
  actor: string,
  c: ManagedReply,
  task: Task,
  seq: number,
  native: string
): Delivery | undefined {
  if (!c.channel || !c.boundary || c.incoming) return;
  const marker = c.key; const recordAfter = c.boundary; const member = /^discord:\d{1,20}$/.test(actor) ? actor.slice(8) : undefined;
  return taskReplyCard(actor, c.text, c.files.map(f => f.artifact), {
    forum, id: c.id, state: task.state, entry: seq, scopedNonce: true,
    managedReply: { origin, native, recordAfter, marker },
    ...(c.audit && member && { audit: { member, recordAfter, marker } }),
    ...(c.after && member && { contributor: { member, recordAfter, marker } }),
    ...(c.scope && { assigned: { actor, scope: c.scope, recordAfter, marker } })
  });
}

const replyCommands = {
  post: wireValue(managedPost), 'correct-reply': wireValue(authorCorrection), 'discord-edit': wireValue(discordEdit)
};
type ReplyCommand = z.output<(typeof replyCommands)[keyof typeof replyCommands]>;
export type ReplyHistory = { [K in keyof CorrectionCopy]: CorrectionCopy[K] | null } & {
  ticket: string; action: ReplyCommand['action']; actor: string; request: string; digest: string;
  command: string; response: string | null;
  delivered: number | null; native_cursor: number | null;
};

const replyActions = new Map<string, ReadonlyArray<ReplyCommand['action']>>([
  ['message.posted', ['post']],
  ['message.edited', ['correct-reply', 'discord-edit']],
  ['message.deleted', ['correct-reply']]
]);

export function recordedReply(db: Database, forum: string, ticket: string, row: JournalChange) {
  const actions = replyActions.get(row.event_type);
  if (!actions) return;
  const receipt = db.query<ReplyHistory, string[]>(`
    SELECT p.entry,p.id,p.event,p.post,p.boundary,p.payload,p.message,p.delivered,
           a.value AS action,r.ticket,r.actor,r.request,r.digest,r.command,r.response,r.native_cursor
    FROM board_managed_requests r
    JOIN json_each(?) a ON a.value=json_extract(r.command,'$.action')
    LEFT JOIN board_managed_replies p ON p.forum=r.forum AND p.ticket=r.ticket AND p.event=r.event
    WHERE r.forum=? AND r.ticket=? AND r.event=? ORDER BY a.key LIMIT 1`
  ).get(JSON.stringify(actions), forum, ticket, row.event_id);
  if (row.event_type === 'message.deleted' && !receipt) return;
  if (!receipt) throw new Error('The managed evidence differs from its recorded request.');
  const command = checked<ReplyCommand>(replyCommands[receipt.action], JSON.parse(receipt.command), 'The managed evidence differs from its recorded action.');
  return { command, receipt };
}

export function recoverManagedReply(
  replay: ReplyReplay, c: ManagedReply, receipt: ReplyHistory, previousCondition: () => NonNullable<ManagedReply['after']>
) {
  const { store, board: { forum }, task, actor, copies: { origin }, row, message: m, add } = replay;
  const invalid = () =>
    new Error('The managed evidence differs from its native message, task grant or Discord receipt.');
  const principal = boardPrincipal(actor);
  if (
    !receipt.delivered || !matchesFields(m.by, { actor: principal, principal }) || m.by.profile ||
    (c.incoming && !discordObservationMatches(receipt.request, receipt.digest, task.id, c.incoming.source)) ||
    !matchesReply(c, task, row, m) ||
    receipt.post !== task.channel ||
    receipt.boundary !== (task.recordAfter ?? null) ||
    c.files.length !== m.attachments.length ||
    receipt.entry !== acceptedReplyEntry(receipt.response)
  )
    {throw invalid();}
  checkReplyGrant(actor, task, c, row.created_at);
  if (c.after && !isDeepStrictEqual(c.after,previousCondition()))
    {throw new Error('The guarded reply no longer identifies the reviewed native message.');}
  if (
    m.replyTo &&
    !store.db
      .query(
        'SELECT 1 FROM board_native_discussion_copies WHERE forum=? AND authority=? AND native=? AND task=? AND channel=? AND boundary=? AND message=?'
      )
      .get(forum, origin, m.replyTo, task.id, task.channel!, task.recordAfter!, c.incoming!.source.replyTo!)
  )
    {throw invalid();}
  const files = c.files.map((binding, i) => {
    const attachment = m.attachments[i];
    if (!attachment || !matchesFields(attachment, nativeAttachment(binding))) throw invalid();
    const saved = replay.copies.restoreUpload(actor, row.created_at, attachment);
    if (!saved) throw invalid();
    const { discordId, name, size } = binding.artifact;
    if (discordId && !c.incoming?.source.attachmentIds?.includes(discordId)) throw invalid();
    const kind = c.incoming ? 'file' as const : artifactKind(name, saved.bytes);
    const file = { ...(discordId ? { discordId } : {}), name, size, hash: saved.digest, kind };
    if (!isDeepStrictEqual(file, binding.artifact)) throw invalid();
    return file;
  });
  const seq = add(replyFact(c, actor, files));
  if (seq !== receipt.entry) throw invalid();
  const payload = replyDelivery(forum, origin, actor, c, task, seq, m.id);
  if (payload && task.channel) {
    if (
      !receipt.message ||
      !/^\d{1,20}$/.test(receipt.message) ||
      BigInt(receipt.message) <= BigInt(task.recordAfter!) ||
      !isDeepStrictEqual(JSON.parse(JSON.stringify(payload)), JSON.parse(receipt.payload ?? 'null')) ||
      !confirmedFiles(store, task.channel, receipt.message, payload)
    )
      {throw invalid();}
    store.restoreDelivery('board-entry:' + forum + ':' + seq, task.channel, receipt.message, payload);
  } else if (receipt.message !== (c.incoming?.source.message ?? null) || receipt.payload) throw invalid();
  if (receipt.message)
    {replay.copies.record({
      native: m.id, task: task.id, entry: seq, revision: seq, post: task.channel!,
      message: receipt.message, boundary: task.recordAfter!, direction: c.incoming ? 'incoming' : 'outgoing'
    });}
  return seq;
}

export type ReplySender = (
  channel: string,
  payload: Delivery,
  retry: boolean,
  message: string | null
) => Promise<{ id: string; complete: boolean }>;

export async function deliverPendingReply(
  store: Store,
  forum: string,
  ctx: { ticket: string; uploads: ManagedUploads },
  limits: ArtifactConfig,
  send: ReplySender
) {
  const next = store.db
    .query<
      CorrectionCopy & { attempts: number },
      [string, string, number]
    >(
      `SELECT r.* FROM board_managed_replies r WHERE r.forum=? AND r.ticket=? AND r.delivered=0 AND r.retry_at<=?
           AND NOT EXISTS (SELECT 1 FROM board_managed_cards c WHERE c.forum=r.forum AND c.ticket=r.ticket AND c.id=r.id AND c.message IS NULL)
           ORDER BY r.entry LIMIT 1`
    )
    .get(forum, ctx.ticket, Date.now());
  if (!next) return;
  const key = [forum, ctx.ticket, next.entry] as const;
  const payload: Delivery = JSON.parse(next.payload);
  store.db
    .query(
      'UPDATE board_managed_replies SET attempts=attempts+1,retry_at=?+MIN(300000,1000*(1<<MIN(attempts,9))) WHERE forum=? AND ticket=? AND entry=?'
    )
    .run(Date.now(), ...key);
  const record = store.db
    .query<
      { actor: string; command: string },
      string[]
    >('SELECT actor,command FROM board_managed_requests WHERE forum=? AND ticket=? AND event=? AND response IS NOT NULL')
    .get(forum, ctx.ticket, next.event);
  if (!record) throw new Error('Missing native reply request.');
  const command = JSON.parse(record.command) as ManagedCommand;
  if (command.action === 'correct-reply') verifyCorrectionCopy(store, { forum, ticket: ctx.ticket }, next, false);
  else if (command.action !== 'post' || payload.boardTask?.contributor?.correction)
    {throw new Error('The delivery differs from its native reply request.');}
  for (const a of payload.artifacts ?? []) {
    if (!limits.enabled || a.size > Math.min(limits.maxFileBytes, limits.maxTotalBytes))
      {throw new Error('Current Discord file sharing settings do not permit this evidence.');}
    if (store.artifactBlob(a.hash)) continue;
    const source = command.files.find((f) => f.artifact.hash === a.hash);
    if (!source) throw new Error('Missing native attachment binding.');
    const file = await ctx.uploads.read(record.actor, source.native, a, 'Native attachment differs from the pending delivery.');
    const pin = 'board-entry:' + forum + ':' + next.entry;
    retainBoardFile(store, { id: pin + ':' + a.hash, delivery: pin, file: { ...a, data: file.bytes }, limits });
  }
  const sent = await send(next.post, payload, next.attempts > 0, next.message);
  if (
    !/^\d{1,20}$/.test(sent.id) ||
    BigInt(sent.id) <= BigInt(next.boundary) ||
    (next.message && sent.id !== next.message)
  )
    {throw new Error('Invalid Discord evidence receipt.');}
  const files = sent.complete ? confirmedFiles(store, next.post, sent.id, payload) : undefined;
  const complete = !!files;
  store.db
    .transaction(() => {
      if (files && command.action === 'correct-reply')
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
