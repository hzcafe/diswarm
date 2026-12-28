import { logColumns, taskLog, type NativeRow } from './board-journal.js';
import { hasTable } from './sqlite-columns.js';
import { sha256Json } from './digest.js';
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import type { LocalTimerTask } from '@vercel/board/backend-local';

import { registrySession, verifyObserver } from './board-managed-discord-removal.js';

const leaseSession = 'board-leases\x1fleases';
export type Expiry = { action: 'expire'; id: string; native: number; epoch: number; at: number };

// Board arms lease-ID-EPOCH-MILLIS on A2's leases session. Reconstructing A2's v1 schedule
// name also recovers the interval after task.claimed committed but before arm() ran.
function a2Id(input: string) {
  const bytes = createHash('sha1').update(input).digest().subarray(0, 16);
  bytes.writeUInt8((bytes.readUInt8(6) & 15) | 80, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 63) | 128, 8);
  const s = bytes.toString('hex');
  return [s.slice(0, 8), s.slice(8, 12), s.slice(12, 16), s.slice(16, 20), s.slice(20)].join('-');
}
function leaseEvent(clock: Expiry) {
  const id = a2Id(
    JSON.stringify([
      'a2:schedule:v1',
      'board-leases',
      'leases',
      null,
      `lease-${clock.native}-${clock.epoch}-${clock.at}`
    ])
  );
  const event = {
    id: a2Id(['a2:scheduled-event:v1', id, '0'].join('\0')),
    type: 'lease.due',
    payload: { id: clock.native, epoch: clock.epoch, at: clock.at }
  };
  return { id, event };
}
export function leaseTimer(clock: Expiry) {
  const { id, event } = leaseEvent(clock);
  return {
    version: 1,
    kind: 'append' as const,
    id,
    contract: 'board-leases',
    sessionId: 'leases',
    dueAt: clock.at,
    events: [event]
  };
}
export async function deliverExpiry(clock: Expiry, deliver: (t: LocalTimerTask) => Promise<void>) {
  await deliver(leaseTimer(clock));
  // Draining is idempotent, including when the append landed immediately before a restart.
  await deliver({ kind: 'drain', contract: 'board-leases', sessionId: 'leases', dueAt: clock.at });
}

type AlarmFact = { payload: unknown; digest: string | null };

function expectedAlarms(registry: Database, forum: string, ticket: string) {
  const expected = new Map<string, AlarmFact>();
  if (!hasTable(registry, 'board_managed_alarms')) return expected;
  for (const row of registry
    .query<
      { command: string; digest: string | null },
      [string, string]
    >('SELECT command,digest FROM board_managed_alarms WHERE forum=? AND ticket=?')
    .iterate(forum, ticket)) {
    const { event } = leaseEvent(JSON.parse(row.command));
    expected.set(event.id, { payload: event.payload, digest: row.digest });
  }
  return expected;
}

function matchesAlarm(row: NativeRow & { session_id: string }, fact: AlarmFact | undefined, index: number) {
  if (!fact || row.session_id !== leaseSession || row.idx !== index) return false;
  if (row.event_type !== 'lease.due' || row.cause !== null) return false;
  if (row.payload !== JSON.stringify(fact.payload)) return false;
  return fact.digest === null || sha256Json(row) === fact.digest;
}

export const auxiliaryVerifier = (registry: Database, forum: string, ticket: string) => (journal: Database) => {
  const expected = expectedAlarms(registry, forum, ticket);
  verifyObserver(registry, journal, forum, ticket);
  let index = 0;
  for (const row of journal
    .query<NativeRow & { session_id: string }, [string]>(
      `SELECT session_id,${logColumns} FROM a2_events WHERE session_id<>? ORDER BY session_id,idx`
    ).iterate(taskLog)) {
    if (row.session_id === registrySession) continue;
    index += 1;
    if (!matchesAlarm(row, expected.get(row.event_id), index))
      {throw new Error('Unexpected event in the native lease clock.');}
    expected.delete(row.event_id);
  }
  if ([...expected.values()].some((row) => row.digest !== null))
    {throw new Error('The native lease clock lost a confirmed event.');}
};
export function confirmedAlarm(journal: Database, command: Expiry) {
  const row = journal
    .query(
      'SELECT session_id,idx,event_type,payload,event_id,created_at,cause FROM a2_events WHERE session_id=? AND event_id=?'
    )
    .get(leaseSession, leaseEvent(command).event.id);
  if (!row) throw new Error('The native expiry has no lease clock receipt.');
  return sha256Json(row);
}
