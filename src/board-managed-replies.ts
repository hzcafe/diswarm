import { verifyCorrectionCopy, type CorrectionCopy, type AuthorCorrection } from './board-author-correction.js';
import { replyTip } from './board-reply-tip.js';
import { taskLog } from './board-task-stage.js';
import type { Database } from 'bun:sqlite';
import { detectMediaFormat } from './inbound-media.js';
import { artifactKind, BoardEvidenceFull } from './artifacts.js';
import { confirmedFiles } from './board-publication.js';
import { createHash } from 'node:crypto';
import { stageDiscordUpload, discordUploadTable } from './board-managed-uploads.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { MessageView } from '@vercel/board';
import type { Store } from './store.js';
import type { ArtifactConfig } from './config.js';
import type { BoardEntry, Task, TaskScope } from './board.js';
import type { Artifact, Delivery, PRCheckDelivery, UploadFile } from './types.js';
import { boardPrincipal, type openBoardAuthority } from './board-authority.js';
import { nativeFileName, uploadIds, verifiedNativeUpload } from './board-recovered-files.js';
import { historyPartition } from './board-managed-history.js';
import type { JournalChange } from './board-managed-create.js';
import { card } from './render.js';

type Native = Awaited<ReturnType<typeof openBoardAuthority>>;
export interface ManagedReply {
  audit?:true | PRCheckDelivery;
  after?: { entry: number; native: string };
  action: 'post';
  id: string;
  key: string;
  root: string;
  text: string;
  channel: string | null;
  boundary?: string;
  scope?: TaskScope;
  incoming?: { source: NonNullable<BoardEntry['source']>; notices: string[]; parent?: string };
  files: { native: string; artifact: Artifact; type: string }[];
}
// The native guard counts original posts, including tombstones. Use the journal order and the
// bridge's delivery map so that an out-of-order Gateway arrival cannot substitute a different reply.
export function nativeReplyTip(
  store: Store,
  forum: string,
  task: Task,
  context: {
    journal: Database;
    root: string;
    partition?: string;
    before?: number;
    entryOf: (native: string, event: string) => number | undefined;
  }
) {
  const last = context.journal
    .query<{ idx: number; event_id: string }, [string, number, number]>(
      `SELECT idx,event_id FROM a2_events WHERE session_id=? AND idx<? AND event_type='message.posted'
     AND json_extract(payload,'$.re')=? ORDER BY idx DESC LIMIT 1`
    )
    .get(taskLog, context.before ?? Number.MAX_SAFE_INTEGER, Number(context.root));
  const native = last ? String(last.idx) : context.root;
  const selected = last ? context.entryOf(native, last.event_id) : 'root';
  if (selected === undefined) throw new Error('The latest native reply is outside the mapped task discussion.');
  const tip = replyTip(store.db, forum, task, context.partition, selected);
  return { tip, condition: { entry: tip.entry, native } };
}
export function discordObservationMatches(
  request: string,
  digest: string,
  task: string,
  source: NonNullable<BoardEntry['source']>
) {
  // Older bridge receipts key the observation on its Discord ID and edit timestamp. The native message binds its file IDs.
  const { attachmentIds, ...identity } = source;
  const input = { action: 'discord-post', task, source: identity };
  return (
    request === 'discord-message:' + source.message + ':' + (source.editedAt ?? 0) &&
    createHash('sha256').update(JSON.stringify(input)).digest('hex') === digest
  );
}
// Keep the visible Discord identity on the canonical native message. The snapshot digest binds
// notices and original text even for an attachment-only message that could not be downloaded.
export function replyContent(c: ManagedReply) {
  if (!c.incoming)
    return {
      text: c.text,
      labels: c.after
        ? { 'discordex.after-entry': String(c.after.entry), 'discordex.after-native': c.after.native }
        : {}
    };
  const { source, notices } = c.incoming;
  const observedIds = c.files.map((f) => f.artifact.discordId);
  const snapshot = JSON.stringify([
    c.text,
    notices,
    source.editedAt ?? null,
    ...(source.attachmentIds ? [source.attachmentIds] : []),
    ...(observedIds.some(Boolean) ? [observedIds] : [])
  ]);
  return {
    text: [c.text, ...notices].filter(Boolean).join('\n'),
    labels: {
      'discord.post': source.channel,
      'discord.message': source.message,
      'discord.boundary': c.boundary!,
      'discord.snapshot': createHash('sha256').update(snapshot).digest('hex'),
      ...(source.replyTo ? { 'discord.reply-to': source.replyTo } : {})
    }
  };
}

