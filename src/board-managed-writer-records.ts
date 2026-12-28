import type { MessageView } from '@vercel/board';
import { nativeCheckpoint } from './board-journal.js';
import { sha256Json } from './digest.js';
import { matchesFields } from './validation.js';
import { auxiliaryVerifier } from './board-lease-clock.js';
import { readTaskEvent, type JournalChange } from './board-managed-history.js';
import { latestDiscordEdit } from './board-managed-discord-edit.js';
import type { DiscordRemoval } from './board-managed-discord-removal.js';
import type { DiscordEdit } from './board-reply-revision.js';
import { storedManagedFiles, type ManagedFile } from './board-recovered-files.js';
import type { BoardAdmission, Task } from './board.js';
import { journalBoundary, type Access } from './board-managed-writer-core.js';
import type { Assign, ManagedCommand, ManagedResponse, Pending, Receipts, RequestKey } from './board-managed-writer-types.js';

type Source = { channel: string; message: string };

export function saveView(ctx: Access, task: Task) {
  ctx.core.db
    .query(
      `INSERT INTO board_managed_views(forum,ticket,id,view,dirty) VALUES(?,?,?,?,?)
    ON CONFLICT(forum,ticket,id) DO UPDATE SET view=excluded.view,dirty=excluded.dirty,attempts=0,retry_at=0`
    )
    .run(ctx.core.forum, ctx.ticket, task.id, JSON.stringify(task), task.channel ? 1 : 0);
}
export function intent(ctx: Access, { actor, request, command }: RequestKey & { command: ManagedCommand }, input: unknown = command) {
  const boundary = journalBoundary(ctx);
  // Keep only the digest of the legacy command containing the lease credential. Reconciliation
  // derives it again from the authenticated actor and the stable Discordex task ID.
  ctx.core.db
    .query(
      'INSERT INTO board_managed_requests(forum,ticket,actor,request,digest,command,boundary) VALUES(?,?,?,?,?,?,?)'
    )
    .run(
      ctx.core.forum,
      ctx.ticket,
      actor,
      request,
      sha256Json(input),
      JSON.stringify({ ...command, token: undefined }),
      boundary
    );
}
export function prior<K extends keyof Receipts>(ctx: Access, _kind: K, { actor, request, command }: RequestKey): Receipts[K] | undefined {
  const { core } = ctx;
  const source = core.tasks.savedResponse({ actor, request }, command);
  if (source !== undefined) {
    const saved: Receipts[K] = JSON.parse(source);
    return saved;
  }
  const key: [string, string, string, string] = [core.forum, ctx.ticket, actor, request];
  const row = core.db.query<{ digest: string; response: string }, typeof key>(
    'SELECT digest,response FROM board_managed_requests WHERE forum=? AND ticket=? AND actor=? AND request=?'
  ).get(...key);
  const saved = row ?? core.db.query<{ digest: string }, typeof key>(
    'SELECT digest FROM board_managed_reply_inputs WHERE forum=? AND ticket=? AND actor=? AND request=?'
  ).get(...key);
  if (saved && saved.digest !== sha256Json(command)) throw new Error('Request ID already used for another action');
  return row ? JSON.parse(row.response) : undefined;
}
export async function eventMessage(ctx: Access, actor: string, row: JournalChange, missing: string): Promise<MessageView> {
  const event = await readTaskEvent(ctx.native, actor, ctx.core.forum, row.idx);
  if (!event?.message || event.type !== row.event_type) throw new Error(missing);
  return event.message;
}
export function checkpoint(ctx: Access) {
  return nativeCheckpoint(ctx.writer, undefined, auxiliaryVerifier(ctx.core.db, ctx.core.forum, ctx.ticket));
}
export type Checkpoint = ReturnType<typeof nativeCheckpoint>;
export function saveReceipt(ctx: Access, pending: Pending, event: string, { head, response }: { head: Checkpoint; response: ManagedResponse }) {
  ctx.core.db.query(`UPDATE board_managed_requests SET event=?,response=?,native_cursor=?,native_digest=?
    WHERE forum=? AND ticket=? AND actor=? AND request=?`)
    .run(event, JSON.stringify(response), head.cursor, head.sha256, ctx.core.forum, ctx.ticket, pending.actor, pending.request);
}
export type Accepted<R> = { pending: Pending; task: Task; row: JournalChange; head?: Checkpoint; record: () => R };
export function acceptEvent<R extends ManagedResponse>(ctx: Access, { pending, task, row, record, head = checkpoint(ctx) }: Accepted<R>) {
  const receipt = ctx.core.db.transaction(() => {
    const result = record();
    saveReceipt(ctx, pending, row.event_id, { head, response: result });
    return result;
  }).immediate();
  ctx.core.committed([task]);
  return receipt;
}
export type LocalReceipt =
  | { command: Assign; result: Task; boundary: number; event: string | null }
  | { command: { action: 'admission'; draining: boolean; expected?: number }; result: BoardAdmission; boundary?: undefined; event?: undefined };
