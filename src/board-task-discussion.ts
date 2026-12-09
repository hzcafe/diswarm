import { authorDelivery, correctionFooter } from './board-author-delivery.js';
import { outboxDelivery } from './store.js';
import { sha256Hex, sha256Json } from './digest.js';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { MessageView } from '@vercel/board';
import { detectMediaFormat } from './inbound-media.js';
import { boardAuthor, boardPrincipal, type BoardAuthority } from './board-authority.js';
import { matchesNativeUpload, nativeFileName, uploadIds, verifiedNativeUpload } from './board-recovered-files.js';
import { withdrawnReplyText, type BoardFact, type BoardEntry } from './board.js';
import { sameNamedFile, type Artifact, type Delivery, type UploadedFile } from './types.js';
import { taskLog, type Mapping, type Source } from './board-task-stage.js';

const snowflake = (v: unknown): v is string => typeof v === 'string' && /^[1-9]\d{0,19}$/.test(v);
const recordedMessage = (id: unknown, boundary: string): id is string => snowflake(id) && BigInt(id) > BigInt(boundary);
const invalid = (s: string) => new Error('Cannot stage task discussion: ' + s + '.');
type FileSource = Pick<Artifact, 'name' | 'size' | 'hash' | 'kind'> & { type: string; discordId?: string };
type Annotations = { labels: Record<string, string>; reactions: Record<string, string[]> };
type Binding = { task: string; post: string; boundary: string; adoption: number };
type CopyOrigin =
  | { direction: 'incoming'; withdrawn?: never; delivery?: never }
  | { direction: 'outgoing'; withdrawn?: true; delivery: { revision: number; generation: number } };
type RecordedEntry = Binding & Annotations & CopyOrigin & {
  entry: number;
  revision: number;
  recordedAt: number;
  editedAt?: number;
  message: string;
  actor: string;
  replyTo: string | null;
};
type Entry = RecordedEntry & { text: string; files: FileSource[] };
type Deferred = { task: string; entry: number; reason: string };
export type DiscussionCopy = RecordedEntry & {
  native: string;
  textSha256: string;
  files: (FileSource & { native: string })[];
};
export type Discussion = { copies: DiscussionCopy[]; deferred: Deferred[]; authorTombstones?: true };
const key = (forum: string, e: Pick<Entry, 'task' | 'boundary' | 'message' | 'revision'>) =>
  'dx-discussion-' + sha256Json([forum, e.task, e.boundary, e.message, e.revision]);
function labels(e: RecordedEntry) {
  let prefix = 'discord.';
  for (let n = 1; Object.keys(e.labels).some((key) => key.startsWith(prefix)); n++) prefix = 'discordex.copy' + n + '.';
  return {
    ...e.labels,
    [prefix + 'post']: e.post,
    [prefix + 'message']: e.message,
    [prefix + 'boundary']: e.boundary,
    [prefix + 'entry']: String(e.entry),
    ...(e.replyTo ? { [prefix + 'reply-to']: e.replyTo } : {})
  };
}

function fileSource({ name, hash, size, kind }: Artifact): FileSource {
  return { name, hash, size, kind, type: 'application/octet-stream' };
}

function setAnnotation<T>(record: Record<string, T>, key: string, value: T | null) {
  if (value === null) delete record[key];
  else Object.defineProperty(record, key, { value, enumerable: true, configurable: true, writable: true });
}

function blob(db: Database, f: FileSource) {
  const bytes = db
    .query<{ content: Uint8Array }, [string]>('SELECT content FROM artifact_blobs WHERE hash=?')
    .get(f.hash)?.content;
  if (bytes && (bytes.length !== f.size || sha256Hex(bytes) !== f.hash))
    throw invalid('retained bytes disagree with the recorded file');
  return bytes;
}