function replyFact(c: ManagedReply, actor: string, files: Artifact[]) {
  const entry = {
    type: 'message.replied' as const,
    text: c.text,
    ...(files.length ? { files } : {}),
    ...(c.after ? { after: c.after.entry } : {})
  };
  if (!c.incoming) return entry;
  const { source, notices, parent } = c.incoming;
  if (
    !/^discord:\d{1,20}$/.test(actor) ||
    source.channel !== c.channel ||
    !/^\d{1,20}$/.test(source.message) ||
    !c.boundary ||
    BigInt(source.message) <= BigInt(c.boundary) ||
    (source.replyTo !== undefined && !/^\d{1,20}$/.test(source.replyTo)) ||
    (parent && !source.replyTo) ||
    (source.editedAt !== undefined && (!Number.isSafeInteger(source.editedAt) || source.editedAt < 0))
  )
    throw new Error('Invalid Discord source on the native task reply.');
  return { ...entry, source, ...(notices.length ? { notices } : {}) };
}
export const replyTables = discordUploadTable + `CREATE TABLE IF NOT EXISTS board_managed_uploads (
  forum TEXT,ticket TEXT,actor TEXT,name TEXT,hash TEXT,native TEXT,
  PRIMARY KEY(forum,ticket,actor,name,hash));
  CREATE TABLE IF NOT EXISTS board_managed_reply_inputs (
  forum TEXT,ticket TEXT,actor TEXT,request TEXT,digest TEXT NOT NULL,binding TEXT NOT NULL,files TEXT NOT NULL,PRIMARY KEY(forum,ticket,actor,request));
  CREATE TABLE IF NOT EXISTS board_managed_replies (
  forum TEXT,ticket TEXT,entry INTEGER,id TEXT,event TEXT NOT NULL,post TEXT,boundary TEXT,
  payload TEXT,message TEXT,delivered INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,retry_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(forum,ticket,entry),UNIQUE(forum,ticket,event));
  CREATE TABLE IF NOT EXISTS board_managed_corrections(forum TEXT NOT NULL,ticket TEXT NOT NULL,entry INTEGER NOT NULL,digest TEXT NOT NULL,files TEXT,PRIMARY KEY(forum,ticket,entry));
  CREATE INDEX IF NOT EXISTS board_managed_reply_queue ON board_managed_replies(forum,ticket,retry_at,entry) WHERE delivered=0;
  CREATE INDEX IF NOT EXISTS board_managed_discord_message ON board_managed_replies(forum,ticket,post,message) WHERE delivered=1;`;

type ReplyKey = readonly [string, string, string, string];
type ReplyBinding = Pick<ManagedReply, 'channel' | 'boundary' | 'scope'> & { observation?: string };

function retainUpload(store: Store, key: string, file: UploadFile, limits: ArtifactConfig) {
  if (
    !store.saveArtifact(
      key,
      key,
      JSON.stringify({ name: file.name }),
      file.hash,
      file.data,
      limits.cacheBytes,
      Date.now() + limits.retentionDays * 86400000
    )
  )
    throw new BoardEvidenceFull('Board evidence storage is full');
}