export function localReceipt(ctx: Access, actor: string, request: string, { command, result, boundary = 0, event = null }: LocalReceipt) {
  ctx.core.db.query(`INSERT INTO board_managed_requests(forum,ticket,actor,request,digest,command,boundary,event,response)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(ctx.core.forum, ctx.ticket, actor, request, sha256Json(command), JSON.stringify(command),
      boundary, event, JSON.stringify(result));
}
type CopyQuery = { task: Task; post: string | null; message: string; actor?: string };
export function deliveredCopy(ctx: Access, { task, post, message, actor }: CopyQuery) {
  const managed = ctx.core.db.query<{
    native: string; entry: number; sourcePost: string | null; sourceMessage: string | null; filesJson: string
  }, Array<string | null>>(`
    SELECT CAST(r.native_cursor AS TEXT) AS native,p.entry,json_extract(r.command,'$.files') AS filesJson,
      json_extract(r.command,'$.incoming.source.channel') AS sourcePost,json_extract(r.command,'$.incoming.source.message') AS sourceMessage
    FROM board_managed_replies p
    JOIN board_managed_requests r ON r.forum=p.forum AND r.ticket=p.ticket AND r.event=p.event
    WHERE p.forum=? AND p.ticket=? AND p.id=? AND p.post=? AND p.boundary=? AND p.message=?
    AND p.delivered=1 AND json_extract(r.command,'$.action')='post' AND (? IS NULL OR r.actor=?)`
  ).get(ctx.core.forum, ctx.ticket, task.id, post, task.recordAfter ?? null, message, actor ?? null, actor ?? null);
  return managed ?? ctx.copies.find(copy => copy.task === task.id && copy.post === post &&
    copy.boundary === task.recordAfter && copy.message === message &&
    (actor === undefined || (copy.direction === 'incoming' && copy.actor === actor)));
}
function copiedFiles(copy: NonNullable<ReturnType<typeof deliveredCopy>>, source: Source): ManagedFile[] | undefined {
  if (!('filesJson' in copy)) {
    return copy.files.map(({ native, type, name, kind, hash, size, discordId }) => ({
      native, type, artifact: { name, kind, hash, size, discordId }
    }));
  }
  if (copy.sourcePost !== source.channel || copy.sourceMessage !== source.message) return undefined;
  return storedManagedFiles.parse(JSON.parse(copy.filesJson));
}
export function incomingCopy(ctx: Access, task: Task, source: Source, actor: string) {
  const copy = deliveredCopy(ctx, { task, post: source.channel, message: source.message, actor });
  if (!copy) return undefined;
  const files = copiedFiles(copy, source);
  if (!files) return undefined;
  const target = copy.native;
  const latest = latestDiscordEdit(ctx.core.db, ctx.core.forum, ctx.ticket, { target });
  return {
    target,
    files: latest.files === undefined ? files : storedManagedFiles.parse(JSON.parse(latest.files)),
    revision: latest.revision,
    original: copy.entry
  };
}
export function matchesIncomingRevision(ctx: Access, task: Task, command: DiscordEdit | DiscordRemoval, actor: string) {
  const copy = incomingCopy(ctx, task, command.source, actor);
  const { target, original, revision } = command;
  return !!copy && matchesFields(copy, { target, original, revision });
}