export function discussionPlan(db: Database, source: Source, parked?: Discussion) {
  // Reproduce older sealed stages exactly during offline verification and recovery.
  const authorTombstones = !parked || parked.authorTombstones === true;
  // The source cache may have expired since staging. A sealed copy can prove
  // those exact bytes when it is independently read back below.
  const saved = new Map(parked?.copies.map((c) => [c.revision, c]));
  const posts = new Set<string>();
  const bindings: Binding[] = [];
  const entries: Entry[] = [],
    deferred: Deferred[] = [];
  for (const task of source.tasks.values()) {
    const post = task.channel,
      boundary = task.recordAfter;
    let recorded: Binding | undefined;
    if (post && boundary) {
      if (posts.has(post)) throw invalid('more than one task claims the same post');
      posts.add(post);
      const at = db
        .query<{ seq: number }, [string, string, string, string]>(
          `SELECT seq FROM board_events WHERE forum=? AND root=?
        AND json_extract(fact,'$.type') IN ('thread.linked','task.created') AND json_extract(fact,'$.channel')=?
        AND json_extract(fact,'$.recordAfter')=? ORDER BY seq DESC LIMIT 1`
        )
        .get(source.forum, task.id, post, boundary);
      if (!at) throw invalid('missing original adoption');
      const binding = { task: task.id, post, boundary, adoption: at.seq };
      bindings.push(binding);
      if (snowflake(post) && snowflake(boundary)) recorded = binding;
    }
    const current = new Map<string, { entry: Entry; notices: boolean }>();
    const messages = new Set<string>();
    const revisions = new Map(
      db
        .query<{ entry: number; latest: number }, [string, string]>(
          "SELECT json_extract(fact,'$.revises') AS entry,MAX(seq) AS latest FROM board_events WHERE forum=? AND root=? AND json_extract(fact,'$.revises') IS NOT NULL AND COALESCE(json_extract(fact,'$.hostOnly'),0)=0 GROUP BY entry"
        )
        .all(source.forum, task.id)
        .map((r) => [r.entry, r.latest])
    );
    const starts = new Map<number, { at: number; actor: string; replyTo?: string; revision: number }>();
    const rows = db
      .query<
        { seq: number; at: number; actor: string; fact: string },
        [string, string]
      >("SELECT seq,at,actor,fact FROM board_events WHERE forum=? AND root=? AND json_extract(fact,'$.type') IN ('message.replied','message.edited','message.deleted') ORDER BY seq")
      .iterate(source.forum, task.id);
    for (const row of rows) {
      const f = JSON.parse(row.fact) as Extract<
        BoardFact,
        { type: 'message.replied' | 'message.edited' | 'message.deleted' }
      >;
      const skip = (reason: string) => deferred.push({ task: task.id, entry: row.seq, reason });
      if (!recorded || row.seq <= recorded.adoption || f.hostOnly) {
        skip('outside current recorded post');
        continue;
      }
      const { post, boundary } = recorded;
      const src = f.source;
      if (f.type === 'message.deleted' && (src || !authorTombstones)) {
        if (src?.channel === post && src.message) {
          const id = src.message;
          const previous = current.get(id)?.entry;
          if (previous) deferred.push({ task: task.id, entry: previous.revision, reason: 'deleted' });
          current.delete(id);
        }
        skip('deleted');
        continue;
      }
      const originalEntry = f.revises ?? row.seq;
      const withdrawn = f.type === 'message.deleted';
      const body: BoardEntry = withdrawn ? { text: '', replyTo: starts.get(originalEntry)?.replyTo } : f;
      let previousRevision: number | undefined;
      if (revisions.has(originalEntry)) {
        if (originalEntry === row.seq && f.type === 'message.replied' && !src)
          starts.set(row.seq, { at: row.at, actor: row.actor, replyTo: body.replyTo, revision: row.seq });
        const first = starts.get(originalEntry);
        if (!first || src || first.actor !== row.actor || first.replyTo !== body.replyTo)
          throw invalid('outgoing revision lost its original author or target');
        previousRevision = first.revision;
        first.revision = row.seq;
        if (revisions.get(originalEntry) !== row.seq) {
          skip('superseded by edit');
          continue;
        }
      }
      const files = (body.files ?? []).map((f) => ({
        ...(f.discordId ? { discordId: f.discordId } : {}),
        ...fileSource(f)
      }));
      let entry: Entry;
      if (src) {
        const id = src.message;
        if (src.channel !== post || !recordedMessage(id, boundary)) {
          skip('outside current recorded post');
          continue;
        }
        const previous = current.get(id)?.entry;
        if (f.type === 'message.edited' && previous) {
          deferred.push({ task: task.id, entry: previous.revision, reason: 'superseded by edit' });
          current.delete(id);
        }
        if (!/^discord:\d{1,20}$/.test(row.actor) || (previous && previous.actor !== row.actor)) {
          skip('unverified Discord author');
          continue;
        }
        if (f.type === 'message.edited' && !previous) {
          skip('missing original revision');
          continue;
        }
        if (f.type === 'message.replied' && messages.has(id)) throw invalid('duplicate Discord source');
        messages.add(id);
        if (src.attachmentIds?.length === files.length && src.attachmentIds.every(snowflake))
          files.forEach((file, i) => {
            file.discordId ??= src.attachmentIds![i];
          });
        entry = {
          ...recorded,
          entry: previous?.entry ?? row.seq,
          recordedAt: previous?.recordedAt ?? row.at,
          ...(src.editedAt ? { editedAt: src.editedAt } : {}),
          revision: row.seq,
          actor: row.actor,
          message: id,
          direction: 'incoming',
          labels: {},
          reactions: {},
          replyTo: src.replyTo ?? null,
          text: body.text,
          files
        };
      } else {
        const sent = outboxDelivery(db, 'board-entry:' + source.forum + ':' + originalEntry, post);
        if (!sent?.delivered || !recordedMessage(sent.message, boundary)) {
          skip('missing settled Discord delivery');
          continue;
        }
        const delivery: Delivery = JSON.parse(sent.payload);
        if (
          (delivery.file?.content ?? delivery.content) !==
            (withdrawn ? withdrawnReplyText : body.text || 'Attached evidence') ||
          delivery.card?.subtitle !== row.actor ||
          !isDeepStrictEqual(
            (delivery.artifacts ?? []).map(fileSource),
            files
          )
        )
          throw invalid('recorded entry differs from its delivered text, author or files');
        if (
          delivery.boardTask?.forum !== source.forum ||
          delivery.boardTask.id !== task.id ||
          delivery.boardTask.entry !== originalEntry
        )
          throw invalid('delivery does not identify the source entry');
        const id = sent.message;
        if (messages.has(id)) throw invalid('two entries claim the same Discord copy');
        messages.add(id);
        const receipt = db
          .query<{ value: string }, [string]>('SELECT value FROM meta WHERE key=?')
          .get('attachments:' + post + ':' + id);
        const uploaded: UploadedFile[] = JSON.parse(receipt?.value ?? '[]');
        if (withdrawn) {
          const selection = { task: task.id, channel: post, boundary, entry: originalEntry };
          if (
            !/^discord:\d{1,20}$/.test(row.actor) ||
            !authorDelivery(delivery, source.forum, selection, row.actor.slice(8)) ||
            delivery.boardTask.contributor.correction?.message !== id ||
            delivery.boardTask.contributor.correction.previous !== previousRevision ||
            delivery.boardTask.replyTo !== body.replyTo ||
            delivery.boardTask.managedReply ||
            delivery.card.footer !== correctionFooter(originalEntry, row.seq, delivery.boardTask.contributor.marker) ||
            delivery.file ||
            !receipt ||
            !isDeepStrictEqual(uploaded, [])
          )
            throw invalid('the author withdrawal has no matching settled Discord tombstone');
        }
        const fullText = delivery.file;
        if (
          fullText &&
          !uploaded.some((f) => f.hash === sha256Hex(fullText.content) && f.name === fullText.name && snowflake(f.id))
        ) {
          skip('missing full-text Discord attachment receipt');
          continue;
        }
        if (
          files.some((file) => {
            const matches = uploaded.filter((a) => sameNamedFile(a, file) && snowflake(a.id));
            if (matches.length !== 1) return true;
            file.discordId = matches[0]!.id;
            return false;
          })
        ) {
          skip('missing Discord attachment receipt');
          continue;
        }
        entry = {
          ...recorded,
          entry: originalEntry,
          ...(withdrawn ? { withdrawn: true } : {}),
          recordedAt: starts.get(originalEntry)?.at ?? row.at,
          ...(f.revises ? { editedAt: row.at } : {}),
          delivery: { revision: sent.revision, generation: sent.generation },
          revision: row.seq,
          message: id,
          actor: row.actor,
          direction: 'outgoing',
          labels: {},
          reactions: {},
          replyTo: body.replyTo ?? null,
          text: body.text,
          files
        };
      }
      current.set(entry.message, { entry, notices: !!body.notices?.length });
    }
    for (const { entry: e, notices } of current.values()) {
      if (notices) {
        deferred.push({ task: task.id, entry: e.revision, reason: 'entry includes file notices' });
        continue;
      }
      let reason = '';
      for (const f of e.files) {
        if (!nativeFileName(f.name) || !Number.isSafeInteger(f.size) || f.size < 1 || f.size > 4 * 1024 * 1024) {
          reason = 'outside native upload limits';
          break;
        }
        const prior = saved.get(e.revision);
        const bytes = blob(db, f);
        const stored =
          prior?.task === e.task &&
          prior.post === e.post &&
          prior.boundary === e.boundary &&
          prior.message === e.message
            ? prior.files.find((a) => sameNamedFile(a, f) && a.size === f.size)
            : undefined;
        if (!bytes && !stored) {
          reason = 'retained file unavailable';
          break;
        }
        f.type = bytes
          ? (detectMediaFormat(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))?.mimeType ??
            'application/octet-stream')
          : stored!.type;
      }
      if (!e.withdrawn && !e.text.trim() && !e.files.length) reason = 'empty revision';
      if (reason) deferred.push({ task: task.id, entry: e.entry, reason });
      else entries.push(e);
    }
  }
  const accepted = new Map(entries.map((e) => [e.entry, e]));
  const facts = db
    .query<{ root: string; actor: string; fact: string }, [string]>(
      `SELECT root,actor,fact FROM board_events WHERE forum=?
    AND json_extract(fact,'$.type') IN ('message.labeled','message.reacted') ORDER BY seq`
    )
    .iterate(source.forum);
  for (const row of facts) {
    const f = JSON.parse(row.fact) as Extract<BoardFact, { type: 'message.labeled' | 'message.reacted' }>;
    const e = accepted.get(f.entry);
    if (!e || e.withdrawn || e.task !== row.root || f.hostOnly) continue;
    if (f.type === 'message.labeled') {
      for (const [key, value] of Object.entries(f.changes)) setAnnotation(e.labels, key, value);
    } else if (
      f.via === 'board' &&
      f.change.kind === 'board' &&
      f.change.copy === '' &&
      f.change.member === row.actor
    ) {
      const { emoji, member, on } = f.change;
      const group = new Set(Object.hasOwn(e.reactions, emoji) ? e.reactions[emoji] : []);
      if (on) group.add(member);
      else group.delete(member);
      setAnnotation(e.reactions, emoji, group.size ? [...group] : null);
    }
  }
  // Catch-up can record a later Discord reply before its parent. Snowflakes give
  // the order the messages existed in the same post, independently of registry sequences.
  entries.sort((a, b) => a.task.localeCompare(b.task) || (BigInt(a.message) < BigInt(b.message) ? -1 : 1));
  deferred.sort((a, b) => a.entry - b.entry);
  return {
    entries,
    deferred,
    bindings,
    authorTombstones,
    fingerprint: sha256Json([entries, deferred, ...(authorTombstones ? ['author-tombstones'] : [])])
  };
}