// Freeze the selected file before the upload service can accept it and lose the acknowledgement.
export async function replyInputs(
  store: Store,
  key: ReplyKey,
  digest: string,
  binding: ReplyBinding,
  read: () => Promise<UploadFile[]>,
  limits: ArtifactConfig
) {
  const prior = store.db
    .query<
      { digest: string; binding: string; files: string },
      [string, string, string, string]
    >('SELECT digest,binding,files FROM board_managed_reply_inputs WHERE forum=? AND ticket=? AND actor=? AND request=?')
    .get(...key);
  const audience = JSON.stringify(binding);
  if (prior) {
    if (prior.digest !== digest || prior.binding !== audience)
      throw new Error('The original evidence request or audience has changed.');
    const expected = JSON.parse(prior.files) as Artifact[];
    const saved = expected.map((a) => ({ ...a, data: store.artifactBlob(a.hash) }));
    if (saved.every((f): f is UploadFile => f.data !== undefined)) return saved;
    const files = await read();
    if (
      !isDeepStrictEqual(
        expected,
        files.map(({ data, ...f }) => f)
      )
    )
      throw new Error('The original evidence bytes are unavailable.');
    return files;
  }
  const files = await read();
  if (files.length)
    store.db
      .transaction(() => {
        const metadata = files.map(({ data, ...f }) => f);
        for (const f of files) {
          validateUpload(f, limits);
          retainUpload(store, 'native-upload:' + JSON.stringify([key[0], key[1], key[2], f.name, f.hash]), f, limits);
        }
        store.db
          .query(
            'INSERT INTO board_managed_reply_inputs(forum,ticket,actor,request,digest,binding,files) VALUES(?,?,?,?,?,?,?)'
          )
          .run(...key, digest, audience, JSON.stringify(metadata));
      })
      .immediate();
  return files;
}

function validateUpload(file: UploadFile, limits: ArtifactConfig) {
  const { data, name, hash, size } = file;
  if (
    !limits.enabled ||
    !nativeFileName(name) ||
    size !== data.length ||
    !size ||
    size > Math.min(4 * 1024 * 1024, limits.maxFileBytes, limits.maxTotalBytes) ||
    createHash('sha256').update(data).digest('hex') !== hash
  )
    throw new Error('The evidence exceeds the native upload limit or has invalid metadata.');
}

export async function stageReplyFile(
  store: Store,
  forum: string,
  ticket: string,
  actor: string,
  file: UploadFile,
  native: Native,
  writer: string,
  limits: ArtifactConfig,
  discord?: { secret: string; source: NonNullable<BoardEntry['source']> }
) {
  const { data, name, hash, kind, size } = file;
  validateUpload(file, limits);
  if (discord && file.discordId)
    return stageDiscordUpload(store, forum, ticket, actor, file, native, writer, discord.secret, discord.source);
  const key = [forum, ticket, actor, name, hash] as const;
  const row = store.db
    .query<
      { native: string | null },
      [string, string, string, string, string]
    >('SELECT native FROM board_managed_uploads WHERE forum=? AND ticket=? AND actor=? AND name=? AND hash=?')
    .get(...key);
  let id = row?.native;
  if (row && !id) {
    // The stock uploader chooses the ID. Inspect its inventory after an uncertain response.
    for (const candidate of await uploadIds(writer)) {
      const meta = JSON.parse(
        await readFile(join(writer, 'local', 'board', 'attachments', candidate + '.json'), 'utf8')
      );
      if (meta.uploadedBy !== boardPrincipal(actor) || meta.name !== name || meta.size !== size) continue;
      const saved = await verifiedNativeUpload(writer, native, candidate, () => actor);
      if (saved.digest === hash) {
        id = candidate;
        break;
      }
    }
  }
  if (!id) {
    if (!row)
      store.db.query('INSERT INTO board_managed_uploads(forum,ticket,actor,name,hash) VALUES(?,?,?,?,?)').run(...key);
    const uploaded = await native.upload(actor, {
      method: 'POST',
      headers: {
        'x-board-filename': encodeURIComponent(name),
        'content-type': detectMediaFormat(data)?.mimeType ?? 'application/octet-stream'
      },
      body: new Uint8Array(data)
    });
    if (!uploaded.ok) throw new Error('Native evidence upload returned HTTP ' + uploaded.status);
    id = String((await uploaded.json()).attachment.id);
  }
  const saved = await verifiedNativeUpload(writer, native, id, () => actor);
  if (saved.name !== name || saved.bytes.length !== size || saved.digest !== hash)
    throw new Error('The native attachment differs from the supplied evidence.');
  if (row?.native !== id)
    store.db
      .query('UPDATE board_managed_uploads SET native=? WHERE forum=? AND ticket=? AND actor=? AND name=? AND hash=?')
      .run(id, ...key);
  return { native: id, artifact: { name, hash, kind, size }, type: saved.type };
}

