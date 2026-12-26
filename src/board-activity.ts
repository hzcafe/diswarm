import { boardProse } from './board-markdown.js';
import type { Task, TaskBoard } from './board.js';
import type { Store } from './store.js';
import type { ReactionChange } from './board-reactions.js';

export const activityViews = ['unread', 'all', 'mentions', 'replies', 'reactions'] as const;
export type ActivityView = (typeof activityViews)[number];
export const followModes = ['auto', 'follow', 'mute'] as const;
export type FollowMode = (typeof followModes)[number];
export interface ActivityScope {
  id: string;
  boundary: number;
  channel: string | null;
}
export interface ActivityItem {
  event: number;
  entry: number;
  root: string;
  actor: string;
  reason: 'mention' | 'reply' | 'reaction';
  emoji: string;
  seen: boolean;
  text: string;
  channel: string | null;
  message: string | null;
}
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

export function activityMentions(text: string, namedChannel = false) {
  const direct = new Set<string>(); const groups = new Set<string>();
  if (!text.includes('@')) return { direct, groups };
  boardProse(text, '@', (raw) => {
    if (namedChannel) {
      for (const hit of raw.matchAll(/(?<![\w@/\\.-])@\[vercel:user:discordex-([a-zA-Z0-9_-]+)\]/g)) {
        const actor = Buffer.from(hit[1]!, 'base64url').toString();
        if (
          /^(discord:\d{15,20}|agent:[a-f0-9-]{36})$/.test(actor) &&
          Buffer.from(actor).toString('base64url') === hit[1]
        )
          {direct.add(actor);}
      }
      for (const hit of raw.matchAll(/(?<![\w@/\\.-])@(people|everyone)(?![\w-]|\.\w)/gi))
        {groups.add(hit[1]!.toLowerCase() === 'people' ? 'humans' : 'all');}
    }
    for (const m of raw.matchAll(
      /(?<![\w@/\\.-])(?:<@!?(\d{1,20})>|@\[((?:discord:\d{1,20}|agent:[\da-f-]{36}|local:\d+\+[\w.-]{1,80}|agents-of:discord:\d{1,20}))\]|@(myagents|agents|humans|all)(?![\w-]|\.\w))/gi
    )) {
      if (m[1]) direct.add('discord:' + m[1]);
      else if (m[2]?.toLowerCase().startsWith('agents-of:')) groups.add(m[2].toLowerCase());
      else if (m[2]) direct.add(/^local:/i.test(m[2]) ? 'local:' + m[2].slice(6) : m[2].toLowerCase());
      else groups.add(m[3]!.toLowerCase());
    }
  });
  return { direct, groups };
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
  posted(task: Task, entry: number, seq: number, actor: string, text: string, edit = false) {
    const scope = this.scope(task);
      const { forum } = this.tasks;
      const db = this.store.db;
    if (entry !== task.cursor && entry <= scope.boundary) return;
    this.seed(task, scope);
    this.remember(task, entry, seq);
    const { direct, groups } = activityMentions(text);
    const followers = new Set(
      db
        .query<{ actor: string }, [string, string, number]>(
          "SELECT actor FROM board_activity_subscriptions WHERE forum=? AND root=? AND boundary=? AND (mode='follow' OR (mode='auto' AND participated=1))"
        )
        .all(forum, task.id, scope.boundary)
        .map((r) => r.actor)
    );
    if (this.subscription(task.owner, task).following) followers.add(task.owner);
    // Agent membership is the current assignment or an admitted holder. Recheck both assignment and original audience on reads.
    const workers = new Set(
      [
        task.assignee,
        ...(task.state === 'claimed' && task.until && task.until > this.now() ? [task.holder] : [])
      ].filter((v): v is string => Boolean(v?.startsWith('agent:')))
    );
    for (const candidate of [...direct])
      {if (candidate.startsWith('agent:') && !workers.has(candidate)) direct.delete(candidate);}
    const owners = [...groups]
      .filter((g) => g.startsWith('agents-of:discord:'))
      .map((g) => g.slice('agents-of:discord:'.length));
    if (groups.has('myagents') && actor.startsWith('discord:')) owners.push(actor.slice(8));
    for (const person of followers) {
      if ((groups.has('humans') || groups.has('all')) && /^(?:discord|local):/.test(person)) direct.add(person);
      if (!workers.has(person) || !person.startsWith('agent:') || !groups.size) continue;
      if (groups.has('agents') || groups.has('all')) {
        direct.add(person);
        continue;
      }
      if (owners.some((owner) => this.ownsAgent(owner, person.slice(6)))) direct.add(person);
    }
    direct.delete(actor);
    const previous = edit
      ? db
          .query<
            { recipient: string; followed: number; mentioned: number },
            [string, string, number, number]
          >("SELECT recipient,followed,mentioned FROM board_activity_items WHERE forum=? AND root=? AND boundary=? AND entry=? AND kind='message'")
          .all(forum, task.id, scope.boundary, entry)
      : [];
    const followed = edit
      ? new Set(previous.filter((r) => r.followed).map((r) => r.recipient))
      : entry === task.cursor
        ? new Set<string>()
        : followers;
    followed.delete(actor);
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
      add.run(
        forum,
        person,
        task.id,
        scope.boundary,
        entry,
        actor,
        seq,
        Number(followed.has(person)),
        Number(direct.has(person))
      );
    }
    if (!edit)
      {db.query(
        `INSERT INTO board_activity_subscriptions VALUES(?,?,?,?,'auto',0,1)
      ON CONFLICT(forum,root,boundary,actor) DO UPDATE SET participated=1`
      ).run(forum, task.id, scope.boundary, actor);}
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
    if (!change.on) return;
    if (
      !this.store.db
        .query('SELECT 1 FROM board_activity_messages WHERE forum=? AND root=? AND entry=?')
        .get(this.tasks.forum, task.id, target.seq)
    ) {
      const original = this.tasks.historyEntry(task.id, target.seq);
      const revision = original?.source
        ? this.tasks.source(original.source.channel, original.source.message)?.seq
        : target.seq;
      if (!revision) return;
      this.remember(task, target.seq, revision);
    }
    this.store.db
      .query(
        `INSERT OR IGNORE INTO board_activity_items(forum,recipient,root,boundary,entry,kind,actor,emoji,event,followed,mentioned)
      VALUES(?,?,?,?,?,'reaction',?,?,?,0,0)`
      )
      .run(...args, seq);
  }
  roots(actor: string) {
    return this.store.db
      .query<{ root: string }, [string, string]>(
        'SELECT DISTINCT root FROM board_activity_items WHERE forum=? AND recipient=?'
      )
      .all(this.tasks.forum, actor)
      .map((r) => r.root);
  }
  page(
    actor: string,
    scopes: ActivityScope[],
    view: ActivityView,
    head: number,
    before: number | null,
    after?: number
  ) {
    const selector = {
      all: '1',
      unread: 'i.seen=0',
      mentions: 'i.mentioned=1',
      replies: 'i.followed=1 AND i.mentioned=0',
      reactions: "i.kind='reaction'"
    }[view];
    const from = ` FROM board_activity_items i JOIN json_each(?) s ON i.root=json_extract(s.value,'$.id') AND i.boundary=json_extract(s.value,'$.boundary')
      WHERE i.forum=? AND i.recipient=? AND i.event<=?`;
    const args = [JSON.stringify(scopes), this.tasks.forum, actor, head] as const;
    const unread = this.store.db
      .query<{ n: number }, [string, string, string, number]>('SELECT COUNT(*) AS n' + from + ' AND i.seen=0')
      .get(...args)!.n;
    const rows = this.store.db
      .query<Omit<ActivityItem, 'seen'> & { seen: number }, Array<string | number>>(
        `WITH page AS (
      SELECT i.*,json_extract(s.value,'$.channel') AS channel ${from} AND ${selector} AND i.event ${after !== undefined ? '>' : '<'} ?
      ORDER BY i.event ${after !== undefined ? 'ASC' : 'DESC'} LIMIT 6)
      SELECT p.event,p.entry,p.root,p.actor,p.emoji,p.seen,p.channel,CASE WHEN p.kind='reaction' THEN 'reaction' WHEN p.mentioned=1 THEN 'mention' ELSE 'reply' END AS reason,
      substr(COALESCE(NULLIF(json_extract(e.fact,'$.text'),''),json_extract(e.fact,'$.files[0].name'),''),1,200) AS text,COALESCE(json_extract(e.fact,'$.source.message'),o.message) AS message
      FROM page p JOIN board_activity_messages m ON m.forum=p.forum AND m.root=p.root AND m.entry=p.entry JOIN board_events e ON e.seq=m.revision
      LEFT JOIN board_tasks t ON t.forum=p.forum AND t.id=p.root LEFT JOIN outbox o ON o.channel=p.channel AND o.key=CASE WHEN p.entry=json_extract(t.view,'$.cursor')
      THEN 'board:'||p.forum||':'||p.root||':'||p.channel ELSE 'board-entry:'||p.forum||':'||p.entry END ORDER BY p.event ${after !== undefined ? 'ASC' : 'DESC'}`
      )
      .all(...args, after ?? before ?? Number.MAX_SAFE_INTEGER);
    return { items: rows.slice(0, 5).map((r) => ({ ...r, seen: Boolean(r.seen) })), more: rows.length > 5, unread };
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
