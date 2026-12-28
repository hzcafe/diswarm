import { activityMentions, mentionedRecipients, taskWorkers } from './board-activity-mentions.js';
import { activityPage, type ActivityQuery, type ActivityScope, type ActivityView } from './board-activity-page.js';
import type { Task, TaskBoard } from './board.js';
import type { Store } from './store.js';
import type { ReactionChange } from './board-reactions.js';
export { activityMentions } from './board-activity-mentions.js';

export { activityViews, type ActivityItem, type ActivityScope, type ActivityView } from './board-activity-page.js';
export const followModes = ['auto', 'follow', 'mute'] as const;
export type FollowMode = (typeof followModes)[number];
export interface ActivityPanel {
  kind: 'activity';
  view: ActivityView;
  task: string;
  head: number;
  next: number | null;
  shown: number[];
  scopes: ActivityScope[];
  chatHead?:number;
  directPositions?:Array<import('./board-direct-messages.js').DMPosition>;
  subscription?: { id: string; boundary: number; revision: number };
}

export interface ActivityPost { entry: number; seq: number; actor: string; text: string; edit?: boolean }
export type { ActivityQuery } from './board-activity-page.js';
interface Recording {
  task: Task; scope: ActivityScope; post: ActivityPost; previous: Array<{ recipient: string }>;
  direct: Set<string>; followed: Set<string>; workers: Set<string>;
}