function checkReplyGrant(actor: string, task: Task, c: ManagedReply, at: number) {
  if (actor.startsWith('agent:')) {
    const scope =
      task.state === 'claimed' && task.holder === actor && task.until! > at
        ? task.leaseScope
        : task.assignee === actor
          ? task.assignmentScope
          : undefined;
    if (!c.scope || !isDeepStrictEqual(c.scope, scope))
      throw new Error('The managed evidence differs from its task grant.');
  } else if (c.scope) throw new Error('Unexpected task grant for the managed reply.');
}

export function recordManagedReply(
  store: Store,
  forum: string,
  ticket: string,
  origin: string,
  actor: string,
  c: ManagedReply,
  task: Task,
  row: JournalChange,
  m: MessageView
) {
  const by = { actor: boardPrincipal(actor), principal: boardPrincipal(actor), profile: null };
  const files = c.files.map((f) => f.artifact);
  const attachments = c.files.map(({ native, artifact, type }) => ({
    id: native,
    name: artifact.name,
    type,
    size: artifact.size
  }));
  const p = JSON.parse(row.payload);
  const { text, labels } = replyContent(c);
  const parent = c.incoming?.parent ?? null;
  if (
    !store.db.inTransaction ||
    row.event_type !== 'message.posted' ||
    row.event_id !== c.key ||
    m.id !== String(row.idx) ||
    m.channel !== 'tasks/' + forum ||
    m.re !== c.root ||
    m.replyTo !== parent ||
    m.deleted ||
    m.editedAt ||
    !m.noSync ||
    m.links.length ||
    m.origin ||
    m.from ||
    m.schedule ||
    !isDeepStrictEqual(m.labels, labels) ||
    m.text !== text ||
    m.revision !== row.idx ||
    !isDeepStrictEqual(m.by, by) ||
    !isDeepStrictEqual(m.attachments, attachments) ||
    p.channel !== m.channel ||
    p.thread !== m.thread ||
    String(p.re) !== c.root ||
    (p.replyTo == null ? null : String(p.replyTo)) !== parent ||
    p.text !== text ||
    !p.noSync ||
    p.origin ||
    p.from ||
    p.schedule ||
    p.links?.length ||
    !isDeepStrictEqual(p.labels ?? {}, labels) ||
    !isDeepStrictEqual(p.attachments ?? [], attachments) ||
    !isDeepStrictEqual(p.by, by) ||
    task.id !== c.id ||
    c.channel !== task.channel ||
    c.boundary !== task.recordAfter
  )
    throw new Error('The native reply differs from its accepted author, evidence or task post.');
  checkReplyGrant(actor, task, c, row.created_at);
  const fact = replyFact(c, actor, files);
  const seq = Number(
    store.db
      .query('INSERT INTO board_events(forum,root,actor,at,fact) VALUES(?,?,?,?,?)')
      .run(
        historyPartition(forum, ticket),
        c.id,
        actor,
        row.created_at,
        JSON.stringify({ ...fact, nativePosition: row.idx, nativeEvent: row.event_id })
      ).lastInsertRowid
  );
  const delivery = replyDelivery(forum, origin, actor, c, task, seq, m.id);
  store.db
    .query(
      'INSERT INTO board_managed_replies(forum,ticket,entry,id,event,post,boundary,payload,delivered,message) VALUES(?,?,?,?,?,?,?,?,?,?)'
    )
    .run(
      forum,
      ticket,
      seq,
      c.id,
      c.key,
      c.channel,
      c.boundary ?? null,
      delivery ? JSON.stringify(delivery) : null,
      delivery ? 0 : 1,
      c.incoming?.source.message ?? null
    );
  return { seq };
}

