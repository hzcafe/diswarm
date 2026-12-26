import { sha256Hex } from './digest.js';
import type { Database } from 'bun:sqlite';
import { matchesFields } from './validation.js';
import { isDeepStrictEqual } from 'node:util';
import type { MessageView } from '@vercel/board';
import { nativeRequest, nativeUpload, boardAuthor, boardPrincipal, type BoardAuthority } from './board-authority.js';
import { stagedAttachment, matchesNativeUpload, uploadIds, verifiedNativeUpload } from './board-recovered-files.js';
import { withdrawnReplyText } from './board.js';
import { openBoardLog, taskLog } from './board-journal.js';
import type { Mapping, Source } from './board-task-stage.js';
import { discussionPlan } from './board-task-discussion-plan.js';
import {
  blob, copyLabels, discussionKey, invalid,
  type Discussion, type DiscussionCopy, type Entry, type RecordedEntry
} from './board-task-discussion-model.js';

export { discussionPlan } from './board-task-discussion-plan.js';
export { parkedDiscussion, type Discussion, type DiscussionCopy } from './board-task-discussion-model.js';

export type DiscussionStaging = {
  db: Database;
  plan: ReturnType<typeof discussionPlan>;
  source: Source;
  mappings: Mapping[];
  authority: BoardAuthority;
  dir: string;
  write: boolean;
};

type Staging = DiscussionStaging & {
  roots: Map<string, string>;
  messages: Map<string, string>;
  allFiles: Set<string>;
  copies: DiscussionCopy[];
};

type JournalEvent = { event_type: string; event_id: string; payload: string; cause: string | null };

const parentOf = (st: Staging, e: Pick<Entry, 'post' | 'replyTo'>) =>
  e.replyTo ? st.messages.get(e.post + '/' + e.replyTo) : undefined;

const matchesCopy = (st: Staging, m: MessageView, e: RecordedEntry, root: string) =>
  m.noSync && m.by.actor === boardPrincipal(e.actor) && (m.replyTo ?? null) === (parentOf(st, e) ?? null) &&
  matchesFields(m, { re: root, deleted: !!e.withdrawn, labels: e.withdrawn ? {} : copyLabels(e) });

type NativeCall = { path: string; body: unknown; operation: string };

async function nativePost(st: Staging, actor: string, { path, body, operation }: NativeCall) {
  const response = await st.authority.request(actor, path, nativeRequest(body));
  if (!response.ok) throw invalid('native ' + operation + ' returned ' + response.status);
  return response;
}

function nativeRoot(st: Staging, task: string) {
  const root = st.roots.get(task);
  if (root === undefined) throw invalid('a recorded entry has no native task');
  return root;
}

async function uploadFiles(st: Staging, e: Entry) {
  const ids: string[] = [];
  for (const f of e.files) {
    const bytes = blob(st.db, f);
    if (!bytes) throw invalid('retained upload disappeared');
    const r = await st.authority.upload(e.actor, nativeUpload(f.name, f.type, bytes));
    if (!r.ok) throw invalid('native upload returned ' + r.status);
    ids.push((await r.json()).attachment.id);
  }
  return ids;
}

async function writeEntry(st: Staging, e: Entry, root: string) {
  const ids = await uploadFiles(st, e);
  const body = {
    id: discussionKey(st.source.forum, e),
    re: parentOf(st, e) ?? root,
    text: e.withdrawn ? withdrawnReplyText : e.text,
    labels: copyLabels(e),
    noSync: true,
    attachments: ids
  };
  const response = await nativePost(st, e.actor, { path: '/messages', body, operation: 'post' });
  const posted: MessageView = (await response.json()).message;
  const path = '/messages/' + posted.id;
  if (e.withdrawn) {
    await nativePost(st, e.actor, {
      path: path + '/delete', body: { revision: Number(posted.id) }, operation: 'author withdrawal'
    });
  }
  for (const [emoji, members] of Object.entries(e.reactions))
    {for (const actor of members) await nativePost(st, actor, { path: path + '/reactions', body: { emoji }, operation: 'reaction' });}
}

async function readReceipt(st: Staging, e: Entry, root: string) {
  const receipt = await st.authority.request(e.actor, '/posts/' + discussionKey(st.source.forum, e));
  if (!receipt.ok) throw invalid('native post receipt missing');
  const m: MessageView = (await receipt.json()).message;
  if (
    !matchesFields(m, { channel: 'tasks/' + st.source.forum, text: e.text }) || !matchesCopy(st, m, e, root) ||
    m.attachments.length !== e.files.length
  )
    {throw invalid('native receipt differs from the recorded entry');}
  return m;
}

async function copyFiles(st: Staging, e: Entry, m: MessageView) {
  const files: DiscussionCopy['files'] = [];
  for (const [i, f] of e.files.entries()) {
    const a = m.attachments[i];
    if (!a || !matchesFields(a, { name: f.name, size: f.size, type: f.type }) || st.allFiles.has(a.id))
      {throw invalid('native attachment identity differs');}
    const upload = await verifiedNativeUpload(st.dir, st.authority, a.id, () => e.actor);
    if (!matchesNativeUpload(upload, f) || upload.type !== a.type)
      {throw invalid('native attachment differs from the recorded file');}
    files.push({ ...f, native: a.id, type: a.type });
    st.allFiles.add(a.id);
  }
  return files;
}

