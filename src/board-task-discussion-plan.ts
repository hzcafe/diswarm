import { sha256Json } from './digest.js';
import type { Database } from 'bun:sqlite';
import type { z } from 'zod';
import { matchesFields } from './validation.js';
import { nativeMimeType } from './media-format.js';
import { fitsNativeUpload } from './board-recovered-files.js';
import type { BoardFact, Task } from './board.js';
import { sameNamedFile } from './types.js';
import type { Source } from './board-task-stage.js';
import {
  blob, invalid, setAnnotation, snowflake,
  type Binding, type Deferred, type Discussion, type Entry, type FileSource, type SavedCopy, type parkedDiscussion
} from './board-task-discussion-model.js';
import { scanRow, type FactRow, type TaskScan } from './board-task-discussion-entries.js';

type Annotation = Extract<BoardFact, { type: 'message.labeled' | 'message.reacted' }>;
type Planning = {
  db: Database;
  source: Source;
  authorTombstones: boolean;
  saved: Map<number, SavedCopy>;
  posts: Set<string>;
  bindings: Binding[];
  entries: Entry[];
  deferred: Deferred[];
};

function bindTask(plan: Planning, task: Task): Binding | undefined {
  const post = task.channel;
  const boundary = task.recordAfter;
  if (!post || !boundary) return undefined;
  if (plan.posts.has(post)) throw invalid('more than one task claims the same post');
  plan.posts.add(post);
  const at = plan.db
    .query<{ seq: number }, [string, string, string, string]>(
      `SELECT seq FROM board_events WHERE forum=? AND root=?
        AND json_extract(fact,'$.type') IN ('thread.linked','task.created') AND json_extract(fact,'$.channel')=?
        AND json_extract(fact,'$.recordAfter')=? ORDER BY seq DESC LIMIT 1`
    )
    .get(plan.source.forum, task.id, post, boundary);
  if (!at) throw invalid('missing original adoption');
  const binding = { task: task.id, post, boundary, adoption: at.seq };
  plan.bindings.push(binding);
  return snowflake(post) && snowflake(boundary) ? binding : undefined;
}

function latestRevisions(db: Database, forum: string, task: string) {
  return new Map(
    db
      .query<{ entry: number; latest: number }, [string, string]>(
        "SELECT json_extract(fact,'$.revises') AS entry,MAX(seq) AS latest FROM board_events WHERE forum=? AND root=? AND json_extract(fact,'$.revises') IS NOT NULL AND COALESCE(json_extract(fact,'$.hostOnly'),0)=0 GROUP BY entry"
      )
      .all(forum, task)
      .map((r) => [r.entry, r.latest])
  );
}

function priorFile(prior: SavedCopy | undefined, e: Entry, f: FileSource) {
  if (!prior || !matchesFields(prior, { task: e.task, post: e.post, boundary: e.boundary, message: e.message })) return undefined;
  return prior.files.find((a) => sameNamedFile(a, f) && a.size === f.size);
}

function fileProblem(plan: Planning, e: Entry) {
  for (const f of e.files) {
    if (!fitsNativeUpload(f.name, f.size)) return 'outside native upload limits';
    const prior = plan.saved.get(e.revision);
    const bytes = blob(plan.db, f);
    const stored = priorFile(prior, e, f);
    if (bytes) f.type = nativeMimeType(bytes);
    else if (stored) f.type = stored.type;
    else return 'retained file unavailable';
  }
  return '';
}

function settleEntries(plan: Planning, scan: TaskScan) {
  for (const { entry: e, notices } of scan.current.values()) {
    if (notices) {
      plan.deferred.push({ task: scan.task, entry: e.revision, reason: 'entry includes file notices' });
      continue;
    }
    const emptied = !e.withdrawn && !e.text.trim() && !e.files.length;
    const reason = fileProblem(plan, e) || (emptied ? 'empty revision' : '');
    if (reason) plan.deferred.push({ task: scan.task, entry: e.entry, reason });
    else plan.entries.push(e);
  }
}

function planTask(plan: Planning, task: Task) {
  const { db, source } = plan;
  const scan: TaskScan = {
    db,
    forum: source.forum,
    task: task.id,
    recorded: bindTask(plan, task),
    authorTombstones: plan.authorTombstones,
    current: new Map(),
    messages: new Set(),
    revisions: latestRevisions(db, source.forum, task.id),
    starts: new Map(),
    deferred: plan.deferred
  };
  const rows = db
    .query<
      FactRow,
      [string, string]
    >("SELECT seq,at,actor,fact FROM board_events WHERE forum=? AND root=? AND json_extract(fact,'$.type') IN ('message.replied','message.edited','message.deleted') ORDER BY seq")
    .iterate(source.forum, task.id);
  for (const row of rows) {
    const reason = scanRow(scan, row);
    if (reason) plan.deferred.push({ task: task.id, entry: row.seq, reason });
  }
  settleEntries(plan, scan);
}

function applyReaction(e: Entry, fact: Extract<Annotation, { type: 'message.reacted' }>, actor: string) {
  const { change } = fact;
  if (fact.via !== 'board' || change.kind !== 'board' || change.copy !== '' || change.member !== actor) return;
  const { emoji, member, on } = change;
  const group = new Set(Object.hasOwn(e.reactions, emoji) ? e.reactions[emoji] : []);
  if (on) group.add(member);
  else group.delete(member);
  setAnnotation(e.reactions, emoji, group.size ? [...group] : null);
}

function applyAnnotations(db: Database, forum: string, entries: Entry[]) {
  const accepted = new Map(entries.map((e) => [e.entry, e]));
  const facts = db
    .query<{ root: string; actor: string; fact: string }, [string]>(
      `SELECT root,actor,fact FROM board_events WHERE forum=?
    AND json_extract(fact,'$.type') IN ('message.labeled','message.reacted') ORDER BY seq`
    )
    .iterate(forum);
  for (const row of facts) {
    const fact: Annotation = JSON.parse(row.fact);
    const e = accepted.get(fact.entry);
    if (!e || e.withdrawn || e.task !== row.root || fact.hostOnly) continue;
    if (fact.type === 'message.reacted') applyReaction(e, fact, row.actor);
    else for (const [label, value] of Object.entries(fact.changes)) setAnnotation(e.labels, label, value);
  }
}

export function discussionPlan(db: Database, source: Source, parked?: Discussion | z.output<typeof parkedDiscussion>) {
  // Reproduce older sealed stages exactly during offline verification and recovery.
  const authorTombstones = !parked || parked.authorTombstones === true;
  // The source cache may have expired since staging. A sealed copy can prove
  // those exact bytes when it is independently read back below.
  const saved = new Map<number, SavedCopy>(parked?.copies.map((c) => [c.revision, c]));
  const plan: Planning = { db, source, authorTombstones, saved, posts: new Set(), bindings: [], entries: [], deferred: [] };
  for (const task of source.tasks.values()) planTask(plan, task);
  const { entries, deferred, bindings } = plan;
  applyAnnotations(db, source.forum, entries);
  // Catch-up can record a later Discord reply before its parent. Snowflakes give
  // the order the messages existed in the same post, independently of registry sequences.
  const ordered = entries.toSorted((a, b) => a.task.localeCompare(b.task) || (BigInt(a.message) < BigInt(b.message) ? -1 : 1));
  const settled = deferred.toSorted((a, b) => a.entry - b.entry);
  return {
    entries: ordered,
    deferred: settled,
    bindings,
    authorTombstones,
    fingerprint: sha256Json([ordered, settled, ...(authorTombstones ? ['author-tombstones'] : [])])
  };
}
