import type { MessageView } from '@vercel/board';
import { createHash } from 'node:crypto';
import { linkRecoveredFiles } from './board-recovered-files.js';
import { isDeepStrictEqual } from 'node:util';
import { boardPrincipal } from './board-authority.js';
import type { JournalChange } from './board-managed-create.js';
import { discordObservationMatches, type ManagedReply } from './board-managed-replies.js';
import type { BoardEntry, Task, TaskBoard } from './board.js';
import type { Store } from './store.js';

export type DiscordEdit = {
  action: 'discord-edit';
  id: string;
  root: string;
  target: string;
  replacesFiles?: true;
  original: number;
  previous: number;
  revision: number;
  boundary: string;
  source: NonNullable<BoardEntry['source']>;
  text: string;
  notices: string[];
  files: ManagedReply['files'];
};
export const editBody = (c: DiscordEdit) => {
  const body = [c.text, ...c.notices].filter(Boolean).join('\n');
  return c.replacesFiles && !body.trim() ? '' : body;
};
export const editObservation = (actor: string, c: DiscordEdit) =>
  createHash('sha256')
    .update(JSON.stringify([actor, c]))
    .digest('hex');

export function discordEditFact(
  c: DiscordEdit,
  actor: string,
  task: Task,
  prior: ReturnType<TaskBoard['source']>,
  row: JournalChange,
  m: MessageView,
  forum: string
) {
  const p = JSON.parse(row.payload);
  const by = { actor: boardPrincipal(actor), principal: boardPrincipal(actor), profile: null };
  const files = c.files.map((f) => f.artifact);
  const attachments = c.files.map((f) => ({
    id: f.native,
    name: f.artifact.name,
    size: f.artifact.size,
    type: f.type
  }));
  if (
    !/^discord:\d{1,20}$/.test(actor) ||
    !prior ||
    prior.actor !== actor ||
    prior.task !== task.id ||
    prior.type === 'message.deleted' ||
    prior.seq !== c.previous ||
    prior.replyTo !== c.source.replyTo ||
    !Number.isSafeInteger(c.source.editedAt) ||
    prior.editedAt >= c.source.editedAt! ||
    (c.replacesFiles
      ? p.discordObservation !== editObservation(actor, c) ||
        !isDeepStrictEqual(p.attachments, attachments) ||
        files.some((file) => file.discordId && !c.source.attachmentIds?.includes(file.discordId))
      : p.attachments !== undefined ||
        p.discordObservation !== undefined ||
        !isDeepStrictEqual(prior.files, files) ||
        (prior.attachmentIds !== undefined && !isDeepStrictEqual(prior.attachmentIds, c.source.attachmentIds))) ||
    task.id !== c.id ||
    task.channel !== c.source.channel ||
    task.recordAfter !== c.boundary ||
    BigInt(c.source.message) <= BigInt(c.boundary) ||
    row.event_type !== 'message.edited' ||
    String(p.id) !== c.target ||
    p.thread !== m.thread ||
    p.from ||
    !isDeepStrictEqual(p.by, by) ||
    p.text !== editBody(c) ||
    !isDeepStrictEqual(m.by, by) ||
    m.re !== c.root ||
    m.id !== c.target ||
    m.channel !== 'tasks/' + forum ||
    !m.noSync ||
    m.deleted ||
    m.text !== p.text ||
    m.revision !== row.idx ||
    row.idx <= c.revision ||
    !m.editedAt ||
    Date.parse(m.editedAt) !== row.created_at ||
    !isDeepStrictEqual(m.attachments, attachments)
  )
    throw new Error('The native edit differs from the recorded Discord author, revision or evidence.');
  return {
    type: 'message.edited' as const,
    text: c.text,
    source: c.source,
    ...(files.length ? { files } : {}),
    ...(c.notices.length ? { notices: c.notices } : {})
  };
}

export function recoveredDiscordEdit(
  store: Store,
  board: TaskBoard,
  forum: string,
  ticket: string,
  origin: string,
  task: Task,
  row: JournalChange,
  actor: string,
  m: MessageView,
  add: (fact: ReturnType<typeof discordEditFact>) => number
) {
  const receipt = store.db
    .query<
      { actor: string; request: string; digest: string; command: string; response: string },
      string[]
    >("SELECT actor,request,digest,command,response FROM board_managed_requests WHERE forum=? AND ticket=? AND event=? AND json_extract(command,'$.action')='discord-edit'")
    .get(forum, ticket, row.event_id);
  if (!receipt || receipt.actor !== actor) throw new Error('The native edit is missing its Discord observation.');
  const c: DiscordEdit = JSON.parse(receipt.command);
  const copy = store.db
    .query<
      { entry: number; revision: number },
      string[]
    >("SELECT entry,revision FROM board_native_discussion_copies WHERE forum=? AND authority=? AND task=? AND channel=? AND boundary=? AND message=? AND native=? AND direction='incoming'")
    .get(forum, origin, task.id, c.source.channel, c.boundary, c.source.message, m.id);
  if (
    !copy ||
    copy.entry !== c.original ||
    copy.revision !== c.previous ||
    !discordObservationMatches(receipt.request, receipt.digest, task.id, c.source)
  )
    throw new Error('The native edit is outside its original Discord post.');
  const priorRevision =
    store.db
      .query<
        { n: number | null },
        [string, string, string, number]
      >("SELECT MAX(native_cursor) AS n FROM board_managed_requests WHERE forum=? AND ticket=? AND json_extract(command,'$.action')='discord-edit' AND json_extract(command,'$.target')=? AND native_cursor<?")
      .get(forum, ticket, m.id, row.idx)!.n ?? Number(m.id);
  if (c.revision !== priorRevision) throw new Error('The previous native message revision changed.');
  const fact = discordEditFact(c, actor, task, board.source(c.source.channel, c.source.message), row, m, forum);
  const seq = add(fact);
  if (seq !== JSON.parse(receipt.response).seq) throw new Error('The Discord edit lost its accepted history cursor.');
  if (c.replacesFiles) {
    store.db
      .query('UPDATE board_native_file_links SET live=0 WHERE forum=? AND authority=? AND message=?')
      .run(forum, origin, m.id);
    for (const { native, artifact, type } of c.files) {
      const file = store.db
        .query<{ bytes: Uint8Array }, (string | number)[]>(
          `
        SELECT bytes FROM board_native_files WHERE forum=? AND authority=? AND id=? AND owner=? AND name=? AND size=? AND type=? AND sha256=?
      `
        )
        .get(forum, origin, native, actor, artifact.name, artifact.size, type, artifact.hash);
      if (!file) throw new Error('The revised Discord evidence differs from the verified native upload.');
      store.db
        .query('INSERT OR IGNORE INTO artifact_blobs(hash,content,touchedAt) VALUES(?,?,?)')
        .run(artifact.hash, file.bytes, row.created_at);
    }
    linkRecoveredFiles(
      store.db,
      forum,
      origin,
      task.id,
      m.id,
      seq,
      m.attachments,
      c.files.map((f) => f.artifact.discordId)
    );
  }
  store.db
    .query('UPDATE board_native_discussion_copies SET revision=? WHERE forum=? AND authority=? AND native=?')
    .run(seq, forum, origin, m.id);
  board.activity.posted(task, c.original, seq, actor, c.text, true);
  return seq;
}