export function replyDelivery(
  forum: string,
  origin: string,
  actor: string,
  c: ManagedReply,
  task: Task,
  seq: number,
  native: string
): Delivery | undefined {
  const files = c.files.map((f) => f.artifact);
  if (c.channel && c.boundary && !c.incoming) {
    const marker = c.key;
    return {
      ...card(
        c.text || 'Attached evidence',
        { title: 'Task reply', subtitle: actor, footer: 'Board reply ' + seq + ' · ' + marker },
        'reply.txt'
      ),
      artifacts: files,
      boardTask: {
        forum,
        id: c.id,
        state: task.state,
        entry: seq,
        scopedNonce: true,
        managedReply: { origin, native, recordAfter: c.boundary, marker },
        ...(c.audit && /^discord:\d{1,20}$/.test(actor) ? {audit:{member:actor.slice(8),recordAfter:c.boundary,marker,
          ...(c.audit !== true && {checkIn:c.audit})}} : {}),
        ...(c.after && /^discord:\d{1,20}$/.test(actor)
          ? { contributor: { member: actor.slice(8), recordAfter: c.boundary, marker } }
          : {}),
        ...(c.scope ? { assigned: { actor, scope: c.scope, recordAfter: c.boundary, marker } } : {})
      }
    };
  }
}

