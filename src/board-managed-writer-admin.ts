import { nativeCheckpoint } from './board-journal.js';
import { auxiliaryVerifier } from './board-lease-clock.js';
import { deliverPendingReply, type ReplySender } from './board-managed-reply-delivery.js';
import { storedManagedFiles } from './board-recovered-files.js';
import { hasNativeWorkers } from './board-supervised-claims.js';
import { transferred, transferWriter, writerHandoff } from './board-writer-park.js';
import { nextAdmission, type Task } from './board.js';
import { paths, type Access, type WriterCore } from './board-managed-writer-core.js';
import { view } from './board-managed-writer-identity.js';
import { mounted } from './board-managed-writer-mount.js';
import { localReceipt, prior, saveView } from './board-managed-writer-records.js';
import type { NativeWriter } from './board-managed-writer-types.js';

export type AdmissionChange = { actor: string; request: string; draining: boolean; expected?: number };
export type EvidenceRequest = { id: string; seq: number; hash: string; scope: boolean };

function refreshCards(ctx: Access) {
  const { core } = ctx;
  const linked = core.db
    .query<
      { id: string },
      [string]
    >("SELECT id FROM board_tasks WHERE forum=? AND json_extract(view,'$.channel') IS NOT NULL")
    .all(core.forum);
  for (const task of linked) saveView(ctx, ctx.tasks.get(task.id));
  core.db
    .query(
      "UPDATE board_managed_views SET dirty=1,retry_at=0 WHERE forum=? AND ticket=? AND json_extract(view,'$.channel') IS NOT NULL"
    )
    .run(core.forum, ctx.ticket);
}
export function changeAdmission(core: WriterCore, park: NativeWriter, { actor, request, draining, expected }: AdmissionChange) {
  return mounted(core, park, async (ctx) => {
    const command = { action: 'admission' as const, draining, expected };
    const accepted = prior(ctx, 'admission', { actor, request, command });
    if (accepted !== undefined) return accepted;
    const current = core.admission(ctx.ticket);
    const next = nextAdmission(current, { actor, draining, expected });
    core.db
      .transaction(() => {
        if (next !== current) refreshCards(ctx);
        localReceipt(ctx, actor, request, { command, result: next });
      })
      .immediate();
    return next;
  });
}

function replyEvidence(ctx: Access, id: string, seq: number) {
  const { core } = ctx;
  return core.db.query<{ files: string; actor: string }, [string, string, string, number]>(`
    SELECT json_extract(r.command,'$.files') AS files,r.actor FROM board_managed_replies p
    JOIN board_managed_requests r ON r.forum=p.forum AND r.ticket=p.ticket AND r.event=p.event
    WHERE p.forum=? AND p.ticket=? AND p.id=? AND p.entry=?`
  ).get(core.forum, ctx.ticket, id, seq) ?? core.db.query<{ files: string; actor: string }, [string, string, number]>(`
    SELECT json_extract(r.command,'$.files') AS files,r.actor FROM board_managed_requests r
    JOIN board_events e ON json_extract(e.fact,'$.nativeEvent')=r.event
    WHERE r.forum=? AND r.ticket=? AND e.seq=? AND json_extract(r.command,'$.action')='discord-edit'`
  ).get(core.forum, ctx.ticket, seq);
}
export function evidenceFile(core: WriterCore, park: NativeWriter, { id, seq, hash, scope }: EvidenceRequest) {
  return mounted(core, park, async (ctx) => {
    core.tasks.checkEvidence(id, seq, hash, { scoped: scope, partition: ctx.partition, task: ctx.tasks.get(id) });
    const evidence = replyEvidence(ctx, id, seq);
    if (evidence) {
      const file = storedManagedFiles.parse(JSON.parse(evidence.files)).find(f => f.artifact.hash === hash);
      if (!file) throw new Error('The native evidence differs from the saved entry.');
      const upload = await ctx.uploads.read(evidence.actor, file.native, file.artifact, 'The native evidence differs from the saved entry.');
      return upload.bytes;
    }
    const bytes = core.store.artifactBlob(hash);
    if (!bytes) throw new Error('The saved evidence has expired');
    return bytes;
  });
}

async function deliverCard(ctx: Access, id: string, edit: (task: Task) => Promise<void>) {
  const { core } = ctx;
  const key = [core.forum, ctx.ticket, id] as const;
  try {
    await edit(await view(ctx, id));
    core.db
      .query('UPDATE board_managed_views SET dirty=0,attempts=0,retry_at=0 WHERE forum=? AND ticket=? AND id=?')
      .run(...key);
    return true;
  } catch (error) {
    core.db
      .query(
        'UPDATE board_managed_views SET attempts=attempts+1,retry_at=?+MIN(300000,1000*(1<<MIN(attempts,9))) WHERE forum=? AND ticket=? AND id=?'
      )
      .run(Date.now(), ...key);
    throw error;
  }
}
export async function deliverNext(core: WriterCore, park: NativeWriter, edit: (task: Task) => Promise<void>, reply?: ReplySender) {
  const s = core.status(park.ticket);
  if (!s.requests && !s.pendingCards && !s.pendingReplies) return undefined;
  return mounted(core, park, async (ctx) => {
    const row = core.db
      .query<
        { id: string },
        [string, string, number]
      >('SELECT id FROM board_managed_views WHERE forum=? AND ticket=? AND dirty=1 AND retry_at<=? ORDER BY retry_at,rowid LIMIT 1')
      .get(core.forum, ctx.ticket, Date.now());
    if (!row) return reply && deliverPendingReply({ store: core.store, forum: core.forum, limits: core.limits }, ctx, reply);
    return deliverCard(ctx, row.id, edit);
  });
}

function checkSealable(core: WriterCore, ticket: string) {
  if (!core.admission(ticket).draining || core.leases(ticket).n)
    {throw new Error('Drain native worker admission and finish or expire outstanding claims before sealing.');}
  if (
    core.db
      .query('SELECT 1 FROM board_managed_cards WHERE forum=? AND ticket=? AND message IS NULL LIMIT 1')
      .get(core.forum, ticket)
  )
    {throw new Error('Confirm the new Discord task cards before sealing.');}
  if (core.status(ticket).pendingReplies)
    {throw new Error('Confirm the Discord evidence deliveries before sealing.');}
  if (
    hasNativeWorkers(core.db) &&
    core.db
      .query("SELECT 1 FROM board_workers WHERE forum=? AND ticket=? AND stage!='ended' LIMIT 1")
      .get(core.forum, ticket)
  )
    {throw new Error('Finish the supervised workers before sealing.');}
}
export async function sealWriter(core: WriterCore, ticket: string) {
  const park = writerHandoff(core.db, core.forum);
  if (!transferred(park) || park.ticket !== ticket)
    {throw new Error('Supply the active native writer ticket.');}
  const where = paths(core.db, core.forum, park);
  if (park.state === 'sealed') return { ...park, stage: where.stage, writer: where.writer };
  return mounted(core, park, async () => {
    checkSealable(core, park.ticket);
    const head = nativeCheckpoint(where.writer, undefined, auxiliaryVerifier(core.db, core.forum, park.ticket));
    return {
      ...core.db.transaction(() => transferWriter(core.db, core.forum, { ticket, directory: park.directory, head })).immediate(),
      stage: where.stage,
      writer: where.writer
    };
  });
}
