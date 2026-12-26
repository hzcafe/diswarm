import type { Database } from 'bun:sqlite';
import {
  discordFileId, isBoardReply, readHistoryFact,
  type BoardEntry, type BoardEventRow, type BoardFact, type BoardHistoryEntry, type DiscussionSnapshot, type Row, type Task
} from './board-model.js';

/** The event log of one board, with the task reader its discussion checks need. */
export type HistoryBase = { db: Database; forum: string; get: (id: string) => Task };
export type HistoryScope = { currentDiscussion?: boolean; partition?: string; task?: Task };
export type HistorySlice = ['entry' | 'after', number] | ['before', number, number];
export type MessageTarget = { seq: number; author: string; hostOnly?: true };
const historyRanges: Record<HistorySlice[0], string> = {
  entry: 'seq=?', after: 'seq>? ORDER BY seq LIMIT 100', before: 'seq>? AND seq<? ORDER BY seq DESC LIMIT 9'
};

export function sourceEntry(base: HistoryBase, channel: string, message: string, partition = base.forum) {
  const row = base.db
    .query<Row, [string, string, string, string]>(
      `SELECT seq,root,actor,fact FROM board_events WHERE forum IN (?,?)
    AND json_extract(fact,'$.source.channel')=? AND json_extract(fact,'$.source.message')=? ORDER BY seq DESC LIMIT 1`
    )
    .get(base.forum, partition, channel, message);
  if (!row) return undefined;
  const fact: BoardEntry & { type: string } = JSON.parse(row.fact);
  return {
    task: row.root,
    type: fact.type,
    seq: row.seq,
    actor: row.actor,
    replyTo: fact.source?.replyTo,
    attachmentIds: fact.source?.attachmentIds,
    files: fact.files ?? [],
    editedAt: fact.source?.editedAt ?? 0
  };
}

export function withdrawn(base: HistoryBase, task: string, original: number, partition = base.forum) {
  return !!base.db.query(`SELECT 1 FROM board_events WHERE forum IN (?,?) AND root=?
    AND json_extract(fact,'$.revises')=? AND json_extract(fact,'$.type')='message.deleted' LIMIT 1`)
    .get(base.forum, partition, task, original);
}

export function discussionBoundary(base: HistoryBase, task: Task, partition = base.forum) {
  if (!task.channel || !task.recordAfter)
    {return base.db.query<{ seq: number }, [string, string]>(
      "SELECT COALESCE(MAX(seq),0) AS seq FROM board_events WHERE forum=? AND root=? AND json_extract(fact,'$.type')='thread.unlinked'"
    ).get(base.forum, task.id)?.seq ?? 0;}
  const row = base.db
    .query<{ seq: number }, [string, string, string, string, string]>(
      `SELECT seq FROM board_events
    WHERE forum IN (?,?) AND root=? AND json_extract(fact,'$.type') IN ('task.created','thread.linked')
    AND json_extract(fact,'$.channel')=? AND json_extract(fact,'$.recordAfter')=? ORDER BY seq DESC LIMIT 1`
    )
    .get(base.forum, partition, task.id, task.channel, task.recordAfter);
  if (!row) throw new Error('Could not verify the start of the recorded discussion');
  return row.seq;
}

export function snapshotDiscussion(base: HistoryBase, task: Task, partition = base.forum): DiscussionSnapshot {
  if (!task.channel || !task.recordAfter) throw new Error('The forum post is not recording a discussion');
  return {
    after: discussionBoundary(base, task, partition),
    through: base.db
      .query<{ n: number }, [string, string]>('SELECT MAX(seq) AS n FROM board_events WHERE forum IN (?,?)')
      .get(base.forum, partition)?.n ?? 0,
    recordAfter: task.recordAfter
  };
}

function replyAt(base: HistoryBase, task: Task, seq: number) {
  const row = base.db
    .query<
      Pick<Row, 'actor' | 'fact'>,
      [number, string, string]
    >('SELECT actor,fact FROM board_events WHERE seq=? AND forum=? AND root=?')
    .get(seq, base.forum, task.id);
  const event: BoardFact | undefined = row && JSON.parse(row.fact);
  if (!row || (event?.type !== 'message.replied' && event?.type !== 'message.edited'))
    {throw new Error('No such message on this task');}
  return { actor: row.actor, event };
}

