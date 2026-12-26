import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import type { MatchView, MessageView } from '@vercel/board';
import { sha256Json } from './digest.js';
import {
  readChain, watcherIdle, watcherProfile, WatchRequestError,
  type Api, type ManagedWatcher, type WatchEffect, type WatchSpec
} from './board-watchers-spec.js';

const maxDepth = 4;

export type DeliverHooks = {
  api: Api;
  changed: () => void;
  resolveParent: (m: MessageView) => Promise<WatchEffect | null | 'unknown'>;
  sourceAvailable: (id: string) => Promise<boolean>;
};
export type Reminder = { actor: string; request: string; text: string; when: string };

type Classified = { state: string; chain: string[]; parent: WatchEffect | null };
const prepared: Classified = { state: 'prepared', chain: [], parent: null };

function relevant(w: ManagedWatcher, match: MatchView) {
  const m = match.event.message;
  const spec: WatchSpec = JSON.parse(w.spec);
  return !!m && !m.deleted && m.channel === w.channel && match.event.type === spec.event && match.watcher === w.name;
}

async function classifyMatch(w: ManagedWatcher, match: MatchView, resolveParent: DeliverHooks['resolveParent']): Promise<Classified> {
  const m = match.event.message;
  if (!m || !relevant(w, match)) return { ...prepared, state: 'filtered' };
  if (match.event.type !== 'message.posted' || m.schedule) return prepared;
  const found = await resolveParent(m);
  if (found === 'unknown') return { ...prepared, state: 'unknown-origin' };
  if (!found) return prepared;
  const chain = readChain(found.chain);
  if (chain.includes(w.name)) return { state: 'cycle', chain, parent: found };
  return { state: chain.length >= maxDepth ? 'depth' : 'prepared', chain, parent: found };
}

function effectSource(match: MatchView) {
  const m = match.event.message;
  if (!m) return { source: '', root: '', actor: match.event.actor?.id ?? '' };
  return { source: m.id, root: m.re ?? m.id, actor: match.event.actor?.id ?? m.by.actor };
}

function originBudgetUsed(db: Database, origin: string) {
  return db
    .query<
      { n: number },
      [string]
    >("SELECT count(*) AS n FROM board_space_watch_effects WHERE origin=? AND state IN ('prepared','sent','unavailable','declined','failed')")
    .get(origin)?.n ?? 0;
}

function recordEffect(db: Database, w: ManagedWatcher, match: MatchView, classified: Classified) {
  const { chain, parent } = classified;
  const origin = parent?.origin ?? w.space + '/' + match.event.cursor;
  const key = 'dx-effect-' + sha256Json([w.gen, match.id]);
  const { source, root, actor } = effectSource(match);
  db.transaction(() => {
    const state = classified.state === 'prepared' && originBudgetUsed(db, origin) >= 8 ? 'budget' : classified.state;
    db.query(
      `INSERT INTO board_space_watch_effects(gen,matchId,lease,source,cursor,root,origin,sourceActor,eventKind,parent,chain,effect,state) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(gen,matchId) DO UPDATE SET lease=excluded.lease,acked=0`
    ).run(
      w.gen, match.id, match.lease, source, match.event.cursor, root, origin, actor,
      match.event.type, parent?.effect ?? null, JSON.stringify([...chain, w.name]), key, state
    );
  }).immediate();
}

function savedEffect(db: Database, gen: string, matchId: string) {
  const job = db
    .query<WatchEffect, [string, string]>('SELECT * FROM board_space_watch_effects WHERE gen=? AND matchId=?')
    .get(gen, matchId);
  if (!job) throw new Error('The watcher effect was not recorded.');
  return job;
}

async function leaseMatch(db: Database, w: ManagedWatcher, hooks: DeliverHooks) {
  const { matches } = await hooks.api<{ matches: MatchView[] }>('/watchers/matches?limit=1');
  const match = matches[0];
  if (!match) return undefined;
  recordEffect(db, w, match, await classifyMatch(w, match, hooks.resolveParent));
  return savedEffect(db, w.gen, match.id);
}

// A native write can have landed just before a kill or before its source disappeared.
async function existingReceipt(w: ManagedWatcher, job: WatchEffect, api: Api) {
  try {
    return (await api<{ message: MessageView }>('/posts/' + job.effect, undefined, w.name)).message;
  } catch (e) {
    if (!(e instanceof WatchRequestError) || e.status !== 404) throw e;
    return undefined;
  }
}

async function nativeReceipt(w: ManagedWatcher, job: WatchEffect, hooks: DeliverHooks) {
  const spec: WatchSpec = JSON.parse(w.spec);
  const existing = await existingReceipt(w, job, hooks.api);
  if (existing) return existing;
  if (!(await hooks.sourceAvailable(job.source))) throw new WatchRequestError(404, 'source_unavailable', 'source');
  return (
    await hooks.api<{ message: MessageView }>(
      '/messages',
      { re: job.source, id: job.effect, text: spec.reply, noSync: true },
      w.name
    )
  ).message;
}