export function recoverManagedReply(
  store: Store,
  forum: string,
  ticket: string,
  origin: string,
  actor: string,
  task: Task,
  row: JournalChange,
  m: MessageView,
  add: (fact: { type: 'message.replied' } & BoardEntry) => number,
  previousCondition: () => NonNullable<ManagedReply['after']>
) {
  const receipt = store.db
    .query<
      {
        entry: number;
        actor: string;
        request: string;
        digest: string;
        command: string;
        response: string;
        post: string | null;
        boundary: string | null;
        payload: string | null;
        message: string | null;
        delivered: number;
      },
      [string, string, string]
    >(
      `SELECT p.entry,p.post,p.boundary,p.payload,p.message,p.delivered,r.actor,r.command,r.request,r.digest,r.response FROM board_managed_replies p
    JOIN board_managed_requests r ON r.forum=p.forum AND r.ticket=p.ticket AND r.event=p.event WHERE p.forum=? AND p.ticket=? AND p.event=?`
    )
    .get(forum, ticket, row.event_id);
  const invalid = () =>
    new Error('The managed evidence differs from its native message, task grant or Discord receipt.');
  if (
    !receipt ||
    !receipt.delivered ||
    actor !== receipt.actor ||
    m.by.actor !== boardPrincipal(actor) ||
    m.by.principal !== m.by.actor ||
    m.by.profile ||
    m.deleted ||
    m.editedAt ||
    m.revision !== row.idx
  )
    throw invalid();
  const c = JSON.parse(receipt.command) as ManagedReply;
  const { text, labels } = replyContent(c);
  if (
    c.action !== 'post' ||
    (c.incoming && !discordObservationMatches(receipt.request, receipt.digest, task.id, c.incoming.source)) ||
    c.key !== row.event_id ||
    c.id !== task.id ||
    c.root !== m.re ||
    text !== m.text ||
    !isDeepStrictEqual(m.labels, labels) ||
    (c.incoming?.parent ?? null) !== m.replyTo ||
    c.channel !== task.channel ||
    c.boundary !== task.recordAfter ||
    receipt.post !== task.channel ||
    receipt.boundary !== (task.recordAfter ?? null) ||
    c.files.length !== m.attachments.length ||
    receipt.entry !== JSON.parse(receipt.response).seq
  )
    throw invalid();
  checkReplyGrant(actor, task, c, row.created_at);
  if (c.after && !isDeepStrictEqual(c.after,previousCondition()))
    throw new Error('The guarded reply no longer identifies the reviewed native message.');
  if (
    m.replyTo &&
    !store.db
      .query(
        'SELECT 1 FROM board_native_discussion_copies WHERE forum=? AND authority=? AND native=? AND task=? AND channel=? AND boundary=? AND message=?'
      )
      .get(forum, origin, m.replyTo, task.id, task.channel!, task.recordAfter!, c.incoming!.source.replyTo!)
  )
    throw invalid();
  const files: Artifact[] = [];
  for (const [i, a] of m.attachments.entries()) {
    const saved = store.db
      .query<
        { bytes: Uint8Array; sha256: string },
        [string, string, string, string, string, string, number]
      >('SELECT bytes,sha256 FROM board_native_files WHERE forum=? AND authority=? AND id=? AND owner=? AND name=? AND type=? AND size=?')
      .get(forum, origin, a.id, actor, a.name, a.type, a.size);
    if (!saved || a.id !== c.files[i]?.native || a.type !== c.files[i]?.type) throw invalid();
    const discordId = c.files[i]!.artifact.discordId;
    if (discordId && !c.incoming?.source.attachmentIds?.includes(discordId)) throw invalid();
    const file = {
      ...(discordId ? { discordId } : {}),
      name: a.name,
      size: a.size,
      hash: saved.sha256,
      kind: c.incoming ? ('file' as const) : artifactKind(a.name, Buffer.from(saved.bytes))
    };
    if (!isDeepStrictEqual(file, c.files[i]!.artifact)) throw invalid();
    files.push(file);
    store.db
      .query('INSERT OR IGNORE INTO artifact_blobs(hash,content,touchedAt) VALUES(?,?,?)')
      .run(file.hash, saved.bytes, row.created_at);
  }
  const seq = add(replyFact(c, actor, files));
  if (seq !== receipt.entry) throw invalid();
  const payload = replyDelivery(forum, origin, actor, c, task, seq, m.id);
  if (payload && task.channel) {
    if (
      !receipt.message ||
      !/^\d{1,20}$/.test(receipt.message) ||
      BigInt(receipt.message) <= BigInt(task.recordAfter!) ||
      !isDeepStrictEqual(JSON.parse(JSON.stringify(payload)), JSON.parse(receipt.payload ?? 'null')) ||
      !confirmedFiles(store, task.channel, receipt.message, payload)
    )
      throw invalid();
    const key = 'board-entry:' + forum + ':' + seq;
    store.db
      .query('INSERT INTO outbox(key,channel,message,payload,pending,firstSendRevision) VALUES(?,?,?,?,0,1)')
      .run(key, task.channel, receipt.message, JSON.stringify(payload));
    for (const f of files) store.saveArtifactResult(key + ':' + f.hash, key, JSON.stringify({ name: f.name }), f.hash);
  } else if (receipt.message !== (c.incoming?.source.message ?? null) || receipt.payload) throw invalid();
  if (receipt.message)
    store.db
      .query(
        'INSERT INTO board_native_discussion_copies(forum,authority,native,task,entry,revision,channel,message,boundary,direction) VALUES(?,?,?,?,?,?,?,?,?,?)'
      )
      .run(
        forum,
        origin,
        m.id,
        task.id,
        seq,
        seq,
        task.channel,
        receipt.message,
        task.recordAfter!,
        c.incoming ? 'incoming' : 'outgoing'
      );
  return seq;
}

export type ReplySender = (
  channel: string,
  payload: Delivery,
  retry: boolean,
  message: string | null
) => Promise<{ id: string; complete: boolean }>;

