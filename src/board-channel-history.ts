import { uniqueDestination } from './board-references.js';
import { cursorPage } from './pagination.js';
import { addColumns } from './sqlite-columns.js';
import { sha256Hex } from './digest.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Store } from './store.js';
import { archiveThreads, bundleDirectory, linkedFiles, readBundleManifest, storageFileId, verifyHistoryFile, type ChannelManifest } from './msgboard-bundle.js';

type Source = ChannelManifest['source'];
export function historyDocumentChoice(manifest: ChannelManifest, keepDoc: boolean) {
  if (keepDoc) return 'keep target document';
  return manifest.doc ? 'import current source document' : 'no source document';
}
type ImportReceipt = { digest: string; operator: string; imported: number; document: ReturnType<typeof historyDocumentChoice> };
export type ImportedArchive = { manifest: ChannelManifest; keepDoc: boolean };
type Person = ChannelManifest['principals'][number];
type HistoryFile = { id: string; name: string; size: number; sha256: string; contentType: string | null };
type Imported = {
  id: string;
  channel: string;
  author: string;
  text: string;
  replyTo: string | null;
  thread: string | null;
  createdAt: number;
  editedAt: number | null;
  source: Source;
  sourceId: number | null;
  history: true;
  sender: Person;
  attachments: HistoryFile[];
  blocks: [];
  schedule: null;
  reactions: Array<{ author: string; emoji: string; createdAt: number }>;
};
const historical = (id: number | null) => (id === null ? null : 'h' + id);
const archiveAuthor = (p: Person) => p.external_id + ' (imported)';
type Summary = Pick<Imported, 'id' | 'author' | 'text' | 'replyTo'>;
const summaryColumns = "id, json_extract(item,'$.author') author, json_extract(item,'$.text') text, json_extract(item,'$.replyTo') replyTo";
const overview = ({ id, author, text, replyTo }: Summary) => ({ id, author, text, replyTo, deleted: false });
export interface HistoryImport { digest: string; operator: string; manifest: ChannelManifest; keepDoc: boolean }
export interface HistoryPage { after: number | null; limit: number; search?: string }
function known<K, V>(values: Map<K, V>, key: K): V {
  const value = values.get(key);
  if (value === undefined) throw new Error('The imported channel history refers to a missing participant or file.');
  return value;
}
function byName(names: Map<string, string>) {
  const channels = new Map<string, string[]>();
  for (const [path, name] of names) channels.set(name, [...(channels.get(name) ?? []), path]);
  return channels;
}
export class BoardChannelHistory {
  constructor(
    private readonly store: Store,
    private readonly dir: string,
    private readonly forum: string
  ) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_channel_imports(
      space TEXT NOT NULL,channel TEXT NOT NULL,digest TEXT NOT NULL,operator TEXT NOT NULL,
      imported INTEGER NOT NULL,document TEXT NOT NULL,doc TEXT,source TEXT,PRIMARY KEY(space,channel));
      CREATE TABLE IF NOT EXISTS board_channel_history(
      space TEXT NOT NULL,channel TEXT NOT NULL,pos INTEGER NOT NULL,id TEXT NOT NULL,item TEXT NOT NULL,
      PRIMARY KEY(space,channel,pos),UNIQUE(space,channel,id));
      CREATE INDEX IF NOT EXISTS board_history_thread ON board_channel_history(space,channel,json_extract(item,'$.thread'),pos);`);
    addColumns(store.db, 'board_channel_imports', { source: 'TEXT' });
  }

  async related(space: string, source: Source, readable: Set<string>) {
    const rows = this.store.db.query<{channel:string;source:string|null;digest:string},[string,string]>(
      'SELECT channel,source,digest FROM board_channel_imports WHERE space=? AND channel IN (SELECT value FROM json_each(?))'
    ).all(space,JSON.stringify([...readable]));
    const names = new Map<string, string>();
    for (const row of rows) {
      // Older imports keep this same identity in their digest-verified manifest.
      const origin: Source = row.source ? JSON.parse(row.source) :
        (await readBundleManifest(this.dir,this.forum,row.digest)).source;
      if (!row.source) {this.store.db.query(
        'UPDATE board_channel_imports SET source=? WHERE space=? AND channel=? AND digest=? AND source IS NULL'
      ).run(JSON.stringify(origin),space,row.channel,row.digest);}
      if (origin.board_id === source.board_id && origin.board_url.replace(/\/$/, '') === source.board_url.replace(/\/$/, ''))
        {names.set(row.channel, origin.channel_name.toLowerCase());}
    }
    const visible = JSON.stringify(Array.from(names.keys()));
    const matches = this.store.db.query<{ channel: string }, [string, string, string]>(
      'SELECT channel FROM board_channel_history WHERE space=? AND channel IN (SELECT value FROM json_each(?)) AND id=?'
    );
    return {
      channels: byName(names),
      message(id: string, sourceChannel: string) {
        const message = 'h' + id;
        const path = uniqueDestination(matches.all(space, visible, message).map(row => row.channel), sourceChannel);
        return path ? { path, message } : undefined;
      }
    };
  }

  receipt(space: string, path: string) {
    return this.store.db
      .query<ImportReceipt, [string, string]>('SELECT digest,operator,imported,document FROM board_channel_imports WHERE space=? AND channel=?')
      .get(space, path);
  }
  async archive(receipt: ImportReceipt | null) {
    if (!receipt) return undefined;
    const manifest = await readBundleManifest(this.dir, this.forum, receipt.digest);
    return { manifest, directory: bundleDirectory(this.dir, this.forum, receipt.digest), keepDoc: receipt.document === 'keep target document' };
  }
  apply(space: string, channel: string, { digest, operator, manifest: m, keepDoc }: HistoryImport) {
    const people = new Map(m.principals.map((p) => [p.id, p]));
    const files = new Map<string, HistoryFile>();
    function addFile(id: string, name: string, file: Pick<ChannelManifest['attachments'][number], 'size' | 'sha256' | 'content_type'>) {
      files.set(id, { id, name, size: file.size, contentType: file.content_type, sha256: file.sha256 });
    }
    for (const f of m.attachments) addFile(f.id, f.filename || f.id, f);
    m.storage_files.forEach((f, i) => addFile(storageFileId(i), f.path, f));
    const links = linkedFiles(m);
    const common = (person: number, createdAt: number, text: string, refs?: string[]) => {
      const sender = known(people, person);
      return { channel, history: true as const, source: m.source, schedule: null, blocks: [] as [],
        text, createdAt, author: archiveAuthor(sender), sender, attachments: links(text, refs).map(id => known(files, id)) };
    };
    const reactions = Map.groupBy(m.reactions, reaction => reaction.message_id);
    const { root } = archiveThreads(m.messages);
    const doc: Imported | null = !keepDoc && m.doc ? {
      ...common(m.doc.author_id, m.doc.created_at, m.doc.body), id: 'hdoc', sourceId: null,
      editedAt: null, thread: null, replyTo: null, reactions: []
    } : null;
    const ordered = m.messages.toSorted((a, b) => a.created_at - b.created_at || a.seq - b.seq || a.id - b.id);
    this.store.db.transaction(() => {
      this.store.db.query('INSERT INTO board_channel_imports(space,channel,digest,operator,imported,document,doc,source) VALUES(?,?,?,?,?,?,?,?)')
        .run(space, channel, digest, operator, Date.now(), historyDocumentChoice(m, keepDoc), doc && JSON.stringify(doc), JSON.stringify(m.source));
      const insert = this.store.db.query(
        'INSERT INTO board_channel_history(space,channel,pos,id,item) VALUES(?,?,?,?,?)'
      );
      ordered.forEach((msg, i) => {
        const item: Imported = {
          ...common(msg.sender_id, msg.created_at, msg.body, msg.attachments), id: 'h' + msg.id, sourceId: msg.id,
          editedAt: msg.edited_at, replyTo: historical(msg.reply_to), thread: msg.reply_to === null ? null : historical(root(msg.id)),
          reactions: (reactions.get(msg.id) ?? []).map(r => ({
            author: known(people, r.principal_id).external_id, emoji: r.emoji, createdAt: r.created_at
          }))
        };
        insert.run(space, channel, i + 1, item.id, JSON.stringify(item));
      });
    })();
  }
  page(space: string, path: string, { after, limit, search }: HistoryPage) {
    const match = search === undefined ? '' : " AND instr(lower(json_extract(item,'$.text')),lower(?))>0";
    const order = after === null ? 'DESC' : 'ASC';
    const rows = this.store.db.query<Summary & { pos: number }, Array<string | number>>(
      `SELECT pos, ${summaryColumns} FROM board_channel_history WHERE space=? AND channel=? AND pos>?${match} ORDER BY pos ${order} LIMIT ?`
    ).all(space, path, after ?? 0, ...(search === undefined ? [] : [search]), limit);
    if (after === null) rows.reverse();
    return rows.map(({ pos, ...summary }) => ({ cursor: 'h:' + pos, value: { ...summary, channel: path } }));
  }
  threadsPage(space: string, path: string, before: number) {
    const rows = this.store.db.query<
      { id: string; latest: number; text: string; author: string; replies: number; participants: number }, [string, string, number]
    >(`WITH threads AS (
        SELECT coalesce(json_extract(item,'$.thread'),id) root, max(pos) latest, count(*)-1 replies,
          count(DISTINCT json_extract(item,'$.sender.id')) participants
        FROM board_channel_history WHERE space=?1 AND channel=?2 GROUP BY root HAVING max(pos) < ?3
        ORDER BY latest DESC LIMIT 4
      ) SELECT m.id, json_extract(m.item,'$.text') text, json_extract(m.item,'$.author') author,
          t.latest, t.replies, t.participants
        FROM threads t JOIN board_channel_history m ON m.space=?1 AND m.channel=?2 AND m.id=t.root
        ORDER BY t.latest DESC`).all(space, path, before);
    const { items, next } = cursorPage(rows, 3, row => 'h:' + row.latest);
    return { items: items.map(({ id, text, author, replies, participants }) => ({ id, text, author, replies, participants })), next };
  }
  threadPage(space: string, path: string, selected: string, after?: string) {
    const focus = this.message(space, path, selected);
    if (!focus || focus.id === 'hdoc') return null;
    const root = focus.thread ? this.message(space, path, focus.thread) : focus;
    if (!root) return null;
    const latest = after === 'latest';
    const scope: [string, string, string] = [space, path, root.id];
    const where = "FROM board_channel_history WHERE space=? AND channel=? AND json_extract(item,'$.thread')=?";
    let pos = 0;
    if (after && !latest) {
      const previous = this.store.db.query<{ pos: number }, string[]>('SELECT pos ' + where + ' AND id=?').get(...scope, after);
      if (!previous) return null;
      pos = previous.pos;
    }
    const order = latest ? 'DESC LIMIT 3' : 'ASC LIMIT 4';
    const rows = this.store.db.query<Summary, [...typeof scope, number]>(
      `SELECT ${summaryColumns} ${where} AND pos>? ORDER BY pos ${order}`
    ).all(...scope, pos);
    if (latest) rows.reverse();
    const { items, next } = cursorPage(rows, 3, row => row.id);
    const counts = this.threadCounts(root.sender.id, scope, where);
    return { root: overview(root), items: items.map(overview), next, ...counts, parent: focus.replyTo, removed: false, imported: true };
  }
  private threadCounts(sender: number, scope: [string, string, string], where: string) {
    return this.store.db.query<{ replies: number; participants: number }, [number, string, string, string]>(
      "SELECT count(*) replies, 1 + count(DISTINCT CASE WHEN json_extract(item,'$.sender.id') != ? THEN json_extract(item,'$.sender.id') END) participants " + where
    ).get(sender, ...scope) ?? { replies: 0, participants: 1 };
  }
  message(space: string, path: string, id: string): Imported | null {
    const db = this.store.db;
    const row = id === 'hdoc'
      ? db.query<{ item: string | null }, string[]>('SELECT doc AS item FROM board_channel_imports WHERE space=? AND channel=?').get(space, path)
      : db.query<{ item: string }, string[]>('SELECT item FROM board_channel_history WHERE space=? AND channel=? AND id=?').get(space, path, id);
    return row?.item ? JSON.parse(row.item) : null;
  }

  private file(space: string, path: string, messageId: string, fileId: string) {
    const file = this.message(space, path, messageId)?.attachments.find((x) => x.id === fileId);
    if (!file) throw new Error('This Board file is unavailable.');
    const receipt = this.receipt(space, path);
    if (!receipt) throw new Error('This Board file is unavailable.');
    return { ...file, source: join(bundleDirectory(this.dir, this.forum, receipt.digest), file.sha256) };
  }
  async fileResponse(space: string, path: string, messageId: string, fileId: string) {
    const f = this.file(space, path, messageId, fileId);
    await verifyHistoryFile(f.source, f.sha256, f.size);
    return new Response(Bun.file(f.source), {
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(f.size),
        'x-diswarm-sha256': f.sha256
      }
    });
  }
  async download(space: string, path: string, { messageId, fileId }: { messageId: string; fileId: string }, limit: number) {
    const file = this.file(space, path, messageId, fileId);
    if (file.size > limit) throw new Error('This file exceeds the attachment limit.');
    const bytes = await readFile(file.source);
    if (bytes.length !== file.size || sha256Hex(bytes) !== file.sha256)
      {throw new Error('The stored file differs from its verified history receipt.');}
    return { name: file.name, bytes };
  }
}
