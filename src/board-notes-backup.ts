import { registryPath } from './install.js';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MessageView } from '@vercel/board';
import { openBoardAuthority } from './board-authority.js';
import {copyBoardDatabase,copyRegular,present} from './board-backup.js';
import { noteMetadata, readNoteBody } from './board-notes.js';

/** Check a stopped-state backup without opening either original database for writes. */
export async function verifyNotesBackup(source: string) {
  const scratch = await mkdtemp(join(tmpdir(), 'discordex-note-check-'));
  try {
    await copyBoardDatabase(source,scratch);
    const dir = join(scratch, 'board', 'upstream');
    await mkdir(join(scratch, 'board'), { mode: 0o700 });
    if (await present(join(source, 'board', 'upstream'))) await copyRegular(join(source, 'board', 'upstream'), dir);
    const db = new Database(registryPath(scratch), { readonly: true, strict: true });
    try {
      if (db.query<{ quick_check: string }, []>('PRAGMA quick_check').get()?.quick_check !== 'ok')
        throw new Error('Invalid Diswarm SQLite backup.');
      if (!db.query("SELECT 1 FROM sqlite_master WHERE name='bindings' AND type='table'").get())
        throw new Error('Expected a Diswarm state backup.');
      const authority = await openBoardAuthority(dir);
      try {
        const read = (path: string) => authority.request('local:backup', path);
        const hasReceipts = Boolean(
          db.query("SELECT 1 FROM sqlite_master WHERE name='board_note_receipts' AND type='table'").get()
        );
        const receiptScopes = new Set(
          hasReceipts
            ? db
                .query<{ scope: string }, []>('SELECT DISTINCT scope FROM board_note_receipts WHERE version>0')
                .all()
                .map((r) => r.scope)
            : []
        );
        const receiptInputs =
          hasReceipts &&
          db.query<{ actor: string; request: string; input: string }, [string, number]>(
            'SELECT actor,request,input FROM board_note_receipts WHERE scope=? AND version=?'
          );
        const digest = (value: string) => createHash('sha256').update(value).digest('hex');
        if (
          hasReceipts &&
          db
            .query(
              'SELECT 1 FROM board_note_receipts WHERE version IS NULL OR version<0 OR (version=0 AND input<>?) LIMIT 1'
            )
            .get(digest(JSON.stringify([0, digest('')])))
        )
          throw new Error('Invalid empty note acknowledgement.');
        const highest =
          hasReceipts &&
          db.query<{ version: number | null }, [string]>(
            'SELECT MAX(version) AS version FROM board_note_receipts WHERE scope=?'
          );
        let scopes = 0,
          versions = 0,
          bytes = 0;
        let next: string | null = null;
        do {
          const query = new URLSearchParams({ prefix: 'notes/', limit: '100' });
          if (next) query.set('after', next);
          const response = await read('/channels?' + query);
          if (!response.ok) throw new Error('Cannot enumerate notes in the backup.');
          const page = (await response.json()) as { channels: { path: string }[]; next: string | null };
          for (const { path } of page.channels) {
            if (!/^notes\/[^/]+\/[^/]+\/[^/]+$/.test(path)) throw new Error('Invalid notes channel in backup.');
            let cursor = '',
              version = 0;
            for (;;) {
              const list = new URLSearchParams({ channel: path, limit: '100' });
              // An empty "after" returns the newest page. The upstream channel feed starts at 0.
              list.set('after', cursor || '0');
              const entries = await read('/messages?' + list);
              if (!entries.ok) throw new Error('Cannot read the complete note history.');
              const part = (await entries.json()) as { messages: MessageView[]; cursor: string };
              for (const message of part.messages) {
                const note = noteMetadata(message);
                if (message.channel !== path || note.version !== ++version)
                  throw new Error('The backup has a gap in its note versions.');
                await readNoteBody(message, (id) => read('/attachments/' + encodeURIComponent(id)));
                const acknowledgements = receiptInputs ? receiptInputs.all(path, version) : [];
                const change = digest(JSON.stringify([version - 1, note.digest])),
                  unchanged = digest(JSON.stringify([version, note.digest]));
                for (const row of acknowledgements) {
                  if (row.input === unchanged) continue;
                  if (
                    row.input !== change ||
                    row.actor !== note.author ||
                    digest(JSON.stringify([row.actor, row.request])) !== message.labels.request
                  )
                    throw new Error('A saved note differs from its receipt.');
                }
                versions++;
                bytes += note.bytes;
              }
              if (part.messages.length < 100) break;
              if (part.cursor === cursor) throw new Error('The note history cursor did not advance.');
              cursor = part.cursor;
            }
            if (highest && (highest.get(path)?.version ?? 0) > version)
              throw new Error('The backup is missing an acknowledged note revision.');
            receiptScopes.delete(path);
            scopes++;
          }
          if (page.next && page.next === next) throw new Error('The notes channel cursor did not advance.');
          next = page.next;
        } while (next);
        if (receiptScopes.size)
          throw new Error('The backup is missing acknowledged notes. Restore the matching board/upstream directory.');
        return { scopes, versions, bytes };
      } finally {
        await authority.close();
      }
    } finally {
      db.close();
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