function firstCopy(base: HistoryBase, task: Task, { channel, message }: { channel: string; message: string }) {
  const latest = sourceEntry(base, channel, message);
  if (latest?.task !== task.id || latest.type === 'message.deleted') throw new Error('This message was removed');
  const first = base.db
    .query<{ seq: number; actor: string }, [string, string, string, string]>(
      `SELECT seq,actor FROM board_events WHERE forum=? AND root=?
    AND json_extract(fact,'$.source.channel')=? AND json_extract(fact,'$.source.message')=? ORDER BY seq LIMIT 1`
    )
    .get(base.forum, task.id, channel, message);
  if (!first) throw new Error('This message was removed');
  return first;
}

export function messageTarget(base: HistoryBase, task: Task, seq = task.cursor): MessageTarget {
  if (seq === task.cursor) return { seq, author: task.owner };
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error('Supply a valid entry sequence');
  const { actor, event } = replyAt(base, task, seq);
  const hostOnly = event.hostOnly ? { hostOnly: true as const } : {};
  if (!event.source) {
    if (withdrawn(base, task.id, event.revises ?? seq)) throw new Error('This message was removed');
    return { seq: event.revises ?? seq, author: actor, ...hostOnly };
  }
  const first = firstCopy(base, task, event.source);
  return { seq: first.seq, author: first.actor, ...hostOnly };
}

export function checkDiscussionEntry(base: HistoryBase, task: Task, entry: number | undefined) {
  const target = messageTarget(base, task, entry);
  if (target.hostOnly || (target.seq !== task.cursor && target.seq <= discussionBoundary(base, task)))
    {throw new Error('This entry is outside the recorded discussion.');}
  return target;
}

const discussionPage = `SELECT seq,actor,fact FROM board_events e
  WHERE forum IN (?,?) AND root=? AND seq>? AND seq<=?
    AND json_extract(fact,'$.type') IN ('message.replied','message.edited','task.blocked','task.unblocked','task.failed','task.reopened')
    AND COALESCE(json_extract(e.fact,'$.hostOnly'),0)=0
    AND NOT EXISTS (SELECT 1 FROM board_events newer WHERE newer.forum IN (?,?) AND newer.root=e.root
      AND COALESCE(json_extract(newer.fact,'$.hostOnly'),0)=0 AND json_extract(newer.fact,'$.revises')=COALESCE(json_extract(e.fact,'$.revises'),e.seq)
      AND newer.seq>e.seq AND newer.seq<=?)
    AND (json_extract(fact,'$.source') IS NULL OR (json_extract(fact,'$.source.channel')=? AND NOT EXISTS (
      SELECT 1 FROM board_events newer WHERE newer.forum IN (?,?) AND newer.root=e.root
        AND json_extract(newer.fact,'$.source.channel')=json_extract(e.fact,'$.source.channel')
        AND json_extract(newer.fact,'$.source.message')=json_extract(e.fact,'$.source.message')
        AND newer.seq>e.seq AND newer.seq<=?)))
  ORDER BY seq LIMIT 100`;

function discussionLine({ seq, actor, fact }: Omit<Row, 'root'>, guidance?: ReadonlyMap<number, string>) {
  const event = readHistoryFact(fact);
  if (!isBoardReply(event)) return JSON.stringify({ seq, actor, ...event }) + '\n';
  const files = event.files?.map(({ name, hash, size }) => ({ name, hash, size }));
  return JSON.stringify({
    seq,
    actor,
    type: guidance?.get(event.revises ?? seq) === actor ? 'guidance' : 'reply',
    text: event.text,
    message: event.source?.message,
    replyTo: event.source?.replyTo ?? event.replyTo,
    files,
    notices: event.notices
  }) + '\n';
}

export type DiscussionRead = {
  id: string; channel: string; snapshot: DiscussionSnapshot; partition: string; guidance?: ReadonlyMap<number, string>;
};