export async function deliverPendingReply(
  store: Store,
  forum: string,
  ctx: { ticket: string; native: Native; writer: string },
  limits: ArtifactConfig,
  send: ReplySender
) {
  const next = store.db
    .query<
      CorrectionCopy & { attempts: number },
      [string, string, number]
    >(
      `SELECT r.* FROM board_managed_replies r WHERE r.forum=? AND r.ticket=? AND r.delivered=0 AND r.retry_at<=?
           AND NOT EXISTS (SELECT 1 FROM board_managed_cards c WHERE c.forum=r.forum AND c.ticket=r.ticket AND c.id=r.id AND c.message IS NULL)
           ORDER BY r.entry LIMIT 1`
    )
    .get(forum, ctx.ticket, Date.now());
  if (!next) return;
  const key = [forum, ctx.ticket, next.entry] as const;
  const payload: Delivery = JSON.parse(next.payload);
  store.db
    .query(
      'UPDATE board_managed_replies SET attempts=attempts+1,retry_at=?+MIN(300000,1000*(1<<MIN(attempts,9))) WHERE forum=? AND ticket=? AND entry=?'
    )
    .run(Date.now(), ...key);
  const record = store.db
    .query<
      { actor: string; command: string },
      string[]
    >('SELECT actor,command FROM board_managed_requests WHERE forum=? AND ticket=? AND event=? AND response IS NOT NULL')
    .get(forum, ctx.ticket, next.event);
  if (!record) throw new Error('Missing native reply request.');
  const command = JSON.parse(record.command) as ManagedReply | AuthorCorrection;
  if (command.action === 'correct-reply') verifyCorrectionCopy(store, forum, ctx.ticket, next, false);
  else if (command.action !== 'post' || payload.boardTask?.contributor?.correction)
    throw new Error('The delivery differs from its native reply request.');
  for (const a of payload.artifacts ?? []) {
    if (!limits.enabled || a.size > Math.min(limits.maxFileBytes, limits.maxTotalBytes))
      throw new Error('Current Discord file sharing settings do not permit this evidence.');
    if (store.artifactBlob(a.hash)) continue;
    const source = command.files.find((f) => f.artifact.hash === a.hash);
    if (!source) throw new Error('Missing native attachment binding.');
    const file = await verifiedNativeUpload(ctx.writer, ctx.native, source.native, () => record.actor);
    if (file.digest !== a.hash || file.name !== a.name || file.bytes.length !== a.size)
      throw new Error('Native attachment differs from the pending delivery.');
    const pin = 'board-entry:' + forum + ':' + next.entry;
    if (
      !store.saveArtifact(
        pin + ':' + a.hash,
        pin,
        JSON.stringify({ name: a.name }),
        a.hash,
        file.bytes,
        limits.cacheBytes,
        Date.now() + limits.retentionDays * 86400000
      )
    )
      throw new Error('Board evidence storage is full');
  }
  const sent = await send(next.post, payload, next.attempts > 0, next.message);
  if (
    !/^\d{1,20}$/.test(sent.id) ||
    BigInt(sent.id) <= BigInt(next.boundary) ||
    (next.message && sent.id !== next.message)
  )
    throw new Error('Invalid Discord evidence receipt.');
  const files = sent.complete ? confirmedFiles(store, next.post, sent.id, payload) : undefined;
  const complete = !!files;
  store.db
    .transaction(() => {
      if (files && command.action === 'correct-reply')
        store.db
          .query('UPDATE board_managed_corrections SET files=? WHERE forum=? AND ticket=? AND entry=?')
          .run(JSON.stringify(files), ...key);
      store.db
        .query('UPDATE board_managed_replies SET message=?,delivered=? WHERE forum=? AND ticket=? AND entry=?')
        .run(sent.id, complete ? 1 : 0, ...key);
    })
    .immediate();
  if (!complete) throw new Error('The Discord evidence is awaiting confirmed attachments.');
  return true;
}