export async function stageDiscussion(
  db: Database,
  plan: ReturnType<typeof discussionPlan>,
  source: Source,
  mappings: Mapping[],
  authority: BoardAuthority,
  dir: string,
  write: boolean
): Promise<Discussion> {
  const roots = new Map(mappings.map((m) => [m.source, m.upstream])),
    copies: DiscussionCopy[] = [];
  const messages = new Map<string, string>(),
    allFiles = new Set<string>();
  const parentOf = (e: Pick<Entry, 'post' | 'replyTo'>) => e.replyTo ? messages.get(e.post + '/' + e.replyTo) : undefined;
  const matches = (m: MessageView, e: RecordedEntry, root: string) =>
    m.re === root && (m.replyTo ?? null) === (parentOf(e) ?? null) && m.noSync &&
    m.deleted === !!e.withdrawn && m.by.actor === boardPrincipal(e.actor) &&
    isDeepStrictEqual(m.labels, e.withdrawn ? {} : labels(e));
  const post = async (actor: string, path: string, body: unknown, operation: string) => {
    const response = await authority.request(actor, path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    });
    if (!response.ok) throw invalid('native ' + operation + ' returned ' + response.status);
    return response;
  };
  for (const e of plan.entries) {
    const root = roots.get(e.task)!;
    if (write) {
      const ids: string[] = [];
      for (const f of e.files) {
        const bytes = blob(db, f);
        if (!bytes) throw invalid('retained upload disappeared');
        const r = await authority.request(e.actor, '/attachments', {
          method: 'POST',
          headers: { 'x-board-filename': encodeURIComponent(f.name), 'content-type': f.type },
          body: new Uint8Array(bytes)
        });
        if (!r.ok) throw invalid('native upload returned ' + r.status);
        ids.push((await r.json()).attachment.id);
      }
      const response = await post(e.actor, '/messages', {
        id: key(source.forum, e),
        re: parentOf(e) ?? root,
        text: e.withdrawn ? withdrawnReplyText : e.text,
        labels: labels(e),
        noSync: true,
        attachments: ids
      }, 'post');
      const posted: MessageView = (await response.json()).message;
      const path = '/messages/' + posted.id;
      if (e.withdrawn) await post(e.actor, path + '/delete', { revision: Number(posted.id) }, 'author withdrawal');
      for (const [emoji, members] of Object.entries(e.reactions))
        for (const actor of members) await post(actor, path + '/reactions', { emoji }, 'reaction');
    }
    const receipt = await authority.request(e.actor, '/posts/' + key(source.forum, e));
    if (!receipt.ok) throw invalid('native post receipt missing');
    const m: MessageView = (await receipt.json()).message;
    if (
      m.channel !== 'tasks/' + source.forum ||
      !matches(m, e, root) || m.text !== e.text ||
      (m.attachments ?? []).length !== e.files.length
    )
      throw invalid('native receipt differs from the recorded entry');
    const files: DiscussionCopy['files'] = [];
    for (const [i, f] of e.files.entries()) {
      const a = m.attachments![i]!;
      if (a.name !== f.name || a.size !== f.size || a.type !== f.type || allFiles.has(a.id))
        throw invalid('native attachment identity differs');
      const upload = await verifiedNativeUpload(dir, authority, a.id, () => e.actor);
      if (!matchesNativeUpload(upload, f) || upload.type !== a.type)
        throw invalid('native attachment differs from the recorded file');
      files.push({ ...f, native: a.id, type: a.type });
      allFiles.add(a.id);
    }
    messages.set(e.post + '/' + e.message, m.id);
    const { text, ...info } = e;
    copies.push({ ...info, files, native: m.id, textSha256: sha256Hex(text) });
  }
  if (!isDeepStrictEqual((await uploadIds(dir)).sort(), [...allFiles].sort()))
    throw invalid('unexpected parked file inventory');
  // The by-key receipt may still describe the original write. Read the actual threads,
  // including continuations past the first page, to reject edits, removals and extra copies.
  const perTask = Map.groupBy(copies, copy => copy.task);
  for (const map of mappings) {
    const expected = perTask.get(map.source) ?? [];
    let after = map.upstream,
      seen = 0;
    for (;;) {
      const r = await authority.request(
        source.tasks.get(map.source)!.owner,
        '/messages/' + map.upstream + '?' + new URLSearchParams({ after, limit: '100' })
      );
      if (!r.ok) throw invalid('native thread unavailable');
      const list: MessageView[] = (await r.json()).replies;
      for (const m of list) {
        const c = expected[seen++];
        if (
          !c ||
          c.native !== m.id ||
          !matches(m, c, map.upstream) ||
          sha256Hex(m.text) !== c.textSha256 ||
          m.editedAt ||
          (c.withdrawn && m.revision !== Number(c.native) + 1) ||
          !isDeepStrictEqual(
            m.reactions,
            Object.fromEntries(
              Object.entries(c.reactions).map(([emoji, members]) => [emoji, members.map(boardPrincipal)])
            )
          ) ||
          !isDeepStrictEqual(
            m.attachments ?? [],
            c.files.map((f) => ({ id: f.native, name: f.name, type: f.type, size: f.size }))
          )
        )
          throw invalid('cold thread differs from the recorded discussion');
        after = m.id;
      }
      if (list.length < 100) break;
    }
    if (seen !== expected.length) throw invalid('incomplete native thread');
  }
  verifyWithdrawnHistory(dir, source.forum, copies, roots, messages);
  return { copies, deferred: plan.deferred, ...(plan.authorTombstones ? { authorTombstones: true } : {}) };
}

