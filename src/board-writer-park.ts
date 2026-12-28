import { hasTable } from './sqlite-columns.js';
import type { StageReport } from './board-task-stage.js';
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';

export type Park = {
  generation: number;
  ticket: string;
  sourceDigest: string;
  nativeDigest: string;
  sourceCursor: number;
} & (
  | { state: 'parked' | 'released'; directory?: never; sealedHead?: never }
  | { state: 'native'; directory: string; sealedHead?: never }
  | { state: 'sealed'; directory: string; sealedHead: { cursor: number; sha256: string } }
);
export const sourceFenced = (handoff?: Park) => !!handoff && handoff.state !== 'released';
export const transferred = (park?: Park) => park?.state === 'native' || park?.state === 'sealed';
export const writerAvailable = (handoff?: Park) => !sourceFenced(handoff) || handoff?.state === 'native';
const key = (forum: string) => 'board-source-handoff:' + forum;
export function writerHandoff(db: Database, forum: string): Park | undefined {
  const value = db.query<{ value: string }, [string]>('SELECT value FROM meta WHERE key=?').get(key(forum))?.value;
  return value ? JSON.parse(value) : undefined;
}

export function matchesStage(park: Park | undefined, stage: StageReport) {
  return park?.sourceDigest === stage.sourceDigest && park.nativeDigest === stage.nativeHistory.sha256;
}

// Scope triggers by forum. An older connected bridge or a writer resuming after an await
// encounters the same fence. Other forums and ordinary session outbox rows remain writable.
function guards(db: Database, forum: string, install: boolean) {
  if (!/^\d{1,20}$/.test(forum)) throw new Error('Invalid task forum.');
  const scope = "'" + forum + "'";
  const predicates: Record<string, (row: string) => string> = {
    board_events: (row) => row + '.forum=' + scope,
    board_requests: (row) => row + '.forum=' + scope,
    board_tasks: (row) => row + '.forum=' + scope,
    outbox: (row) => `json_extract(${row}.payload,'$.boardTask.forum')=${scope}`,
    meta: (row) => `${row}.key GLOB 'board-inbox:${forum}:*'`
  };
  if (hasTable(db, 'board_agents')) predicates.board_agents = (row) => row + '.forum=' + scope;
  for (const [name, matches] of Object.entries(predicates)) {
    for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
      const guard = 'dx_park_' + forum + '_' + name + '_' + operation;
      if (!install) {
        db.exec('DROP TRIGGER IF EXISTS ' + guard);
        continue;
      }
      const condition =
        operation === 'INSERT'
          ? matches('NEW')
          : operation === 'DELETE'
            ? matches('OLD')
            : '(' + matches('OLD') + ' OR ' + matches('NEW') + ')';
      // A credential rotation preserves the native identity mapping.
      const columns = name === 'board_agents' && operation === 'UPDATE' ? ' OF forum,agent,owner' : '';
      db.exec(`CREATE TRIGGER ${guard} BEFORE ${operation}${columns} ON ${name} WHEN ${condition}
        BEGIN SELECT RAISE(ABORT,'Task writer is parked for handoff.'); END`);
    }
  }
}

