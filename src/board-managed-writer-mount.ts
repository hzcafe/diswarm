import type { Database } from 'bun:sqlite';
import { matchesFields } from './validation.js';
import { nativeCheckpoint, openBoardLog, taskLog } from './board-journal.js';
import { openBoardAuthority } from './board-authority.js';
import { auxiliaryVerifier } from './board-lease-clock.js';
import { backfillHistory, historyPartition, indexedThrough, nativeFactWriter } from './board-managed-history.js';
import { openManagedUploads } from './board-managed-uploads.js';
import { readSignedTaskStage, type Mapping } from './board-task-stage.js';
import { matchesStage, writerHandoff } from './board-writer-park.js';
import { exclusive, paths, type Access, type WriterCore } from './board-managed-writer-core.js';
import { projectLifecycle } from './board-managed-writer-identity.js';
import { expireDue, reconcile } from './board-managed-writer-reconcile.js';
import type { NativeWriter } from './board-managed-writer-types.js';

type Where = ReturnType<typeof paths>;
type SignedStage = Awaited<ReturnType<typeof readSignedTaskStage>>['report'];

async function liveStage(core: WriterCore, park: NativeWriter, where: Where) {
  const live = writerHandoff(core.db, core.forum);
  if (live?.state !== 'native' || live.ticket !== park.ticket || live.directory !== park.directory)
    {throw new Error('The native writer is no longer active.');}
  const { report } = await readSignedTaskStage(where.stage, core.forum, core.secret);
  if (!matchesStage(live, report))
    {throw new Error('The managed native task journal differs from its signed stage.');}
  return { live, report };
}
function verifiedHead(core: WriterCore, ticket: string, report: SignedStage, where: Where) {
  const verifyClock = auxiliaryVerifier(core.db, core.forum, ticket);
  const acknowledged = core.db
    .query<
      { cursor: number; sha256: string },
      [string, string]
    >('SELECT native_cursor AS cursor,native_digest AS sha256 FROM board_managed_requests WHERE forum=? AND ticket=? AND native_cursor IS NOT NULL ORDER BY native_cursor DESC LIMIT 1')
    .get(core.forum, ticket);
  const head = acknowledged ?? report.nativeHistory;
  const actual = nativeCheckpoint(where.writer, head.cursor, verifyClock);
  if (!matchesFields(head, actual))
    {throw new Error('The managed native task journal lost its verified checkpoint.');}
  return head;
}
function postedMappings(core: WriterCore, partition: string, report: SignedStage) {
  const mappings: Mapping[] = [...report.mappings];
  for (const row of core.db
    .query<
      { id: string; upstream: string },
      [string]
    >("SELECT root AS id,CAST(json_extract(fact,'$.nativePosition') AS TEXT) AS upstream FROM board_events WHERE forum=? AND json_extract(fact,'$.type')='message.posted' AND json_extract(fact,'$.nativePosition') IS NOT NULL")
    .iterate(partition)) {
    mappings.push({ source: row.id, upstream: row.upstream, sourceEpoch: 0, upstreamEpoch: 0 });
  }
  return mappings;
}
async function settle(ctx: Access, journal: Database, cursor: number) {
  const { core } = ctx;
  const after = indexedThrough(core.db, ctx.partition) ?? ctx.baseline;
  if (cursor > after) {core.db.transaction(() => backfillHistory(core.db, journal, { forum: core.forum, ticket: ctx.ticket, after },
    (actor, task, row) => projectLifecycle(ctx, actor, task, row))).immediate();}
  const applied = await reconcile(ctx);
  if (
    !applied &&
    journal
      .query("SELECT 1 FROM a2_events WHERE session_id=? AND idx>? AND event_type<>'actor.seen' LIMIT 1")
      .get(taskLog, cursor)
  )
    {throw new Error('The native writer contains a task change without a managed request.');}
  await expireDue(ctx);
}
async function mount<T>(core: WriterCore, park: NativeWriter, where: Where, work: (ctx: Access) => Promise<T>) {
  const { live, report } = await liveStage(core, park, where);
  const tasks = core.views(live.ticket);
  const head = verifiedHead(core, live.ticket, report, where);
  await using native = await openBoardAuthority(where.writer, {
    canAct: async () => true,
    evidenceEdits: true,
    enqueueTask: (task) => task.contract === 'board-leases'
  });
  const uploads = await openManagedUploads({ store: core.store, forum: core.forum, ticket: live.ticket, secret: core.secret, writer: where.writer, native });
  using journal = openBoardLog(where.writer);
  const partition = historyPartition(core.forum, live.ticket);
  const mappings = postedMappings(core, partition, report);
  const ctx: Access = {
    core, tasks, uploads, partition,
    appendFact: nativeFactWriter(core.db, partition),
    native,
    journal,
    mappings: new Map(mappings.map((m) => [m.source, m])),
    byNative: new Map(mappings.map((m) => [m.upstream, m])),
    ticket: live.ticket,
    nativeOrigin: live.nativeDigest,
    copies: report.discussion.copies,
    baseline: report.nativeHistory.cursor,
    writer: where.writer
  };
  await settle(ctx, journal, head.cursor);
  return await work(ctx);
}

export async function mounted<T>(core: WriterCore, park: NativeWriter, work: (ctx: Access) => Promise<T>) {
  if (core.closed) throw new Error('The managed task writer is shutting down.');
  const where = paths(core.db, core.forum, park);
  // In-process requests queue before competing for the cross-process lock. Discord may take longer than its acquisition timeout.
  const operation = core.settled.then(() => exclusive(where.lock, () => mount(core, park, where, work)));
  core.settled = operation.then(() => undefined, () => undefined);
  return await operation;
}