async function stageEntry(st: Staging, e: Entry) {
  const root = nativeRoot(st, e.task);
  if (st.write) await writeEntry(st, e, root);
  const m = await readReceipt(st, e, root);
  const files = await copyFiles(st, e, m);
  st.messages.set(e.post + '/' + e.message, m.id);
  const { text, ...info } = e;
  st.copies.push({ ...info, files, native: m.id, textSha256: sha256Hex(text) });
}

function coldMatches(st: Staging, m: MessageView, c: DiscussionCopy, upstream: string) {
  const reactions = Object.fromEntries(
    Object.entries(c.reactions).map(([emoji, members]) => [emoji, members.map(boardPrincipal)])
  );
  return (
    c.native === m.id &&
    matchesCopy(st, m, c, upstream) &&
    sha256Hex(m.text) === c.textSha256 &&
    !m.editedAt &&
    !(c.withdrawn && m.revision !== Number(c.native) + 1) &&
    isDeepStrictEqual(m.reactions, reactions) &&
    isDeepStrictEqual(m.attachments, c.files.map(stagedAttachment))
  );
}

function taskOwner(st: Staging, task: string) {
  const owner = st.source.tasks.get(task)?.owner;
  if (owner === undefined) throw invalid('a native thread has no source task');
  return owner;
}

async function verifyThread(st: Staging, map: Mapping, expected: DiscussionCopy[]) {
  const owner = taskOwner(st, map.source);
  let after = map.upstream;
  let seen = 0;
  for (;;) {
    const r = await st.authority.request(
      owner,
      '/messages/' + map.upstream + '?' + new URLSearchParams({ after, limit: '100' })
    );
    if (!r.ok) throw invalid('native thread unavailable');
    const list: MessageView[] = (await r.json()).replies;
    for (const m of list) {
      const c = expected[seen++];
      if (!c || !coldMatches(st, m, c, map.upstream)) throw invalid('cold thread differs from the recorded discussion');
      after = m.id;
    }
    if (list.length < 100) break;
  }
  if (seen !== expected.length) throw invalid('incomplete native thread');
}

export async function stageDiscussion(staging: DiscussionStaging): Promise<Discussion> {
  const { plan, mappings, dir } = staging;
  const st: Staging = {
    ...staging,
    roots: new Map(mappings.map((m) => [m.source, m.upstream])),
    messages: new Map(),
    allFiles: new Set(),
    copies: []
  };
  for (const e of plan.entries) await stageEntry(st, e);
  if (!isDeepStrictEqual((await uploadIds(dir)).toSorted(), [...st.allFiles].toSorted()))
    {throw invalid('unexpected parked file inventory');}
  // The by-key receipt may still describe the original write. Read the actual threads,
  // including continuations past the first page, to reject edits, removals and extra copies.
  const perTask = Map.groupBy(st.copies, copy => copy.task);
  for (const map of mappings) await verifyThread(st, map, perTask.get(map.source) ?? []);
  verifyWithdrawnHistory(st);
  return { copies: st.copies, deferred: plan.deferred, ...(plan.authorTombstones ? { authorTombstones: true } : {}) };
}

function placeholderMatches(st: Staging, c: DiscussionCopy, post: JournalEvent | null, at: { root: number; thread: string }) {
  const forum = st.source.forum;
  const parent = c.replyTo && st.messages.get(c.post + '/' + c.replyTo);
  return (
    post?.event_type === 'message.posted' &&
    post.event_id === discussionKey(forum, c) &&
    post.cause === null &&
    isDeepStrictEqual(JSON.parse(post.payload), {
      channel: 'tasks/' + forum,
      text: withdrawnReplyText,
      re: at.root,
      replyTo: parent ? Number(parent) : null,
      thread: at.thread,
      labels: copyLabels(c),
      noSync: true,
      by: boardAuthor(c.actor),
      origin: null,
      from: null
    })
  );
}

function removalMatches(c: DiscussionCopy, removal: JournalEvent | null, thread: string) {
  const id = Number(c.native);
  return (
    removal?.event_type === 'message.deleted' &&
    removal.cause === null &&
    isDeepStrictEqual(JSON.parse(removal.payload), { id, thread, by: boardAuthor(c.actor), from: null })
  );
}

// A native tombstone conceals its original text and attachments on read. Verify what the stage
// actually appended before accepting a cold snapshot, including the author of the removal.
function verifyWithdrawnHistory(st: Staging) {
  const tombstones = st.copies.filter((c) => c.withdrawn);
  if (!tombstones.length) return;
  using journal = openBoardLog(st.dir);
  const event = journal.query<JournalEvent, [string, number]>(
    'SELECT event_type,event_id,payload,cause FROM a2_events WHERE session_id=? AND idx=?'
  );
  for (const c of tombstones) {
    const id = Number(c.native);
    const root = Number(st.roots.get(c.task));
    const thread = event.get(taskLog, root)?.event_id;
    const post = event.get(taskLog, id);
    const removal = event.get(taskLog, id + 1);
    if (!thread || !placeholderMatches(st, c, post, { root, thread }) || !removalMatches(c, removal, thread))
      {throw invalid('the withdrawn native reply differs from its file-free placeholder or author removal');}
  }
}
