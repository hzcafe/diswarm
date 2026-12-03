import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { BoardEventView } from '@vercel/board';
import { boardPrincipal, gatewayObserver, type openBoardAuthority } from './board-authority.js';
import { logColumns, taskLog, type NativeRow } from './board-task-stage.js';
import type { Task, TaskBoard } from './board.js';

export type DiscordRemoval = {
  action: 'discord-remove';
  id: string;
  root: string;
  thread: string;
  target: string;
  original: number;
  previous: number;
  revision: number;
  author: string;
  boundary: string;
  source: { channel: string; message: string };
};
type Authority = Awaited<ReturnType<typeof openBoardAuthority>>;
export type RemovalReceipt = { actor: string; request: string; digest: string; command: string; boundary: number };
export const registrySession = 'board-registry\x1fregistry';
const principal = boardPrincipal(gatewayObserver);
const by = { actor: principal, principal, profile: null };
const author = { id: 'discordex:event:gateway', handle: 'gateway', name: 'Discord Gateway', avatar: null, isBot: true };
const registration = { watch: {}, sync: [{ key: 'discordex', platform: 'discord' }] };
const hash = (data: string) => createHash('sha256').update(data).digest('hex');
const registryPayload = {
  owner: principal,
  principal: { id: principal, kind: 'person', handle: gatewayObserver, facts: { issuer: 'host', iss: '', claims: {} } },
  url: null,
  ...registration,
  hash: hash(JSON.stringify([['sync', [['discordex', 'discord']]]])).slice(0, 32)
};

export function observerReceipt(journal: Database) {
  const rows = journal
    .query<NativeRow, [string]>('SELECT ' + logColumns + ' FROM a2_events WHERE session_id=? LIMIT 2')
    .all(registrySession);
  if (!rows.length) return null;
  const [row] = rows;
  if (
    rows.length !== 1 ||
    !row ||
    row.idx !== 1 ||
    row.cause !== null ||
    row.event_type !== 'watchers.registered' ||
    !isDeepStrictEqual(JSON.parse(row.payload), registryPayload)
  )
    throw new Error('Unexpected native Gateway observer registration.');
  return hash(JSON.stringify(row));
}

// A first import can lose its acknowledgement after registering. Every accepted import binds the same
// complete registry row. Nothing else may create a registry event or a background watcher session.
export function verifyObserver(registry: Database, journal: Database, forum: string, ticket: string) {
  const actual = observerReceipt(journal);
  const exists = registry
    .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='board_managed_requests'")
    .get();
  const receipts = exists
    ? registry
        .query<{ pending: number; digest: string | null }, [string, string]>(
          `
    SELECT DISTINCT response IS NULL AS pending,json_extract(response,'$.observer') AS digest
    FROM board_managed_requests WHERE forum=? AND ticket=? AND actor='discord'
    AND json_extract(command,'$.action')='discord-remove'`
        )
        .all(forum, ticket)
    : [];
  if (actual && !receipts.length) throw new Error('Unrequested native Gateway observer registration.');
  if (receipts.some((receipt) => !receipt.pending && (!receipt.digest || actual !== receipt.digest)))
    throw new Error('The confirmed native Gateway observer registration changed.');
}

export function checkRemoval(
  c: DiscordRemoval,
  receipt: RemovalReceipt,
  task: Task,
  prior: ReturnType<TaskBoard['source']>
) {
  if (
    receipt.actor !== 'discord' ||
    receipt.request !== 'discord-delete:' + c.source.message ||
    hash(receipt.command) !== receipt.digest ||
    !/^discord:\d{1,20}$/.test(c.author) ||
    !/^\d{1,20}$/.test(c.source.message) ||
    task.id !== c.id ||
    task.channel !== c.source.channel ||
    task.recordAfter !== c.boundary ||
    BigInt(c.source.message) <= BigInt(c.boundary) ||
    prior?.task !== c.id ||
    prior.actor !== c.author ||
    prior.seq !== c.previous ||
    prior.type === 'message.deleted'
  )
    throw new Error('The removal is outside its observed Discord reply.');
}

function binding(forum: string, c: DiscordRemoval) {
  const target = ['discordex', forum, c.source.channel, c.boundary].join(':');
  const external = { thread: target + ':post', message: c.source.message };
  const id = Number(c.target),
    thread = c.thread;
  return {
    target,
    external,
    payloads: {
      'thread.synced': { thread, target, cause: 'request', kind: 'thread', by },
      'message.synced': { id, thread, target, external, syncedBy: principal },
      'message.deleted': {
        id,
        thread,
        by: { actor: principal + '+' + author.id, principal, profile: author.id },
        from: 'discordex'
      }
    }
  };
}
export function verifyRemovalEvent(forum: string, c: DiscordRemoval, row: NativeRow, e?: BoardEventView) {
  const type = row.event_type as keyof ReturnType<typeof binding>['payloads'];
  const expected = binding(forum, c).payloads[type];
  if (!expected || row.cause !== null || !isDeepStrictEqual(expected, JSON.parse(row.payload)))
    throw new Error('The native removal receipt differs from its Discord destination or observer.');
  if (type === 'thread.synced' || !e) return;
  const m = e.message;
  const tombstone = type === 'message.deleted';
  if (
    e.type !== type ||
    Number(e.cursor) !== row.idx ||
    Date.parse(e.createdAt) !== row.created_at ||
    !m ||
    m.channel !== 'tasks/' + forum ||
    m.thread !== c.thread ||
    m.re !== c.root ||
    m.id !== c.target ||
    m.by.actor !== boardPrincipal(c.author) ||
    m.by.principal !== boardPrincipal(c.author) ||
    m.by.profile !== null ||
    !m.noSync ||
    m.deleted !== tombstone ||
    (tombstone ? m.revision !== row.idx || m.text !== '' || m.attachments?.length : m.revision !== c.revision)
  )
    throw new Error('The native removal does not match the original message and revision.');
}
export const removalFact = (c: DiscordRemoval) => ({ type: 'message.deleted' as const, source: c.source });

