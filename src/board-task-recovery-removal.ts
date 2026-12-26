import type { NativeRow } from './board-journal.js';
import { checkRemoval, removalFact, removalProgress, verifyRemovalEvent, type RemovalReceipt } from './board-managed-discord-removal.js';
import { discordRemoval } from './board-reply-revision.js';
import { acceptedReplyEntry } from './board-managed-history.js';
import type { BoardEventView } from '@vercel/board';
import { incompatible, type ManagedHistory, type Projected, type ProjectionState } from './board-task-recovery-common.js';

type Receipt = RemovalReceipt & { event: string; native_cursor: number; response: string };
type Removal = { c: ReturnType<typeof discordRemoval.parse>; receipt: Receipt };
const removalKinds = ['thread.synced', 'message.synced', 'message.deleted'];

function removalReceipt(p: ProjectionState, history: ManagedHistory, row: NativeRow) {
  if (!history.replies || !removalKinds.includes(row.event_type)) return undefined;
  return p.store.db
    .query<Receipt, [string, string, number, number]>(
      `SELECT actor,request,digest,command,boundary,event,native_cursor,response FROM board_managed_requests
       WHERE forum=? AND ticket=? AND boundary<? AND native_cursor>=? AND json_extract(command,'$.action')='discord-remove'`
    )
    .get(p.source.forum, history.ticket, row.idx, row.idx) ?? undefined;
}

function checkRemovalJournal(p: ProjectionState, row: NativeRow, e: BoardEventView | undefined, { c, receipt }: Removal) {
  const progress = removalProgress(p.journal, p.source.forum, c, { boundary: receipt.boundary, through: receipt.native_cursor });
  const final = progress.rows.at(-1);
  const publicReceipt = row.event_type === 'thread.synced' ? !e : !!e;
  if (progress.next || final?.event_id !== receipt.event || final.idx !== receipt.native_cursor || !publicReceipt)
    {throw incompatible('the removal lost its native journal or public receipt');}
}

/** Replays a Discord removal the managed writer confirmed, or returns undefined for any other event. */
export function gatewayRemoval(p: ProjectionState, row: NativeRow, e: BoardEventView | undefined): Projected | undefined {
  const history = p.history;
  const receipt = history && removalReceipt(p, history, row);
  if (!history || !receipt) return undefined;
  const c = discordRemoval.parse(JSON.parse(receipt.command));
  const task = p.board.get(p.ref(c.root).source);
  const prior = p.board.source(c.source.channel, c.source.message);
  checkRemoval(c, receipt, task, prior);
  if (!p.copies.matchesIncoming(task.id, c.target, c))
    {throw incompatible('the removal lost its original Discord delivery');}
  checkRemovalJournal(p, row, e, { c, receipt });
  verifyRemovalEvent(p.source.forum, c, row, e);
  if (row.event_type !== 'message.deleted') return { root: task.id, first: null, last: null };
  const seq = p.restore(row, { partition: history.partition, root: task.id, actor: 'discord', fact: removalFact(c) });
  if (seq !== acceptedReplyEntry(receipt.response)) throw incompatible('the removal lost its accepted history cursor');
  p.board.activity.removed(task.id, c.original);
  p.copies.unlinkFiles(c.target);
  p.copies.revise(c.target, seq);
  p.changedRoots.add(task.id);
  return { root: task.id, first: seq, last: seq };
}
