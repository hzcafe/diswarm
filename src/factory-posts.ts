import type { Database } from 'bun:sqlite';
import type { BoardService } from './board-service.js';
import type { FactoryChange, FactoryItem } from './factory.js';
import { ownedPulls } from './factory-publications.js';
import type { PublishPlanPost } from './pipeline-planner.js';
import { RejectedForumPost } from './pipeline-planner.js';

type Destination = { mapping: string; number: number; post: string; task: string };
type Pending = {
  mapping: string;
  number: number;
  title: string;
  post: string | null;
  kind: FactoryItem['kind'];
};

export class FactoryPosts {
  private running?: Promise<void>;

  constructor(
    private db: Database,
    private board: BoardService,
    private mapping: (id: string) => FactoryChange | null,
    private live: (mapping: FactoryChange) => boolean,
    private active: (mapping: FactoryChange) => Promise<boolean>,
    private writable: () => boolean,
    private now: () => number
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS board_factory_posts(mapping TEXT NOT NULL, number INTEGER NOT NULL,
      title TEXT NOT NULL, attempted INTEGER NOT NULL DEFAULT 0, post TEXT UNIQUE, task TEXT UNIQUE,
      retryAt INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(mapping,number));
      CREATE INDEX IF NOT EXISTS board_factory_pending_posts ON board_factory_posts(retryAt) WHERE task IS NULL;`);
  }

  private owned(mapping: string, number: number) {
    return this.db.query(`SELECT 1 FROM (${ownedPulls}) WHERE mapping=? AND number=?`).get(mapping, number);
  }

  enqueue(mapping: FactoryChange, item: FactoryItem) {
    if (mapping.itemPosts && !this.owned(mapping.id, item.number)) {
      // Freeze the original title. A webhook edit during recovery cannot change a retry's task command.
      this.db
        .query('INSERT OR IGNORE INTO board_factory_posts(mapping,number,title) VALUES(?,?,?)')
        .run(mapping.id, item.number, item.title);
    }
  }

  counts(mapping: string) {
    return this.db
      .query<{ waiting: number; linked: number; unconfirmed: number }, [string]>(
        `SELECT count(*) FILTER (WHERE task IS NULL) waiting,count(task) linked,
       count(*) FILTER (WHERE attempted=1 AND post IS NULL) unconfirmed FROM board_factory_posts p
       WHERE p.mapping=? AND NOT EXISTS(SELECT 1 FROM (${ownedPulls}) o WHERE o.mapping=p.mapping AND o.number=p.number)`
      )
      .get(mapping)!;
  }

  destination(mapping: string, number: number) {
    const row = this.db
      .query<
        Destination,
        [string, number]
      >('SELECT mapping,number,post,task FROM board_factory_posts WHERE mapping=? AND number=? AND task IS NOT NULL')
      .get(mapping, number);
    if (!row || this.owned(mapping, number)) return;
    const linked = this.board.inThread(row.post);
    if (linked?.id === row.task && linked.recordAfter === row.post) return row;
  }

  settled() {
    return this.running;
  }

  deliver(publish: PublishPlanPost) {
    return (this.running ??= this.batch(publish).finally(() => {
      this.running = undefined;
    }));
  }

  private async batch(publish: PublishPlanPost) {
    if (!this.writable()) return;
    const rows = this.db
      .query<Pending, [string, number]>(
        `SELECT p.mapping,p.number,p.title,p.post,i.kind
      FROM board_factory_posts p JOIN board_factory_items i ON i.mapping=p.mapping AND i.number=p.number
      JOIN board_factory_changes c ON c.id=p.mapping WHERE p.task IS NULL AND c.forum=? AND p.retryAt<=?
      AND c.revision=(SELECT max(revision) FROM board_factory_changes WHERE forum=c.forum AND repo=c.repo)
      ORDER BY p.retryAt,p.rowid LIMIT 12`
      )
      .all(this.board.tasks.forum, this.now());
    for (const row of rows) {
      if (!this.writable()) return;
      try {
        await this.deliverOne(row, publish);
      } catch (error) {
        if (!this.writable()) return;
        // A definitive HTTP rejection permits a fresh creation. An uncertain send only permits lookup.
        this.db
          .query(
            `UPDATE board_factory_posts SET retryAt=?,attempted=CASE WHEN ? THEN 0 ELSE attempted END
          WHERE mapping=? AND number=? AND task IS NULL`
          )
          .run(this.now() + 60_000, Number(error instanceof RejectedForumPost), row.mapping, row.number);
      }
    }
  }

  private async deliverOne(row: Pending, publish: PublishPlanPost) {
    const mapping = this.mapping(row.mapping);
    if (!mapping || !mapping.reviewer) throw Error('Factory mapping unavailable');
    const actor = mapping.reviewer;
    const check = () => {
      if (!this.writable() || !this.live(mapping) || this.owned(row.mapping, row.number))
        throw Error('Factory forum publication is unavailable.');
    };
    const authorize = async () => {
      check();
      if (!(await this.active(mapping))) throw Error('The Factory mapping lost its operator grant.');
      check();
    };
    await authorize();
    const source = mapping.repository + '#' + row.number;
    const link =
      'https://github.com/' +
      mapping.repository +
      '/' +
      (row.kind === 'pull' ? 'pull' : 'issues') +
      '/' +
      row.number;
    const title = row.title.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim();
    const name = (source + ' · ' + title).slice(0, 100).replace(/[\uD800-\uDBFF]$/u, '').trimEnd();
    let post = row.post;
    if (!post) {
      post = await publish(
        {
          title: name,
          origin: mapping.channel,
          launcher: actor,
          marker: 'Factory · <' + link + '>\n-# Mapping ' + mapping.id,
          buttons: [{ id: 'dx:factory:subject:' + mapping.id + ':activity:1', label: 'View GitHub activity' }]
        },
        () => {
          check();
          return !!this.db
            .query(
              'UPDATE board_factory_posts SET attempted=1 WHERE mapping=? AND number=? AND attempted=0 AND post IS NULL'
            )
            .run(row.mapping, row.number).changes;
        },
        authorize
      );
      if (!/^[1-9]\d{0,19}$/.test(post)) throw Error('Invalid Discord post receipt.');
      check();
      if (
        !this.db
          .query(
            'UPDATE board_factory_posts SET post=? WHERE mapping=? AND number=? AND (post IS NULL OR post=?)'
          )
          .run(post, row.mapping, row.number, post).changes
      )
        throw Error('The Factory post receipt changed.');
    }
    const channel = post;
    const destination = async () => {
      if (!(await this.board.postAccess(actor, channel, 'write')))
        throw Error('The Factory post is unavailable.');
      await authorize();
    };
    const task = await this.board.createTask(
      'discord:' + actor,
      channel,
      {
        action: 'create',
        text: source + ' · ' + title.slice(0, 1500).replace(/[\uD800-\uDBFF]$/u, '') + '\n' + link,
        needs: [],
        channel,
        recordAfter: channel
      },
      false,
      destination
    );
    check();
    if (
      task.channel !== channel ||
      task.recordAfter !== channel ||
      this.board.inThread(channel)?.id !== task.id
    )
      throw Error('Factory task adoption changed.');
    this.db
      .query(
        'UPDATE board_factory_posts SET task=? WHERE mapping=? AND number=? AND post=? AND (task IS NULL OR task=?)'
      )
      .run(task.id, row.mapping, row.number, channel, task.id);
  }
}