// Extend the native generation with a new enrollment. Pre-existing actor-to-owner mappings remain fenced.
export function recordNativeEnrollment(db: Database, forum: string, agent: string, owner: string) {
  const handoff = writerHandoff(db, forum);
  if (!sourceFenced(handoff)) return;
  if (!db.inTransaction || handoff?.state !== 'native' || !/^\d{1,20}$/.test(forum))
    {throw new Error('The task writer is parked or sealed.');}
  db.exec(`CREATE TABLE IF NOT EXISTS board_native_enrollments(
    forum TEXT NOT NULL,ticket TEXT NOT NULL,agent TEXT NOT NULL,owner TEXT NOT NULL,PRIMARY KEY(forum,ticket,agent));`);
  const name = 'dx_park_' + forum + '_board_agents_INSERT';
  const guard = db
    .query<{ sql: string }, string[]>("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?")
    .get(name);
  if (!guard) throw new Error('The native identity fence is missing.');
  if (!guard.sql.includes('board_native_enrollments')) {
    db.exec(`DROP TRIGGER ${name};
      CREATE TRIGGER ${name} BEFORE INSERT ON board_agents WHEN NEW.forum='${forum}' AND NOT EXISTS(
        SELECT 1 FROM board_native_enrollments n JOIN meta m ON m.key='board-source-handoff:'||n.forum
        WHERE n.forum=NEW.forum AND n.agent=NEW.agent AND n.owner=NEW.owner AND n.ticket=json_extract(m.value,'$.ticket')
        AND json_extract(m.value,'$.state')='native')
      BEGIN SELECT RAISE(ABORT,'Task writer is parked for handoff.'); END;`);
  }
  db.query('INSERT INTO board_native_enrollments VALUES(?,?,?,?)').run(forum, handoff.ticket, agent, owner);
}

export type ParkRequest = { expectedGeneration: number; stage: StageReport; ready: boolean };

const alreadyParked = (old: Park | undefined, { expectedGeneration, stage }: ParkRequest) =>
  old?.state === 'parked' && old.generation === expectedGeneration + 1 && matchesStage(old, stage);

export function parkWriter(db: Database, forum: string, request: ParkRequest): Park | undefined {
  const { expectedGeneration, stage, ready } = request;
  if (!db.inTransaction) throw new Error('Park the task writer in the checked source transaction.');
  const old = writerHandoff(db, forum);
  if (old && alreadyParked(old, request)) return old;
  if (!ready) return undefined;
  if (sourceFenced(old) || (old?.generation ?? 0) !== expectedGeneration)
    {throw new Error('The writer generation changed. Refresh the cutover check.');}
  const receipt: Park = {
    state: 'parked',
    ticket: randomUUID(),
    generation: expectedGeneration + 1,
    sourceDigest: stage.sourceDigest,
    nativeDigest: stage.nativeHistory.sha256,
    sourceCursor: stage.sourceCursor
  };
  guards(db, forum, true);
  db.query('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run(key(forum), JSON.stringify(receipt));
  return receipt;
}

export type TransferRequest = { ticket: string; directory: string; head?: Park['sealedHead'] };

export function transferWriter(db: Database, forum: string, { ticket, directory, head }: TransferRequest) {
  if (!db.inTransaction) throw new Error('Transfer the writer in its checked transaction.');
  const before = writerHandoff(db, forum);
  if (
    !before ||
    before.ticket !== ticket ||
    before.state !== (head ? 'native' : 'parked') ||
    (head && before.directory !== directory)
  )
    {throw new Error('The task writer handoff changed.');}
  const next: Park = {
    ...before,
    directory,
    generation: before.generation + 1,
    ...(head ? { state: 'sealed', sealedHead: head } : { state: 'native' })
  };
  db.query('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify(next), key(forum));
  return next;
}

export function releaseWriter(db: Database, forum: string, ticket: string, detachedHead?: Park['sealedHead']) {
  return db
    .transaction(() => {
      const park = writerHandoff(db, forum);
      if (!park || park.ticket !== ticket)
        {throw new Error('The ticket does not identify the current task writer handoff.');}
      if (park.state === 'released') return park;
      if (
        park.state !== 'parked' &&
        !(
          park.state === 'sealed' &&
          detachedHead &&
          park.sealedHead.cursor === detachedHead.cursor &&
          park.sealedHead.sha256 === detachedHead.sha256
        )
      )
        {throw new Error('The task writer was transferred. Recover its changes before rollback.');}
      guards(db, forum, false);
      const { directory: _directory, sealedHead: _sealedHead, ...base } = park;
      const receipt: Park = { ...base, state: 'released', generation: park.generation + 1 };
      db.query('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify(receipt), key(forum));
      return receipt;
    })
    .immediate();
}
