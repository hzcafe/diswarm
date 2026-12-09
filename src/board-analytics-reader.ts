import { ProfileActivity } from './board-profiles.js';
import { Database } from 'bun:sqlite';
import { parentPort } from 'node:worker_threads';
import { SnowflakeUtil } from 'discord.js';
import { activityMentions } from './board-activity.js';
import { confirmedFiles } from './board-publication.js';
import { discordFileId, type BoardEntry, type DiscussionSnapshot } from './board.js';
import { ConversationAnalytics, type AnalyticsMessage } from './conversation-analytics.js';
import { sameNamedFile, type Delivery } from './types.js';

type RecordedTask = {
  id: string;
  channel: string;
  cursor: number;
  snapshot: DiscussionSnapshot;
};
export type AnalyticsScope = {
  forum: string;
  partition: string;
  tasks: RecordedTask[];
};
type ReportQuery = AnalyticsScope & { kind: 'report'; member: string; from: number; to: number };
type ProfileQuery = AnalyticsScope & { kind: 'profile'; target: string };
export type AnalyticsQuery = ReportQuery | ProfileQuery;
export type AnalyticsRead = ReturnType<typeof readAnalytics> | ReturnType<typeof readProfile>;

type Item = {
  entry: number;
  actor: string;
  at: number;
  fact: string;
  message: string | null;
  payload: string | null;
  revision: number;
};
const messageTime = (id: string | undefined, fallback: number) =>
  id && /^\d{15,20}$/.test(id) ? SnowflakeUtil.timestampFrom(id) : fallback;

// Select one current contribution for each original author and creation time. Revisions from either writer
// share the same journal sequence space. A withdrawal removes all versions from the reader's history.
const currentVersions = `WITH versions AS (
  SELECT e.seq,CASE WHEN json_extract(fact,'$.source.message') IS NOT NULL
    THEN 'discord:'||json_extract(fact,'$.source.message')
    ELSE 'entry:'||COALESCE(json_extract(fact,'$.revises'),e.seq) END AS original
  FROM board_events e WHERE forum IN (?1,?2) AND root=?3
    AND ((seq>?4 AND seq<=?5) OR (seq=?6 AND EXISTS(
      SELECT 1 FROM board_events adoption WHERE adoption.seq=?4 AND json_extract(adoption.fact,'$.type')='task.created')))
    AND COALESCE(json_extract(fact,'$.hostOnly'),0)=0
    AND json_extract(fact,'$.type') IN ('message.posted','message.replied','message.edited','message.deleted')
    AND (json_extract(fact,'$.source.channel') IS NULL OR json_extract(fact,'$.source.channel')=?7)
    AND (json_extract(fact,'$.revises') IS NULL OR json_extract(fact,'$.revises')>?4 OR json_extract(fact,'$.revises')=?6)
  ), current AS (SELECT min(seq) AS entry,max(seq) AS revision FROM versions GROUP BY original)`;
const currentRows = `FROM current c
    JOIN board_events first ON first.seq=c.entry JOIN board_events last ON last.seq=c.revision`;
const liveMessages = `json_extract(last.fact,'$.type')!='message.deleted' AND json_extract(first.fact,'$.revises') IS NULL`;
const currentDiscussion =
  currentVersions +
  `
  SELECT c.entry,first.actor,first.at,last.fact,c.revision,o.message,o.payload ${currentRows}
    LEFT JOIN outbox o ON o.key='board-entry:'||?1||':'||c.entry AND o.channel=?7
  WHERE ${liveMessages}`;

function readProfile(db: Database, { forum, partition, tasks, target }: ProfileQuery) {
  const activity = new ProfileActivity(target);
  const rows = db.query<
    { actor: string; at: number; message: string | null },
    [string, string, string, number, number, number, string]
  >(
    currentVersions +
      ` SELECT first.actor,first.at,json_extract(first.fact,'$.source.message') AS message ${currentRows} WHERE ${liveMessages}`
  );
  for (const task of tasks) {
    const { after, through, recordAfter } = task.snapshot;
    for (const r of rows.iterate(
      forum,
      partition,
      task.id,
      after,
      through,
      task.cursor,
      task.channel
    )) {
      if (r.message && /^\d+$/.test(r.message) && BigInt(r.message) <= BigInt(recordAfter)) continue;
      activity.add(r.actor, task.channel, messageTime(r.message ?? undefined, r.at));
    }
  }
  return { target, authors: [...activity.authors], activity: activity.result() };
}

