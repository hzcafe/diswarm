import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Store } from './store.js';
import { bundleDirectory, linkedFiles, readBundleManifest, verifyHistoryFile, type ChannelManifest } from './msgboard-bundle.js';

type Source = ChannelManifest['source'];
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
  reactions: { author: string; emoji: string; createdAt: number }[];
};
const historical = (id: number | null) => (id === null ? null : 'h' + id);
const archiveAuthor = (p: Person) => p.external_id + ' (imported)';
type Row = { item: string; pos: number };
const decode = (r: Row) => JSON.parse(r.item) as Imported;
export class BoardChannelHistory {
  constructor(
    private store: Store,
    private dir: string,
    private forum: string
  ) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_channel_imports(
      space TEXT NOT NULL,channel TEXT NOT NULL,digest TEXT NOT NULL,operator TEXT NOT NULL,
      imported INTEGER NOT NULL,document TEXT NOT NULL,doc TEXT,source TEXT,PRIMARY KEY(space,channel));
      CREATE TABLE IF NOT EXISTS board_channel_history(
      space TEXT NOT NULL,channel TEXT NOT NULL,pos INTEGER NOT NULL,id TEXT NOT NULL,item TEXT NOT NULL,
      PRIMARY KEY(space,channel,pos),UNIQUE(space,channel,id));
      CREATE INDEX IF NOT EXISTS board_history_thread ON board_channel_history(space,channel,json_extract(item,'$.thread'),pos);`);
    store.db.transaction(() => {
      const columns = store.db.query<{name:string},[]>('PRAGMA table_info(board_channel_imports)').all();
      if (!columns.some(c => c.name === 'source')) store.db.exec('ALTER TABLE board_channel_imports ADD COLUMN source TEXT');
    }).immediate();
  }

  async related(space: string, source: Source, readable: Set<string>) {
    const rows = this.store.db.query<{channel:string;source:string|null;digest:string},[string,string]>(
      'SELECT channel,source,digest FROM board_channel_imports WHERE space=? AND channel IN (SELECT value FROM json_each(?))'
    ).all(space,JSON.stringify([...readable]));
    const matches = new Map<string,Source>();
    for (const row of rows) {
      // Older imports keep this same identity in their digest-verified manifest.
      const origin: Source = row.source ? JSON.parse(row.source) :
        (await readBundleManifest(this.dir,this.forum,row.digest)).source;
      if (!row.source) this.store.db.query(
        'UPDATE board_channel_imports SET source=? WHERE space=? AND channel=? AND digest=? AND source IS NULL'
      ).run(JSON.stringify(origin),space,row.channel,row.digest);
      if (origin.board_id === source.board_id && origin.board_url.replace(/\/$/,'') === source.board_url.replace(/\/$/,'')) matches.set(row.channel,origin);
    }
    return matches;
  }

  receipt(space: string, path: string) {
    return this.store.db
      .query<
        { digest: string; operator: string; imported: number; document: string },
        [string, string]
      >('SELECT digest,operator,imported,document FROM board_channel_imports WHERE space=? AND channel=?')
      .get(space, path);
  }
  apply(space: string, channel: string, digest: string, operator: string, m: ChannelManifest, keepDoc: boolean) {
    const people = new Map(m.principals.map((p) => [p.id, p]));
    const files = new Map<string, HistoryFile>();
    for (const f of m.attachments)
      files.set(f.id, {
        id: f.id,
        name: f.filename || f.id,
        size: f.size,
        contentType: f.content_type,
        sha256: f.sha256
      });
    m.storage_files.forEach((f, i) =>
      files.set('s' + (i + 1), {
        id: 's' + (i + 1),
        name: f.path,
        size: f.size,
        contentType: f.content_type,
        sha256: f.sha256
      })
    );
    const links = linkedFiles(m);
    const attachments = (text: string, refs?: string[]) => links(text, refs).map((id) => files.get(id)!);
    const common = { channel, history: true as const, source: m.source, schedule: null, blocks: [] as [] };
    const reactions = new Map<number, Imported['reactions']>();
    for (const r of m.reactions) {
      if (!reactions.has(r.message_id)) reactions.set(r.message_id, []);
      reactions
        .get(r.message_id)!
        .push({ author: people.get(r.principal_id)!.external_id, emoji: r.emoji, createdAt: r.created_at });
    }
    const messages = new Map(m.messages.map((x) => [x.id, x]));
    const roots = new Map<number, number>();
    function root(id: number) {
      const path: number[] = [];
      let at = id;
      while (!roots.has(at)) {
        path.push(at);
        const parent = messages.get(at)!.reply_to;
        if (parent === null) break;
        at = parent;
      }
      const top = roots.get(at) ?? at;
      for (const n of path) roots.set(n, top);
      return top;
    }
    const doc: Imported | null = keepDoc
      ? null
      : m.doc && {
          ...common,
          id: 'hdoc',
          text: m.doc.body,
          sourceId: null,
          author: archiveAuthor(people.get(m.doc.author_id)!),
          sender: people.get(m.doc.author_id)!,
          createdAt: m.doc.created_at,
          editedAt: null,
          thread: null,
          replyTo: null,
          reactions: [],
          attachments: attachments(m.doc.body)
        };
    const ordered = [...m.messages].sort((a, b) => a.created_at - b.created_at || a.seq - b.seq || a.id - b.id);
    this.store.db.transaction(() => {
      this.store.db
        .query(
          'INSERT INTO board_channel_imports(space,channel,digest,operator,imported,document,doc,source) VALUES(?,?,?,?,?,?,?,?)'
        )
        .run(
          space,
          channel,
          digest,
          operator,
          Date.now(),
          keepDoc ? 'keep target document' : doc ? 'import current source document' : 'no source document',
          doc && JSON.stringify(doc), JSON.stringify(m.source)
        );
      const insert = this.store.db.query(
        'INSERT INTO board_channel_history(space,channel,pos,id,item) VALUES(?,?,?,?,?)'
      );
      ordered.forEach((msg, i) => {
        const sender = people.get(msg.sender_id)!;
        const item: Imported = {
          ...common,
          id: 'h' + msg.id,
          text: msg.body,
          sourceId: msg.id,
          sender,
          author: archiveAuthor(sender),
          createdAt: msg.created_at,
          editedAt: msg.edited_at,
          replyTo: historical(msg.reply_to),
          thread: msg.reply_to === null ? null : historical(root(msg.id)),
          attachments: attachments(msg.body, msg.attachments),
          reactions: reactions.get(msg.id) ?? []
        };
        insert.run(space, channel, i + 1, item.id, JSON.stringify(item));
      });
    })();
  }
  page(space: string, path: string, after: number | null, limit: number, search?: string) {
    const desc = after === null;
    const match = search === undefined ? '' : " AND instr(lower(json_extract(item,'$.text')),lower(?))>0";
    const rows = this.store.db
      .query<
        Row,
        (string | number)[]
      >('SELECT pos,item FROM board_channel_history WHERE space=? AND channel=? AND pos>?' + match + ' ORDER BY pos ' + (desc ? 'DESC' : 'ASC') + ' LIMIT ?')
      .all(space, path, after ?? 0, ...(search === undefined ? [] : [search]), limit);
    return (desc ? rows.reverse() : rows).map((r) => ({ pos: r.pos, item: decode(r) }));
  }
  threadsPage(space: string, path: string, before: number) {
    const rows = this.store.db
      .query<{ root: string; latest: number; replies: number; participants: number }, (string | number)[]>(
        `SELECT coalesce(json_extract(item,'$.thread'),id) root,max(pos) latest,count(*)-1 replies,
         count(DISTINCT json_extract(item,'$.sender.id')) participants FROM board_channel_history
       WHERE space=? AND channel=? GROUP BY root HAVING max(pos) < ? ORDER BY latest DESC LIMIT 4`
      )
      .all(space, path, before);
    const items = rows.slice(0, 3).map((r) => {
      const root = this.message(space, path, r.root)!;
      return {
        id: root.id,
        text: root.text,
        author: root.author,
        replies: r.replies,
        participants: r.participants
      };
    });
    return { items, next: rows.length === 4 ? 'h:' + rows[2]!.latest : null };
  }
  threadPage(space: string, path: string, selected: string, after?: string) {
    const focus = this.message(space, path, selected);
    if (!focus || focus.id === 'hdoc') return null;
    const root = focus.thread ? this.message(space, path, focus.thread) : focus;
    if (!root) return null;
    const latest = after === 'latest';
    let pos = 0;
    if (after && !latest) {
      const row = this.store.db
        .query<
          Row,
          string[]
        >("SELECT pos,item FROM board_channel_history WHERE space=? AND channel=? AND id=? AND json_extract(item,'$.thread')=?")
        .get(space, path, after, root.id);
      if (!row) return null;
      pos = row.pos;
    }
    const where = "FROM board_channel_history WHERE space=? AND channel=? AND json_extract(item,'$.thread')=?";
    const order = latest ? 'DESC LIMIT 3' : 'ASC LIMIT 4';
    const rows = this.store.db
      .query<Row, (string | number)[]>('SELECT pos,item ' + where + ' AND pos>? ORDER BY pos ' + order)
      .all(space, path, root.id, pos);
    const counts = this.store.db
      .query<
        { replies: number; others: number },
        (string | number)[]
      >("SELECT count(*) replies,count(DISTINCT CASE WHEN json_extract(item,'$.sender.id') != ? THEN json_extract(item,'$.sender.id') END) others " + where)
      .get(root.sender.id, space, path, root.id)!;
    const compact = (m: Imported) => ({
      id: m.id,
      author: m.author,
      text: m.text,
      replyTo: m.replyTo,
      deleted: false
    });
    if (latest) rows.reverse();
    const items = rows.slice(0, 3).map((r) => compact(decode(r)));
    return {
      root: compact(root),
      items,
      next: rows.length === 4 ? items[2]!.id : null,
      replies: counts.replies,
      participants: counts.others + 1,
      parent: focus.replyTo,
      removed: false,
      imported: true
    };
  }
  message(space: string, path: string, id: string) {
    if (id === 'hdoc') {
      const row = this.store.db
        .query<{ doc: string | null }, string[]>('SELECT doc FROM board_channel_imports WHERE space=? AND channel=?')
        .get(space, path);
      return row?.doc ? (JSON.parse(row.doc) as Imported) : null;
    }
    const row = this.store.db
      .query<Row, string[]>('SELECT item,pos FROM board_channel_history WHERE space=? AND channel=? AND id=?')
      .get(space, path, id);
    return row && decode(row);
  }
  private file(space: string, path: string, messageId: string, fileId: string) {
    const file = this.message(space, path, messageId)?.attachments.find((x) => x.id === fileId);
    if (!file) throw Error('This Board file is unavailable.');
    const receipt = this.receipt(space, path)!;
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
  async download(space: string, path: string, messageId: string, fileId: string, limit: number) {
    const file = this.file(space, path, messageId, fileId);
    if (file.size > limit) throw Error('This file exceeds the attachment limit.');
    const bytes = await readFile(file.source);
    if (bytes.length !== file.size || createHash('sha256').update(bytes).digest('hex') !== file.sha256)
      throw Error('The stored file differs from its verified history receipt.');
    return { name: file.name, bytes };
  }
}
