import type { Database } from 'bun:sqlite';
import type { BoardEntry, Task } from './board.js';

export class ReplyConflict extends Error {
  constructor(readonly latest: number) {
    super('The task discussion changed. Read the current reply at entry ' + latest + ' before posting.');
  }
}

export type ReplyTipScope = { partition?: string; selected?: number | 'root' };
type Scope = [string, string, string];
type ReplyRow = { seq: number; actor: string; fact: string };

function adoptionStart(db: Database, scope: Scope, task: Task) {
  const adoption = db
    .query<{ seq: number; channel: string | null; boundary: string | null }, Scope>(
      `SELECT seq,json_extract(fact,'$.channel') AS channel,json_extract(fact,'$.recordAfter') AS boundary FROM board_events WHERE forum IN (?,?) AND root=?
     AND json_extract(fact,'$.type') IN ('thread.linked','thread.unlinked','task.created')
     ORDER BY seq DESC LIMIT 1`
    )
    .get(...scope);
  if (!adoption || adoption.channel !== task.channel || adoption.boundary !== (task.recordAfter ?? null))
    {throw new Error('The recorded task post changed.');}
  return adoption.seq;
}

type ReplyQuery = { start: number; channel: string | null; selected?: number | 'root' };
function visibleReply(db: Database, scope: Scope, { start, channel, selected }: ReplyQuery) {
  if (selected === 'root') return undefined;
  return db
    .query<ReplyRow, Array<string | number | null>>(
      `SELECT seq,actor,fact FROM board_events WHERE forum IN (?,?) AND root=? AND seq>?
       AND json_extract(fact,'$.type')='message.replied' AND COALESCE(json_extract(fact,'$.hostOnly'),0)=0
       AND (json_extract(fact,'$.source') IS NULL OR json_extract(fact,'$.source.channel')=?)
       ` + (selected === undefined ? 'ORDER BY seq DESC LIMIT 1' : 'AND seq=?')
    )
    .get(...scope, start, channel, ...(typeof selected === 'number' ? [selected] : [])) ?? undefined;
}

function latestRevision(db: Database, scope: Scope, row: ReplyRow, original: BoardEntry) {
  return db
    .query<{ seq: number; fact: string }, Array<string | number | null>>(
      `SELECT seq,fact FROM board_events WHERE forum IN (?,?) AND root=? AND seq>?
     AND json_extract(fact,'$.type') IN ('message.edited','message.deleted') AND COALESCE(json_extract(fact,'$.hostOnly'),0)=0
     AND (json_extract(fact,'$.revises')=? OR (json_extract(fact,'$.source.channel')=?
       AND json_extract(fact,'$.source.message')=?)) ORDER BY seq DESC LIMIT 1`
    )
    .get(...scope, row.seq, row.seq, original.source?.channel ?? null, original.source?.message ?? null);
}

// The entry identifies a message throughout its life: an edit changes its revision, a reaction changes
// neither. A new adoption starts a fresh audience, even on the same task.
export function replyTip(db: Database, forum: string, task: Task, { partition = forum, selected }: ReplyTipScope = {}) {
  const scope: Scope = [forum, partition, task.id];
  const start = adoptionStart(db, scope, task);
  const row = visibleReply(db, scope, { start, channel: task.channel, selected });
  if (!row) {
    if (typeof selected === 'number') throw new Error('The native task reply has no matching visible entry.');
    return { entry: start, revision: start, actor: task.owner, text: task.text, files: [], notices: [], removed: false };
  }
  return revisedReply(db, scope, row);
}

function revisedReply(db: Database, scope: Scope, row: ReplyRow) {
  const original: BoardEntry = JSON.parse(row.fact);
  const edit = latestRevision(db, scope, row, original);
  if (!edit) return liveReply(row, row.seq, original);
  const change: BoardEntry & { type?: string } = JSON.parse(edit.fact);
  if (change.type === 'message.deleted')
    {return { entry: row.seq, revision: edit.seq, actor: row.actor, text: '', files: [], notices: [], removed: true };}
  return liveReply(row, edit.seq, change);
}

function liveReply(row: ReplyRow, revision: number, current: BoardEntry) {
  return {
    removed: false,
    entry: row.seq,
    revision,
    actor: row.actor,
    text: current.text,
    files: current.files?.map(({ name, hash, size }) => ({ name, hash, size })) ?? [],
    notices: current.notices ?? []
  };
}

export function checkReplyTip(db: Database, forum: string, task: Task, expected: number) {
  if (!Number.isSafeInteger(expected) || expected < 1) throw new Error('Supply a positive reply entry.');
  const { entry } = replyTip(db, forum, task);
  if (entry !== expected) throw new ReplyConflict(entry);
}
