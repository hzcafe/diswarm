import { z } from 'zod';
import { authorCorrection, discordEdit } from './board-reply-revision.js';
import { checked, matchesFields, wireValue } from './validation.js';
import { sha256Hex, sha256Json } from './digest.js';
import type { CorrectionCopy } from './board-author-correction.js';
import { replyTip } from './board-reply-tip.js';
import { taskLog } from './board-journal.js';
import type { Database } from 'bun:sqlite';
import { managedUploadTables } from './board-managed-uploads.js';
import { isDeepStrictEqual } from 'node:util';
import type { MessageView } from '@vercel/board';
import type { Store } from './store.js';
import { assignmentGrant, boardEntrySource, taskScope, type BoardEntry, type Task } from './board.js';
import type { Artifact, Delivery } from './types.js';
import { boardAuthor } from './board-authority.js';
import { nativeAttachment, storedManagedFiles } from './board-recovered-files.js';
import { historyPartition, isLocalPost, journalPayload, nativeFactWriter, type JournalChange } from './board-managed-history.js';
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
  const tip = replyTip(store.db, forum, task, { partition: context.partition, selected });
  return { tip, condition: { entry: tip.entry, native } };
}
export function discordObservationMatches(
  request: string,
  digest: string,
  task: string,
  source: NonNullable<BoardEntry['source']>
) {
  // Older bridge receipts key the observation on its Discord ID and edit timestamp. The native message binds its file IDs.
  const { attachmentIds: _attachmentIds, ...identity } = source;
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

const isTimestamp = (value: number) => Number.isSafeInteger(value) && value >= 0;

function checkIncomingSource(c: ManagedReply, actor: string, { source, parent }: NonNullable<ManagedReply['incoming']>) {
  const ids = /^\d{1,20}$/;
  const editedAt = source.editedAt;
  if (
    !/^discord:\d{1,20}$/.test(actor) ||
    source.channel !== c.channel ||
    !ids.test(source.message) ||
    !c.boundary ||
    BigInt(source.message) <= BigInt(c.boundary)
  )
    {throw new Error('Invalid Discord source on the native task reply.');}
  const validReply = source.replyTo === undefined ? !parent : ids.test(source.replyTo);
  if (!validReply || (editedAt !== undefined && !isTimestamp(editedAt)))
    {throw new Error('Invalid Discord source on the native task reply.');}
}

export function replyFact(c: ManagedReply, actor: string, files: Artifact[]) {
  const entry = {
    type: 'message.replied' as const,
    text: c.text,
    ...(files.length ? { files } : {}),
    ...(c.after ? { after: c.after.entry } : {})
  };
  if (!c.incoming) return entry;
  checkIncomingSource(c, actor, c.incoming);
  const { source, notices } = c.incoming;
  return { ...entry, source, ...(notices.length ? { notices } : {}) };
}
export const replyTables = managedUploadTables + `CREATE TABLE IF NOT EXISTS board_managed_replies (
  forum TEXT,ticket TEXT,entry INTEGER,id TEXT,event TEXT NOT NULL,post TEXT,boundary TEXT,
  payload TEXT,message TEXT,delivered INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,retry_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(forum,ticket,entry),UNIQUE(forum,ticket,event));
  CREATE TABLE IF NOT EXISTS board_managed_corrections(forum TEXT NOT NULL,ticket TEXT NOT NULL,entry INTEGER NOT NULL,digest TEXT NOT NULL,files TEXT,PRIMARY KEY(forum,ticket,entry));
  CREATE INDEX IF NOT EXISTS board_managed_reply_queue ON board_managed_replies(forum,ticket,retry_at,entry) WHERE delivered=0;
  CREATE INDEX IF NOT EXISTS board_managed_discord_message ON board_managed_replies(forum,ticket,post,message) WHERE delivered=1;`;

export function checkReplyGrant(actor: string, task: Task, c: ManagedReply, at: number) {
  if (actor.startsWith('agent:')) {
    const { scope } = assignmentGrant(task, actor, at);
    if (!c.scope || !isDeepStrictEqual(c.scope, scope))
      {throw new Error('The managed evidence differs from its task grant.');}
  } else if (c.scope) throw new Error('Unexpected task grant for the managed reply.');
}

export function matchesReply(c: ManagedReply, task: Task, { row, message }: NativeReply, content = replyContent(c)) {
  return c.key === row.event_id && !message.deleted && !message.editedAt &&
    matchesFields(task, { id: c.id, channel: c.channel, recordAfter: c.boundary }) &&
    matchesFields(message, { ...content, re: c.root, replyTo: c.incoming?.parent ?? null, revision: row.idx });
}

export interface NativeReply { row: JournalChange; message: MessageView }
export interface ReplyAuthor { actor: string; command: ManagedReply; task: Task }
export interface ReplyOrigin { forum: string; origin: string }

const optionalText = (value: unknown) =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;

function repliesWithin(post: Record<string, unknown>, c: ManagedReply) {
  if (String(post.re) !== c.root) return false;
  return (post.replyTo == null ? null : optionalText(post.replyTo)) === (c.incoming?.parent ?? null);
}

function journalPost(row: JournalChange): Record<string, unknown> {
  const raw = journalPayload(row);
  return { ...raw, labels: raw.labels ?? {}, attachments: raw.attachments ?? [], links: raw.links ?? [] };
}

function matchesPost(c: ManagedReply, { actor, task }: Omit<ReplyAuthor, 'command'>, native: NativeReply & { forum: string }) {
  const { row, message: m, forum } = native;
  const post = journalPost(row);
  const content = replyContent(c);
  const evidence = { channel: 'tasks/' + forum, by: boardAuthor(actor), attachments: c.files.map(nativeAttachment), links: [] };
  if (row.event_type !== 'message.posted' || !matchesReply(c, task, native, content)) return false;
  if (!matchesFields(m, { ...evidence, id: String(row.idx) }) || !isLocalPost(m) || !isLocalPost(post)) return false;
  return matchesFields(post, { ...content, ...evidence, thread: m.thread }) && repliesWithin(post, c);
}

export function recordManagedReply(
  store: Store,
  scope: ReplyOrigin & { ticket: string },
  author: ReplyAuthor,
  native: NativeReply
) {
  const { forum, ticket } = scope;
  const { actor, command: c, task } = author;
  const { row, message: m } = native;
  if (!store.db.inTransaction || !matchesPost(c, author, { ...native, forum }))
    {throw new Error('The native reply differs from its accepted author, evidence or task post.');}
  checkReplyGrant(actor, task, c, row.created_at);
  const fact = replyFact(c, actor, c.files.map((f) => f.artifact));
  const append = nativeFactWriter(store.db, historyPartition(forum, ticket));
  const seq = append({ root: c.id, actor, row }, fact);
  const delivery = replyDelivery(scope, author, { seq, native: m.id });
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
  { forum, origin }: ReplyOrigin,
  { actor, command: c, task }: ReplyAuthor,
  { seq, native }: { seq: number; native: string }
): Delivery | undefined {
  if (!c.channel || !c.boundary || c.incoming) return undefined;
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
  if (!actions) return undefined;
  const receipt = db.query<ReplyHistory, string[]>(`
    SELECT p.entry,p.id,p.event,p.post,p.boundary,p.payload,p.message,p.delivered,
           a.value AS action,r.ticket,r.actor,r.request,r.digest,r.command,r.response,r.native_cursor
    FROM board_managed_requests r
    JOIN json_each(?) a ON a.value=json_extract(r.command,'$.action')
    LEFT JOIN board_managed_replies p ON p.forum=r.forum AND p.ticket=r.ticket AND p.event=r.event
    WHERE r.forum=? AND r.ticket=? AND r.event=? ORDER BY a.key LIMIT 1`
  ).get(JSON.stringify(actions), forum, ticket, row.event_id);
  if (row.event_type === 'message.deleted' && !receipt) return undefined;
  if (!receipt) throw new Error('The managed evidence differs from its recorded request.');
  const command = checked<ReplyCommand>(replyCommands[receipt.action], JSON.parse(receipt.command), 'The managed evidence differs from its recorded action.');
  return { command, receipt };
}