const effectFailure = (e: WatchRequestError) =>
  e.code === 'dropped' ? 'declined' : [403, 404].includes(e.status) ? 'unavailable' : 'failed';

async function sendEffect(db: Database, w: ManagedWatcher, job: WatchEffect, hooks: DeliverHooks) {
  try {
    const message = await nativeReceipt(w, job, hooks);
    if (message.channel !== w.channel || message.by.actor !== watcherProfile(w) || message.re !== job.root || !message.noSync)
      {throw new Error('Unexpected watcher receipt.');}
    db.query("UPDATE board_space_watch_effects SET nativeId=?,state='sent' WHERE effect=?").run(message.id, job.effect);
    hooks.changed();
  } catch (e) {
    if (!(e instanceof WatchRequestError) || ![400, 403, 404, 409, 422].includes(e.status)) throw e;
    db.query('UPDATE board_space_watch_effects SET state=?,reason=? WHERE effect=?').run(
      effectFailure(e),
      e.reason || e.code,
      job.effect
    );
  }
}

async function ackEffect(db: Database, job: WatchEffect, api: Api) {
  let acked = 1;
  try {
    await api('/watchers/matches/' + encodeURIComponent(job.matchId) + '/ack', { lease: job.lease });
  } catch (e) {
    if (!(e instanceof WatchRequestError) || !['stale_lease', 'no_match'].includes(e.code)) throw e;
    if (e.code === 'stale_lease') acked = -1; // Await the native queue's new lease, retaining the committed output.
  }
  db.query('UPDATE board_space_watch_effects SET acked=? WHERE effect=?').run(acked, job.effect);
}

// Recover effects before leasing more work. Their client IDs and destinations were reserved before sending.
export async function deliverEffect(db: Database, w: ManagedWatcher, hooks: DeliverHooks) {
  const pending = db
    .query<
      WatchEffect,
      [string]
    >('SELECT * FROM board_space_watch_effects WHERE gen=? AND acked=0 ORDER BY rowid LIMIT 1')
    .get(w.gen);
  const job = pending ?? await leaseMatch(db, w, hooks);
  if (!job) return watcherIdle;
  if (job.state === 'prepared') await sendEffect(db, w, job, hooks);
  await ackEffect(db, job, hooks.api);
  return 0;
}

function savedReminder(db: Database, w: ManagedWatcher, { actor, request }: Reminder, signature: string) {
  db.query(
    'INSERT OR IGNORE INTO board_space_watch_reminders(gen,actor,request,digest,marker) VALUES(?,?,?,?,?)'
  ).run(w.gen, actor, request, signature, randomUUID());
  const saved = db
    .query<
      { marker: string; id: string | null; digest: string },
      string[]
    >('SELECT marker,id,digest FROM board_space_watch_reminders WHERE gen=? AND actor=? AND request=?')
    .get(w.gen, actor, request);
  if (!saved || saved.digest !== signature) throw new Error('This reminder confirmation was used with different input.');
  return saved;
}

function reminderLabels(w: ManagedWatcher, marker: string) {
  const spec: WatchSpec = JSON.parse(w.spec);
  const labels: Record<string, string> = {};
  if (spec.label) {
    const at = spec.label.indexOf('=');
    labels[spec.label.slice(0, at)] = spec.label.slice(at + 1);
  }
  labels['discordex.wake'] = marker;
  return labels;
}

export async function remindWatcher(db: Database, w: ManagedWatcher, reminder: Reminder, api: Api) {
  const { text, when } = reminder;
  if (!text.trim() || text.length > 2000 || !/^\d+(?:\.\d+)?[smhd]$/.test(when))
    {throw new Error('Supply a message and a relative delay such as 30m.');}
  const saved = savedReminder(db, w, reminder, sha256Json([when, text]));
  if (saved.id) return { id: saved.id };
  const schedules = await api<{ schedules: Array<{ id: string; labels?: Record<string, string>; by: { actor: string } }> }>(
    '/schedules?all=1&channel=' + encodeURIComponent(w.channel)
  );
  let id = schedules.schedules.find(
    (s) => s.by.actor === watcherProfile(w) && s.labels?.['discordex.wake'] === saved.marker
  )?.id;
  if (!id) {
    const result = await api<{ schedule: { id: string } }>(
      '/schedules',
      { channel: w.channel, text, in: when, labels: reminderLabels(w, saved.marker), noSync: true },
      w.name
    );
    id = result.schedule.id;
  }
  db.query('UPDATE board_space_watch_reminders SET id=? WHERE marker=?').run(id, saved.marker);
  return { id };
}