export function* discussionLines(base: HistoryBase, { id, channel, snapshot, partition, guidance }: DiscussionRead): Generator<string> {
  const page = base.db.query<Omit<Row, 'root'>, Array<string | number>>(discussionPage);
  const { forum } = base;
  const through = snapshot.through;
  let cursor = snapshot.after;
  while (cursor < through) {
    const rows = page.all(forum, partition, id, cursor, through, forum, partition, through, channel, forum, partition, through);
    for (const row of rows) yield discussionLine(row, guidance);
    const last = rows.at(-1);
    if (rows.length < 100 || !last) return;
    cursor = last.seq;
  }
}

function historySql(base: HistoryBase, id: string | undefined, { currentDiscussion, partition = base.forum, task }: HistoryScope) {
  const params: Array<string | number> = [...new Set([base.forum, partition])];
  let sql = `SELECT seq,root,actor,at,fact FROM board_events WHERE forum IN (${params.map(() => '?').join(',')})`;
  if (id) {
    const root = task ?? base.get(id);
    sql += ' AND root=? AND (seq=? OR seq>=?)';
    params.push(id, root.cursor, currentDiscussion ? discussionBoundary(base, root, partition) : 0);
    if (currentDiscussion) sql += " AND COALESCE(json_extract(fact,'$.hostOnly'),0)=0";
  }
  return { sql, params };
}

export function readHistory(base: HistoryBase, [range, ...bounds]: HistorySlice, id: string | undefined, scope: HistoryScope = {}): BoardHistoryEntry[] {
  const { sql, params } = historySql(base, id, scope);
  const partition = scope.partition ?? base.forum;
  const rows = base.db.query<BoardEventRow, Array<string | number>>(sql + ' AND ' + historyRanges[range]).all(...params, ...bounds);
  return rows.map(({ seq, root, actor, at, fact }) => {
    const event = readHistoryFact(fact);
    if (scope.currentDiscussion && isBoardReply(event) && !event.source &&
        withdrawn(base, root, event.revises ?? seq, partition))
      {return { seq, root, actor, at, type: 'message.deleted' as const, revises: event.revises ?? seq };}
    return { seq, root, actor, at, ...event };
  });
}

export type EvidenceCheck = { id: string; seq: number; hash: string; scoped: boolean; partition?: string; task?: Task };

type Retained = { source: NonNullable<BoardEntry['source']>; files: BoardEntry['files'] };

function checkRetainedFile(base: HistoryBase, { source, files: entryFiles }: Retained, { id, hash, partition }: EvidenceCheck) {
  const latest = sourceEntry(base, source.channel, source.message, partition);
  const original = (entryFiles ?? []).flatMap((file, i, files) =>
    file.hash === hash ? [discordFileId(file, i, files, source.attachmentIds)] : []
  );
  if (
    latest?.task !== id ||
    latest.type === 'message.deleted' ||
    !latest.files.some(
      (file, i, files) =>
        file.hash === hash && original.includes(discordFileId(file, i, files, latest.attachmentIds))
    )
  )
    {throw new Error('This file was removed from the task discussion.');}
}

const hasFile = (files: BoardEntry['files'], hash: string) => !!files?.some(file => file.hash === hash);
const validEvidence = (seq: number, hash: string) => Number.isSafeInteger(seq) && seq >= 1 && /^[a-f0-9]{64}$/.test(hash);

export function checkEvidence(base: HistoryBase, check: EvidenceCheck) {
  const { id, seq, hash, scoped, partition, task } = check;
  if (!validEvidence(seq, hash)) throw new Error('Invalid evidence entry.');
  if (scoped && !partition) checkDiscussionEntry(base, task ?? base.get(id), seq);
  const [entry] = readHistory(base, ['entry', seq], id, { currentDiscussion: scoped, partition, task });
  if (!entry || !isBoardReply(entry) || !hasFile(entry.files, hash)) throw new Error('No such file on this task entry');
  if (scoped && entry.source) checkRetainedFile(base, { source: entry.source, files: entry.files }, check);
}