// The native journal omits thread.synced from the public feed. Inspect every row between the
// recorded request and tombstone, so recovery cannot silently skip another native operation.
export function removalProgress(
  journal: Database,
  forum: string,
  c: DiscordRemoval,
  boundary: number,
  through = Number.MAX_SAFE_INTEGER
) {
  const root = journal
    .query<
      { event_id: string },
      [string, string]
    >("SELECT event_id FROM a2_events WHERE session_id=? AND idx=? AND event_type='message.posted'")
    .get(taskLog, c.root);
  if (root?.event_id !== c.thread) throw new Error('The native removal lost its task root.');
  const { target } = binding(forum, c);
  const previousBinding = journal
    .query<
      NativeRow,
      [string, number, string, string]
    >(`SELECT ${logColumns} FROM a2_events WHERE session_id=? AND idx<=? AND event_type='thread.synced' AND json_extract(payload,'$.thread')=? AND json_extract(payload,'$.target')=?`)
    .get(taskLog, boundary, c.thread, target);
  if (previousBinding) verifyRemovalEvent(forum, c, previousBinding);
  const stages = [...(previousBinding ? [] : ['thread.synced']), 'message.synced', 'message.deleted'];
  const rows = journal
    .query<
      NativeRow,
      [string, number, number]
    >(`SELECT ${logColumns} FROM a2_events WHERE session_id=? AND idx>? AND idx<=? ORDER BY idx`)
    .all(taskLog, boundary, through);
  for (const [i, row] of rows.entries()) {
    if (row.event_type !== stages[i]) throw new Error('Unexpected native event during the Discord removal.');
    verifyRemovalEvent(forum, c, row);
  }
  return { rows, next: stages[rows.length] };
}
export async function importRemoval(
  native: Authority,
  journal: Database,
  forum: string,
  c: DiscordRemoval,
  boundary: number
) {
  const { target, external } = binding(forum, c);
  async function post(path: string, body: unknown) {
    const r = await native.request(gatewayObserver, path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!r.ok) throw new Error('Native Discord removal ' + path + ' returned HTTP ' + r.status);
    return r.json();
  }
  async function readEvent(idx: number): Promise<BoardEventView | undefined> {
    const query = new URLSearchParams({ channel: 'tasks/' + forum, after: String(idx - 1), all: '1', limit: '1' });
    const r = await native.request(gatewayObserver, '/events?' + query);
    const event = r.ok && (await r.json()).events[0];
    if (event && Number(event.cursor) === idx) return event;
  }
  const progress = () => removalProgress(journal, forum, c, boundary);
  let current = progress();
  if (current.next) {
    // Revision is checked before binding a destination, including on restart after a partial import.
    const m = (await readEvent(c.revision))?.message;
    if (
      !m ||
      m.deleted ||
      !m.noSync ||
      m.channel !== 'tasks/' + forum ||
      m.thread !== c.thread ||
      m.re !== c.root ||
      m.id !== c.target ||
      m.by.actor !== boardPrincipal(c.author) ||
      m.revision !== c.revision
    )
      throw new Error('The Discord removal no longer addresses the observed native revision.');
    await post('/watchers', registration);
    if (current.next === 'thread.synced') await post('/messages/' + c.root + '/sync', { target });
    if (!current.rows.some((row) => row.event_type === 'message.synced'))
      await post('/sync/receipts', { kind: 'message', message: c.target, target, external });
    if (progress().next !== 'message.deleted') throw new Error('The native Board did not bind the Discord message.');
    const result = await post('/sync/imports', {
      op: 'delete',
      from: 'discordex',
      author,
      revision: c.revision,
      origin: external
    });
    if (result.message !== c.target) throw new Error('The native Board did not remove the observed Discord message.');
    current = progress();
  }
  const deleted = current.rows.at(-1);
  if (!deleted || deleted.event_type !== 'message.deleted') throw new Error('Missing native Discord removal.');
  const e = await readEvent(deleted.idx);
  if (!e) throw new Error('The native Discord removal is missing its public tombstone.');
  verifyRemovalEvent(forum, c, deleted, e);
  return deleted;
}