export class BoardActivity {
  private readonly baseline: number;
  constructor(
    private readonly store: Store,
    private readonly tasks: TaskBoard,
    private readonly ownsAgent: (owner: string, id: string) => boolean,
    private readonly now: () => number
  ) {
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS board_activity_subscriptions(forum TEXT,root TEXT,boundary INTEGER,actor TEXT,
      mode TEXT NOT NULL,revision INTEGER NOT NULL,participated INTEGER NOT NULL,PRIMARY KEY(forum,root,boundary,actor));
      CREATE TABLE IF NOT EXISTS board_activity_seeds(forum TEXT,root TEXT,boundary INTEGER,PRIMARY KEY(forum,root,boundary));
      CREATE TABLE IF NOT EXISTS board_activity_messages(forum TEXT,root TEXT,entry INTEGER,revision INTEGER NOT NULL,
        PRIMARY KEY(forum,root,entry));
      CREATE TABLE IF NOT EXISTS board_activity_items(forum TEXT,recipient TEXT,root TEXT,boundary INTEGER,entry INTEGER,
        kind TEXT,actor TEXT,emoji TEXT,event INTEGER NOT NULL,followed INTEGER NOT NULL,mentioned INTEGER NOT NULL,seen INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(forum,recipient,root,boundary,entry,kind,actor,emoji));
      CREATE INDEX IF NOT EXISTS board_activity_feed ON board_activity_items(forum,recipient,event);
      CREATE INDEX IF NOT EXISTS board_activity_source ON board_activity_items(forum,root,entry);`);
    const key = 'board-activity-start:' + tasks.forum;
    this.baseline = Number(store.getMeta(key) ?? tasks.lastSequence());
    if (store.getMeta(key) === null) store.setMeta(key, String(this.baseline));
  }
  anchor(seq: number) {
    if (seq === 0) return null;
    const event = this.store.db
      .query<
        { root: string; actor: string; at: number; fact: string },
        [string, number]
      >('SELECT root,actor,at,fact FROM board_events WHERE forum=? AND seq=?')
      .get(this.tasks.forum, seq);
    if (!event) throw new Error('The Activity checkpoint is unavailable after a Board restore.');
    return event;
  }
  scope(task: Task): ActivityScope {
    return { id: task.id, boundary: this.tasks.discussionBoundary(task), channel: task.channel };
  }
  private seed(task: Task, scope: ActivityScope) {
    if (task.cursor > this.baseline || scope.boundary > this.baseline) return;
    const { forum } = this.tasks;
    if (
      !this.store.db
        .query('INSERT OR IGNORE INTO board_activity_seeds VALUES(?,?,?)')
        .run(forum, task.id, scope.boundary).changes
    )
      {return;}
    this.store.db
      .query(
        `INSERT OR IGNORE INTO board_activity_subscriptions
      SELECT DISTINCT forum,root,?,actor,'auto',0,1 FROM board_events WHERE forum=? AND root=? AND seq>? AND seq<=?
      AND json_extract(fact,'$.type')='message.replied'`
      )
      .run(scope.boundary, forum, task.id, scope.boundary, this.baseline);
  }
  subscription(actor: string, task: Task) {
    const scope = this.scope(task);
    this.seed(task, scope);
    const sub = this.store.db
      .query<
        { mode: FollowMode; revision: number; participated: number },
        [string, string, number, string]
      >('SELECT mode,revision,participated FROM board_activity_subscriptions WHERE forum=? AND root=? AND boundary=? AND actor=?')
      .get(this.tasks.forum, task.id, scope.boundary, actor);
    const mode = sub?.mode ?? 'auto';
    return {
      ...scope,
      mode,
      revision: sub?.revision ?? 0,
      following: mode === 'follow' || (mode === 'auto' && (actor === task.owner || Boolean(sub?.participated)))
    };
  }
  setSubscription(actor: string, task: Task, mode: FollowMode, expected?: number) {
    const current = this.subscription(actor, task);
    if (expected !== undefined && current.revision !== expected)
      {throw new Error('This subscription changed. Refresh Activity.');}
    if (current.mode === mode) return current;
    const { forum } = this.tasks;
    this.store.db
      .query(
        `INSERT INTO board_activity_subscriptions VALUES(?,?,?,?,?,?,0)
      ON CONFLICT(forum,root,boundary,actor) DO UPDATE SET mode=excluded.mode,revision=excluded.revision`
      )
      .run(forum, task.id, current.boundary, actor, mode, current.revision + 1);
    const result = this.subscription(actor, task);
    if (!result.following) {
      this.store.db
        .query(
          "DELETE FROM board_activity_items WHERE forum=? AND recipient=? AND root=? AND boundary=? AND kind='message' AND mentioned=0"
        )
        .run(forum, actor, task.id, current.boundary);
      this.store.db
        .query(
          "UPDATE board_activity_items SET followed=0 WHERE forum=? AND recipient=? AND root=? AND boundary=? AND kind='message'"
        )
        .run(forum, actor, task.id, current.boundary);
    }
    return result;
  }
  private remember(task: Task, entry: number, revision: number) {
    this.store.db
      .query(
        `INSERT INTO board_activity_messages VALUES(?,?,?,?) ON CONFLICT(forum,root,entry)
      DO UPDATE SET revision=excluded.revision`
      )
      .run(this.tasks.forum, task.id, entry, revision);
  }
  posted(task: Task, post: ActivityPost) {
    const { entry, actor, edit = false } = post;
    const scope = this.scope(task);
    if (entry !== task.cursor && entry <= scope.boundary) return;
    this.seed(task, scope);
    this.remember(task, entry, post.seq);
    const followers = this.followers(task, scope);
    const workers = taskWorkers(task, this.now);
    const direct = mentionedRecipients({
      ...activityMentions(post.text), actor, followers, workers, ownsAgent: this.ownsAgent
    });
    const previous = edit ? this.previousRecipients(task, scope, entry) : [];
    const followed = edit
      ? new Set(previous.filter((r) => r.followed).map((r) => r.recipient))
      : entry === task.cursor
        ? new Set<string>()
        : followers;
    followed.delete(actor);
    this.record({ task, scope, post, previous, direct, followed, workers });
    if (!edit)
      {this.store.db.query(
        `INSERT INTO board_activity_subscriptions VALUES(?,?,?,?,'auto',0,1)
      ON CONFLICT(forum,root,boundary,actor) DO UPDATE SET participated=1`
      ).run(this.tasks.forum, task.id, scope.boundary, actor);}
  }
  private followers(task: Task, scope: ActivityScope) {
    const followers = new Set(
      this.store.db
        .query<{ actor: string }, [string, string, number]>(
          "SELECT actor FROM board_activity_subscriptions WHERE forum=? AND root=? AND boundary=? AND (mode='follow' OR (mode='auto' AND participated=1))"
        )
        .all(this.tasks.forum, task.id, scope.boundary)
        .map((r) => r.actor)
    );
    if (this.subscription(task.owner, task).following) followers.add(task.owner);
    return followers;
  }
  private previousRecipients(task: Task, scope: ActivityScope, entry: number) {
    return this.store.db
      .query<
        { recipient: string; followed: number; mentioned: number },
        [string, string, number, number]
      >("SELECT recipient,followed,mentioned FROM board_activity_items WHERE forum=? AND root=? AND boundary=? AND entry=? AND kind='message'")
      .all(this.tasks.forum, task.id, scope.boundary, entry);
  }
  // Recheck both assignment and original audience on reads.
  private record({ task, scope, post: { entry, seq, actor }, previous, direct, followed, workers }: Recording) {
    const { forum } = this.tasks;
    const db = this.store.db;
    for (const { recipient } of previous)
      {if (!direct.has(recipient) && !followed.has(recipient))
        {db.query(
          "DELETE FROM board_activity_items WHERE forum=? AND recipient=? AND root=? AND boundary=? AND entry=? AND kind='message'"
        ).run(forum, recipient, task.id, scope.boundary, entry);}}
    const add =
      db.query(`INSERT INTO board_activity_items(forum,recipient,root,boundary,entry,kind,actor,emoji,event,followed,mentioned)
      VALUES(?,?,?,?,?,'message',?,'',?,?,?) ON CONFLICT(forum,recipient,root,boundary,entry,kind,actor,emoji) DO UPDATE SET
      event=CASE WHEN excluded.mentioned>mentioned THEN excluded.event ELSE event END,seen=CASE WHEN excluded.mentioned>mentioned THEN 0 ELSE seen END,
      followed=excluded.followed,mentioned=excluded.mentioned`);
    for (const person of new Set([...direct, ...followed])) {
      if (person.startsWith('agent:') && !workers.has(person)) continue;
      add.run(forum, person, task.id, scope.boundary, entry, actor, seq, Number(followed.has(person)), Number(direct.has(person)));
    }
  }
  removed(id: string, entry: number) {
    this.store.db
      .query('DELETE FROM board_activity_items WHERE forum=? AND root=? AND entry=?')
      .run(this.tasks.forum, id, entry);
    this.store.db
      .query('DELETE FROM board_activity_messages WHERE forum=? AND root=? AND entry=?')
      .run(this.tasks.forum, id, entry);
  }
  reaction(task: Task, entry: number, seq: number, change: ReactionChange) {
    const scope = this.scope(task);
    if (entry !== task.cursor && entry <= scope.boundary) return;
    const target = this.tasks.messageTarget(task, entry);
    if (target.author === change.member) return;
    const args = [
      this.tasks.forum,
      target.author,
      task.id,
      scope.boundary,
      target.seq,
      change.member,
      change.emoji
    ] as const;
    const present = this.tasks
      .reactionGroups(change.member, task.id, entry, true)
      .reactions.some((r) => r.emoji === change.emoji && r.me);
    if (!present) {
      this.store.db
        .query(
          "DELETE FROM board_activity_items WHERE forum=? AND recipient=? AND root=? AND boundary=? AND entry=? AND kind='reaction' AND actor=? AND emoji=?"
        )
        .run(...args);
      return;
    }
    if (!change.on || !this.rememberReacted(task, target.seq)) return;
    this.store.db
      .query(
        `INSERT OR IGNORE INTO board_activity_items(forum,recipient,root,boundary,entry,kind,actor,emoji,event,followed,mentioned)
      VALUES(?,?,?,?,?,'reaction',?,?,?,0,0)`
      )
      .run(...args, seq);
  }
  private rememberReacted(task: Task, seq: number): boolean {
    if (this.store.db
      .query('SELECT 1 FROM board_activity_messages WHERE forum=? AND root=? AND entry=?')
      .get(this.tasks.forum, task.id, seq)) {return true;}
    const original = this.tasks.historyEntry(task.id, seq);
    const revision = original?.source
      ? this.tasks.source(original.source.channel, original.source.message)?.seq
      : seq;
    if (!revision) return false;
    this.remember(task, seq, revision);
    return true;
  }
  roots(actor: string) {
    return this.store.db
      .query<{ root: string }, [string, string]>(
        'SELECT DISTINCT root FROM board_activity_items WHERE forum=? AND recipient=?'
      )
      .all(this.tasks.forum, actor)
      .map((r) => r.root);
  }
  page(actor: string, scopes: ActivityScope[], { view, head, before, after }: ActivityQuery) {
    return activityPage(this.store, { forum: this.tasks.forum, actor, scopes, view, head, before, after });
  }
  mark(actor: string, scopes: ActivityScope[], panel: ActivityPanel, all: boolean) {
    const result = this.store.db
      .query(
        `UPDATE board_activity_items AS i SET seen=1 WHERE forum=? AND recipient=? AND seen=0 AND event<=?
      AND EXISTS(SELECT 1 FROM json_each(?) s WHERE i.root=json_extract(s.value,'$.id') AND i.boundary=json_extract(s.value,'$.boundary'))
      AND (? OR event IN (SELECT value FROM json_each(?)))`
      )
      .run(this.tasks.forum, actor, panel.head, JSON.stringify(scopes), Number(all), JSON.stringify(panel.shown));
    return { marked: result.changes };
  }
}
