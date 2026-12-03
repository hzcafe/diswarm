import { registryPath } from '../src/install.js';
import { historyPartition } from '../src/board-managed-history.js';
import { writerHandoff } from '../src/board-writer-park.js';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { approvalActions } from '../src/approvals.js';
import { readConfig } from '../src/config.js';
import type { Packet } from '../src/types.js';

type ReviewedPatch = {
  task: string;
  post: string;
  entry: number;
  candidateHash: string;
  revision: string;
  workerThread: string;
  workerTurn: string;
  reviewerThread: string;
  reviewerTurn: string;
  publishedAt: number;
  candidateMessage: string | null;
  candidateAttachment: string | null;
};
type Decision = {
  actor: string;
  interaction: string;
  approvalChannel: string;
  approvalMessage: string | null;
  packet: string;
};

export function reviewedCommandReceipts(db: Database, forum: string) {
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='board_workers'").get()) return [];
  const handoff = writerHandoff(db, forum);
  const native = handoff?.state === 'native' || handoff?.state === 'sealed';
  const inputs = native
    ? [
        forum,
        handoff.ticket,
        forum,
        handoff.ticket,
        forum,
        handoff.ticket,
        historyPartition(forum, handoff.ticket),
        forum
      ]
    : [forum];
  const tables = native
    ? `WITH tasks AS (SELECT forum,id,view FROM board_managed_views WHERE forum=? AND ticket=?),
    submissions AS (SELECT forum,actor,request,response FROM board_managed_requests WHERE forum=? AND ticket=? AND json_extract(command,'$.action')='post'),
    deliveries AS (SELECT 'board-entry:'||forum||':'||entry AS key,post AS channel,message,1-delivered AS pending,0 AS blocked,0 AS partial FROM board_managed_replies WHERE forum=? AND ticket=?)`
    : 'WITH tasks AS (SELECT * FROM board_tasks), submissions AS (SELECT * FROM board_requests), deliveries AS (SELECT * FROM outbox)';
  const patches = db.query<ReviewedPatch, string[]>(`${tables}
    SELECT t.id AS task, w.channel AS post, e.seq AS entry, pair.hash AS candidateHash,
      COALESCE(w.spec->>'$.checkoutRevision',w.spec->>'$.revision') AS revision, w.thread AS workerThread, w.turn AS workerTurn,
      r.thread AS reviewerThread, r.turn AS reviewerTurn, e.at AS publishedAt,
      delivery.message AS candidateMessage, upload.value->>'$.id' AS candidateAttachment
    FROM tasks t
    JOIN board_workers r ON r.forum=t.forum AND r.task=t.id AND t.view->>'$.holder'='swarm:'||r.id
    JOIN board_workers w ON w.forum=t.forum AND w.task=t.id AND w.channel=r.channel AND w.epoch<r.epoch
    JOIN board_worker_reviews pair ON pair.implementer=w.id
    JOIN submissions submission ON submission.forum=t.forum AND submission.actor='swarm:'||w.id
      AND submission.request=w.id||'-candidate'
    JOIN board_events e ON e.seq=submission.response->>'$.seq' AND e.forum=${native ? '?' : 't.forum'} AND e.root=t.id AND e.actor=submission.actor
    LEFT JOIN deliveries delivery ON delivery.key='board-entry:'||t.forum||':'||e.seq AND delivery.channel=w.channel
      AND delivery.pending=0 AND delivery.blocked=0 AND delivery.partial=0
    LEFT JOIN meta files ON files.key='attachments:'||delivery.channel||':'||delivery.message
    LEFT JOIN json_each(files.value) upload ON upload.value->>'$.hash'=pair.hash AND upload.value->>'$.name'=e.fact->>'$.files[0].name'
    WHERE t.forum=? AND t.view->>'$.state'='completed' AND r.stage='ended' AND w.stage='ended'
      AND r.thread!=w.thread AND r.turn!=w.turn AND r.spec->>'$.cwd'!=w.spec->>'$.cwd'
      AND r.spec->>'$.revision'=w.spec->>'$.revision'
      AND COALESCE(r.spec->>'$.checkoutRevision',r.spec->>'$.revision')=COALESCE(w.spec->>'$.checkoutRevision',w.spec->>'$.revision')
      AND e.fact->>'$.type'='message.replied' AND e.fact->>'$.files[0].hash'=pair.hash
      AND ((r.spec->>'$.candidate.entry'=e.seq AND r.spec->>'$.candidate.hash'=pair.hash
            AND r.spec->>'$.candidate.revision'=w.spec->>'$.revision')
        OR (r.spec->>'$.candidate' IS NULL AND pair.reviewer=r.id))
    ORDER BY e.seq`);
  const decisions = db.query<Decision, [string, string, number]>(`
    SELECT d.actor,d.interaction,a.channel AS approvalChannel,card.message AS approvalMessage,a.packet
    FROM approvals a
    JOIN discord_approval_decisions d ON d.token=a.token
    JOIN turn_cards t ON t.threadId=a.threadId AND t.turnId=a.packet->>'$.params.turnId'
    JOIN json_each(t.json,'$.turn.items') item ON item.value->>'$.id'=a.packet->>'$.params.itemId'
    LEFT JOIN outbox card ON card.key='approval:'||a.token AND card.channel=a.channel
    WHERE a.threadId=? AND t.turnId=? AND d.at<=? AND d.action='accept' AND a.state='resolved'
      AND a.packet->>'$.method'='item/commandExecution/requestApproval'
      AND item.value->>'$.type'='commandExecution' AND item.value->>'$.status'='completed' AND item.value->>'$.exitCode'=0
      AND item.value->>'$.command'=a.packet->>'$.params.command' AND item.value->>'$.cwd'=a.packet->>'$.params.cwd'
      AND NOT EXISTS (SELECT 1 FROM discord_approval_decisions other WHERE other.token=d.token AND other.interaction!=d.interaction)
    ORDER BY d.at,d.interaction`);

  return db.transaction(() =>
    patches.all(...inputs).flatMap(({ publishedAt, ...patch }) =>
      decisions.all(patch.workerThread, patch.workerTurn, publishedAt).flatMap(({ packet, ...decision }) => {
        const request: Packet = JSON.parse(packet);
        if (!approvalActions(request).includes('accept')) return [];
        const { itemId, command } = request.params!;
        const commandSha256 = new Bun.CryptoHasher('sha256').update(command).digest('hex');
        return [{ ...patch, ...decision, itemId: String(itemId), commandSha256 }];
      })
    )
  )();
}

if (import.meta.main) {
  const config = await readConfig();
  if (!config.boardForumId) throw new Error('Configure a board forum to inspect its receipts');
  const db = new Database(registryPath(config.stateDir), { readonly: true });
  try {
    console.log(
      JSON.stringify(
        { forum: config.boardForumId, receipts: reviewedCommandReceipts(db, config.boardForumId) },
        null,
        2
      )
    );
  } finally {
    db.close();
  }
}
