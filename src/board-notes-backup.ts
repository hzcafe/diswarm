import { temporaryDirectory } from './temporary-directory.js';
import { hasTable } from './sqlite-columns.js';
import { sha256Hex, sha256Json } from './digest.js';
import { registryPath } from './install.js';
import { Database, type Statement } from 'bun:sqlite';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { openBoardAuthority } from './board-authority.js';
import {copyBoardDatabase,copyRegular,present} from './board-backup.js';
import { noteMessage, noteRevision } from './board-notes.js';

const channelsPage = z.object({ channels: z.array(z.object({ path: z.string() })), next: z.string().nullable() });
const notesPage = z.object({ messages: z.array(noteMessage), cursor: z.string() });

type Receipt = { actor: string; request: string; input: string };
type NoteMessage = z.infer<typeof noteMessage>;
type Check = {
  read: (path: string) => Promise<Response>;
  receiptInputs: Statement<Receipt, [string, number]> | false;
  receiptHeads: Map<string, number>;
  totals: { scopes: number; versions: number; bytes: number };
};

function openReceipts(db: Database) {
  const receiptInputs = hasTable(db, 'board_note_receipts') && db.query<
    Receipt, [string, number]
  >('SELECT actor,request,input FROM board_note_receipts WHERE scope=? AND version=?');
  const receiptHeads = new Map(receiptInputs
    ? db.query<{ scope: string; version: number }, []>(
        'SELECT scope, MAX(version) AS version FROM board_note_receipts WHERE version>0 GROUP BY scope'
      ).all().map(({ scope, version }) => [scope, version] as const)
    : []);
  if (
    receiptInputs &&
    db
      .query(
        'SELECT 1 FROM board_note_receipts WHERE version IS NULL OR version<0 OR (version=0 AND input<>?) LIMIT 1'
      )
      .get(sha256Json([0, sha256Hex('')]))
  )
    {throw new Error('Invalid empty note acknowledgement.');}
  return { receiptInputs, receiptHeads };
}

function checkReceipts(check: Check, message: NoteMessage, note: ReturnType<typeof noteRevision>['metadata']) {
  const acknowledgements = check.receiptInputs ? check.receiptInputs.all(message.channel, note.version) : [];
  const change = sha256Json([note.version - 1, note.digest]);
  const unchanged = sha256Json([note.version, note.digest]);
  for (const row of acknowledgements) {
    if (row.input === unchanged) continue;
    if (
      row.input !== change ||
      row.actor !== note.author ||
      sha256Json([row.actor, row.request]) !== message.labels.request
    )
      {throw new Error('A saved note differs from its receipt.');}
  }
}

async function checkRevision(check: Check, path: string, message: NoteMessage, version: number) {
  const revision = noteRevision(message);
  const note = revision.metadata;
  if (message.channel !== path || note.version !== version)
    {throw new Error('The backup has a gap in its note versions.');}
  await revision.body(id => check.read('/attachments/' + encodeURIComponent(id)));
  checkReceipts(check, message, note);
  check.totals.versions++;
  check.totals.bytes += note.bytes;
}

async function checkHistory(check: Check, path: string) {
  let cursor = '0';
  let version = 0;
  for (;;) {
    const list = new URLSearchParams({ channel: path, limit: '100', after: cursor });
    const entries = await check.read('/messages?' + list);
    if (!entries.ok) throw new Error('Cannot read the complete note history.');
    const part = notesPage.parse(await entries.json());
    for (const message of part.messages) await checkRevision(check, path, message, ++version);
    if (part.messages.length < 100) return version;
    if (part.cursor === cursor) throw new Error('The note history cursor did not advance.');
    cursor = part.cursor;
  }
}

async function checkChannel(check: Check, path: string) {
  if (!/^notes\/[^/]+\/[^/]+\/[^/]+$/.test(path)) throw new Error('Invalid notes channel in backup.');
  const version = await checkHistory(check, path);
  if ((check.receiptHeads.get(path) ?? 0) > version)
    {throw new Error('The backup is missing an acknowledged note revision.');}
  check.receiptHeads.delete(path);
  check.totals.scopes++;
}

async function checkChannels(check: Check) {
  let next: string | null = null;
  do {
    const query = new URLSearchParams({ prefix: 'notes/', limit: '100' });
    if (next) query.set('after', next);
    const response = await check.read('/channels?' + query);
    if (!response.ok) throw new Error('Cannot enumerate notes in the backup.');
    const page = channelsPage.parse(await response.json());
    for (const { path } of page.channels) await checkChannel(check, path);
    if (page.next && page.next === next) throw new Error('The notes channel cursor did not advance.');
    next = page.next;
  } while (next);
}

/** Check a stopped-state backup without opening either original database for writes. */
export async function verifyNotesBackup(source: string) {
  await using scratch = await temporaryDirectory(join(tmpdir(), 'discordex-note-check-'));
  await copyBoardDatabase(source,scratch.path);
  const dir = join(scratch.path, 'board', 'upstream');
  await mkdir(join(scratch.path, 'board'), { mode: 0o700 });
  if (await present(join(source, 'board', 'upstream'))) await copyRegular(join(source, 'board', 'upstream'), dir);
  using db = new Database(registryPath(scratch.path), { readonly: true, strict: true });
  if (db.query<{ quick_check: string }, []>('PRAGMA quick_check').get()?.quick_check !== 'ok')
    {throw new Error('Invalid Diswarm SQLite backup.');}
  if (!hasTable(db, 'bindings'))
    {throw new Error('Expected a Diswarm state backup.');}
  await using authority = await openBoardAuthority(dir);
  const read = (path: string) => authority.request('local:backup', path);
  const check: Check = { read, ...openReceipts(db), totals: { scopes: 0, versions: 0, bytes: 0 } };
  await checkChannels(check);
  if (check.receiptHeads.size)
    {throw new Error('The backup is missing acknowledged notes. Restore the matching board/upstream directory.');}
  return check.totals;
}