// A native tombstone conceals its original text and attachments on read. Verify what the stage
// actually appended before accepting a cold snapshot, including the author of the removal.
function verifyWithdrawnHistory(
  dir: string,
  forum: string,
  copies: DiscussionCopy[],
  roots: Map<string, string>,
  messages: Map<string, string>
) {
  const tombstones = copies.filter((c) => c.withdrawn);
  if (!tombstones.length) return;
  using journal = new Database(join(dir, 'local.db'), { readonly: true, strict: true });
  const event = journal.query<
    { event_type: string; event_id: string; payload: string; cause: string | null },
    [string, number]
  >('SELECT event_type,event_id,payload,cause FROM a2_events WHERE session_id=? AND idx=?');
  for (const c of tombstones) {
    const id = Number(c.native),
      root = Number(roots.get(c.task));
    const thread = event.get(taskLog, root)?.event_id;
    const post = event.get(taskLog, id),
      removal = event.get(taskLog, id + 1);
    const by = boardAuthor(c.actor);
    const parent = c.replyTo && messages.get(c.post + '/' + c.replyTo);
    if (
      !thread ||
      post?.event_type !== 'message.posted' ||
      post.event_id !== key(forum, c) ||
      post.cause !== null ||
      !isDeepStrictEqual(JSON.parse(post.payload), {
        channel: 'tasks/' + forum,
        text: withdrawnReplyText,
        re: root,
        replyTo: parent ? Number(parent) : null,
        thread,
        labels: labels(c),
        noSync: true,
        by,
        origin: null,
        from: null
      }) ||
      removal?.event_type !== 'message.deleted' ||
      removal.cause !== null ||
      !isDeepStrictEqual(JSON.parse(removal.payload), { id, thread, by, from: null })
    )
      throw invalid('the withdrawn native reply differs from its file-free placeholder or author removal');
  }
}