function readAnalytics(db: Database, { forum, partition, member, from, to, tasks }: ReportQuery) {
  const enrolled = new Set(
    db
      .query<{ agent: string }, [string]>('SELECT agent FROM board_agents WHERE forum=?')
      .all(forum)
      .map((row) => 'agent:' + row.agent)
  );
  const metrics = new ConversationAnalytics(from, to, enrolled);
  for (const task of tasks) discussion(db, forum, partition, metrics, task);
  const chats = db
    .query<{ agent: string; generation: number }, [string, string]>(
      `SELECT c.agent,c.generation FROM board_chats c JOIN board_agents a
        ON a.forum=c.forum AND a.owner=c.owner AND a.agent=c.agent WHERE c.forum=? AND c.owner=? AND c.enabled=1`
    )
    .all(forum, member);
  for (const { agent } of chats) {
    const author = 'agent:' + agent,
      owner = 'discord:' + member;
    const messages = db
      .query<{ at: number; order: number; actor: string; body: string }, [string, string, string, number, number]>(
        `
          SELECT at,position AS "order",author AS actor,body FROM board_chat_messages
          WHERE forum=? AND owner=? AND agent=? AND at>=? AND at<? ORDER BY at,position`
      )
      .iterate(forum, member, agent, from, to);
    function* incoming() {
      for (const row of messages) yield { ...row, mentions: [], dmPeer: row.actor === owner ? author : owner };
    }
    const history = db
      .query<
        { n: number; last: number | null },
        [string, string, string]
      >('SELECT count(*) AS n,max(at) AS last FROM board_chat_messages WHERE forum=? AND owner=? AND agent=?')
      .get(forum, member, agent)!;
    metrics.channelHistory('private chats', history.n, history.last);
    metrics.conversation('private chats', incoming());
  }

  return { report: metrics.result(), chats };
}
function discussion(
  db: Database,
  forum: string,
  partition: string,
  metrics: ConversationAnalytics,
  task: RecordedTask
) {
  const { channel, snapshot } = task;
  const receipts = {
    getMeta: (key: string) =>
      db.query<{ value: string }, [string]>('SELECT value FROM meta WHERE key=?').get(key)?.value ?? null
  };
  const recipients = new Map<number, string[]>();
  const activity = db
    .query<{ entry: number; recipient: string | null }, [string, string, number]>(
      `SELECT m.entry,i.recipient FROM board_activity_messages m
      LEFT JOIN board_activity_items i ON i.forum=m.forum AND i.root=m.root AND i.entry=m.entry AND i.boundary=?3 AND i.kind='message' AND i.mentioned=1
      WHERE m.forum=?1 AND m.root=?2`
    )
    .iterate(forum, task.id, snapshot.after);
  for (const row of activity) {
    let list = recipients.get(row.entry);
    if (!list) {
      list = [];
      recipients.set(row.entry, list);
    }
    if (row.recipient) list.push(row.recipient);
  }
  const authors = new Map<string, string>();
  const messages: (AnalyticsMessage & { replyTo?: string })[] = [];
  for (const row of db
    .query<Item, [string, string, string, number, number, number, string]>(currentDiscussion)
    .iterate(forum, partition, task.id, snapshot.after, snapshot.through, task.cursor, channel)) {
    const current = JSON.parse(row.fact) as BoardEntry;
    const source = current.source;
    if (source && /^\d+$/.test(source.message) && BigInt(source.message) <= BigInt(snapshot.recordAfter)) continue;
    const at = messageTime(source?.message, row.at);
    const external =
      source?.message ??
      row.message ??
      (row.entry === task.cursor && channel === snapshot.recordAfter ? channel : undefined);
    if (external) authors.set(external, row.actor);
    metrics.channelHistory(channel, 1, at);
    if (metrics.inWindow(at)) {
      const mentions = recipients.get(row.entry) ?? activityMentions(current.text).direct;
      messages.push({
        at,
        order: row.entry,
        actor: row.actor,
        body: current.text,
        mentions,
        replyTo: source?.replyTo ?? current.replyTo
      });
    }
    if (!current.files?.length) continue;
    const sent =
      !source && row.message && row.payload
        ? confirmedFiles(receipts, channel, row.message, JSON.parse(row.payload) as Delivery)
        : undefined;
    for (const [i, file] of current.files.entries()) {
      const id = source
        ? discordFileId(file, i, current.files, source.attachmentIds)
        : sent?.find((item) => sameNamedFile(item, file))?.id;
      if (id) metrics.file(id, messageTime(id, row.at), row.actor, file.size);
    }
  }
  for (const message of messages) if (message.replyTo) message.replyAuthor = authors.get(message.replyTo);
  messages.sort((a, b) => a.at - b.at || a.order - b.order);
  metrics.conversation(channel, messages);
}

export type ReaderJob = { query: AnalyticsQuery } & ({ filename: string; bytes?: never } | { bytes: Uint8Array; filename?: never });
export type ReaderReply = { data: AnalyticsRead } | { error: string };
parentPort?.on('message', (job: ReaderJob) => {
  try {
    using db = job.bytes
      ? Database.deserialize(job.bytes, { readonly: true, strict: true })
      : new Database(job.filename, { readonly: true, strict: true });
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 5000');
    const data = db.transaction(() =>
      job.query.kind === 'profile' ? readProfile(db, job.query) : readAnalytics(db, job.query)
    )();
    parentPort!.postMessage({ data } satisfies ReaderReply);
  } catch (error) {
    parentPort!.postMessage({
      error: error instanceof Error ? error.message : String(error)
    } satisfies ReaderReply);
  }
});
