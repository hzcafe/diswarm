import type { Middleware } from '@vercel/board';
import type { Store } from './store.js';

export const archivedMessage = 'This channel is archived. Reopen it to publish new work.';
type Revision = { revision: number; archived: number; actor: string; at: number };
export interface ArchiveChange { actor: string; request: string; expected: number; archived: boolean }

export class ChannelArchives {
  constructor(private readonly store: Store) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_channel_archive_changes(
      space TEXT NOT NULL,path TEXT NOT NULL,revision INTEGER NOT NULL,archived INTEGER NOT NULL,
      actor TEXT NOT NULL,request TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(space,path,revision),UNIQUE(space,actor,request));`);
  }

  state(space: string, path: string) {
    const row = this.store.db
      .query<
        Revision,
        [string, string]
      >('SELECT revision,archived,actor,at FROM board_channel_archive_changes WHERE space=? AND path=? ORDER BY revision DESC LIMIT 1')
      .get(space, path);
    return {
      archived: !!row?.archived,
      revision: row?.revision ?? 0,
      changedBy: row?.actor ?? null,
      changedAt: row?.at ?? null
    };
  }

  paths(space: string) {
    const rows = this.store.db
      .query<{ path: string }, [string]>(
        `
      SELECT path FROM board_channel_archive_changes c WHERE c.space=? AND c.archived=1
      AND NOT EXISTS(SELECT 1 FROM board_channel_archive_changes n WHERE n.space=c.space AND n.path=c.path AND n.revision>c.revision)`
      )
      .all(space);
    return new Set(rows.map((r) => r.path));
  }

  requireOpen(space: string, path: string) {
    if (this.state(space, path).archived) throw new Error(archivedMessage);
  }

  middleware(space: string): Middleware[] {
    const changes = this.store.db.query('SELECT 1 FROM board_channel_archive_changes WHERE space=? LIMIT 1').get(space);
    return changes
      ? [(ctx) => (this.state(space, ctx.write.channel).archived ? ctx.respond(archivedMessage) : ctx.next())]
      : [];
  }

  change(space: string, path: string, { actor, request, expected, archived }: ArchiveChange) {
    if (!Number.isSafeInteger(expected) || expected < 0) throw new Error('Use the channel revision shown by Channel info.');
    return this.store.db
      .transaction(() => {
        const prior = this.store.db
          .query<
            Revision & { path: string },
            string[]
          >('SELECT path,revision,archived,actor,at FROM board_channel_archive_changes WHERE space=? AND actor=? AND request=?')
          .get(space, actor, request);
        if (prior) {
          if (prior.path !== path || !!prior.archived !== archived || prior.revision !== expected + 1)
            {throw new Error('This request was used for a different channel change.');}
          return this.state(space, path);
        }
        const current = this.state(space, path);
        if (current.revision !== expected || current.archived === archived)
          {throw new Error('The channel state changed. Open Channel info again.');}
        this.store.db
          .query(
            'INSERT INTO board_channel_archive_changes(space,path,revision,archived,actor,request,at) VALUES(?,?,?,?,?,?,?)'
          )
          .run(space, path, expected + 1, Number(archived), actor, request, Date.now());
        return this.state(space, path);
      })
      .immediate();
  }
}
