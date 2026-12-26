import { z } from 'zod';
import { ProfileActivity } from './board-profiles.js';
import { Database, type Statement } from 'bun:sqlite';
import { parentPort } from 'node:worker_threads';
import { SnowflakeUtil } from 'discord.js';
import { activityMentions } from './board-activity.js';
import { confirmedFiles } from './board-publication.js';
import { discordFileId, type BoardEntry, type DiscussionSnapshot } from './board.js';
import { byTime, ConversationAnalytics, type AnalyticsMessage } from './conversation-analytics.js';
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

type Contribution = { actor: string; at: number; sourceMessage: string | null };
type Item = Contribution & {
  entry: number;
  fact: string;
  message: string | null;
  payload: string | null;
  recipients: string | null;
};
const recipients = z.array(z.string());
const messageTime = (id: string | null | undefined, fallback: number) =>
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
  SELECT c.entry,first.actor,first.at,json_extract(last.fact,'$.source.message') AS sourceMessage,last.fact,o.message,o.payload,
    CASE WHEN m.entry IS NOT NULL THEN (
      SELECT json_group_array(i.recipient) FROM board_activity_items i
      WHERE i.forum=?1 AND i.root=?3 AND i.entry=c.entry AND i.boundary=?4
        AND i.kind='message' AND i.mentioned=1 AND i.recipient!=''
    ) END AS recipients ${currentRows}
    LEFT JOIN board_activity_messages m ON m.forum=?1 AND m.root=?3 AND m.entry=c.entry
    LEFT JOIN outbox o ON o.key='board-entry:'||?1||':'||c.entry AND o.channel=?7
  WHERE ${liveMessages}`;

type Recording = [string, string, string, number, number, number, string];
function* contributions<T extends Contribution>(query: Statement<T, Recording>, scope: AnalyticsScope, task: RecordedTask) {
  const { after, through, recordAfter } = task.snapshot;
  const rows = query.iterate(scope.forum, scope.partition, task.id, after, through, task.cursor, task.channel);
  for (const row of rows) {
    const id = row.sourceMessage;
    if (id && /^\d+$/.test(id) && BigInt(id) <= BigInt(recordAfter)) continue;
    yield { row, at: messageTime(id, row.at) };
  }
}
function readProfile(db: Database, query: ProfileQuery) {
  const { target } = query; const activity = new ProfileActivity(target);
  const rows = db.query<Contribution, Recording>(currentVersions +
    ` SELECT first.actor,first.at,json_extract(first.fact,'$.source.message') AS sourceMessage ${currentRows} WHERE ${liveMessages}`);
  for (const task of query.tasks) {
    for (const { row, at } of contributions(rows, query, task)) activity.add(row.actor, task.channel, at);
  }
  return { target, authors: [...activity.authors], activity: activity.result() };
}

function readAnalytics(db: Database, query: ReportQuery) {
  const { forum, member, from, to, tasks } = query;
  const enrolled = new Set(
    db
      .query<{ agent: string }, [string]>('SELECT agent FROM board_agents WHERE forum=?')
      .all(forum)
      .map((row) => 'agent:' + row.agent)
  );
  const metrics = new ConversationAnalytics(from, to, enrolled);
  for (const task of tasks) discussion(db, query, metrics, task);
  const chats = db
    .query<{ agent: string; generation: number }, [string, string]>(
      `SELECT c.agent,c.generation FROM board_chats c JOIN board_agents a
        ON a.forum=c.forum AND a.owner=c.owner AND a.agent=c.agent WHERE c.forum=? AND c.owner=? AND c.enabled=1`
    )
    .all(forum, member);
  for (const { agent } of chats) {
    const author = 'agent:' + agent;
      const owner = 'discord:' + member;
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
function discussion(db: Database, scope: AnalyticsScope, metrics: ConversationAnalytics, task: RecordedTask) {
  const { channel, snapshot } = task;
  const receipts = {
    getMeta: (key: string) =>
      db.query<{ value: string }, [string]>('SELECT value FROM meta WHERE key=?').get(key)?.value ?? null
  };
  const authors = new Map<string, string>();
  const messages: Array<AnalyticsMessage & { replyTo?: string }> = [];
  const rows = db.query<Item, Recording>(currentDiscussion);
  for (const { row, at } of contributions(rows, scope, task)) {
    const current = JSON.parse(row.fact) as BoardEntry;
    const source = current.source;
    const external =
      source?.message ??
      row.message ??
      (row.entry === task.cursor && channel === snapshot.recordAfter ? channel : undefined);
    if (external) authors.set(external, row.actor);
    metrics.channelHistory(channel, 1, at);
    if (metrics.inWindow(at)) {
      const mentions = row.recipients === null ? activityMentions(current.text).direct : recipients.parse(JSON.parse(row.recipients));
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
  messages.sort(byTime);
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
