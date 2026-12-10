import type { OutboxRow } from './store.js';
import { sha256Hex, sha256Json } from './digest.js';
import { registryPath } from './install.js';
import { Database } from 'bun:sqlite';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { MessageView } from '@vercel/board';
import { boardAuthor, boardPrincipal, openBoardAuthority, type BoardAuthority } from './board-authority.js';
import { copyBoardDatabase, copyRegular, outputDirectory, present, publishDirectory, snapshotLiveRegistry } from './board-backup.js';
import { transferred, writerHandoff } from './board-writer-park.js';
import { discussionPlan, stageDiscussion, type Discussion } from './board-task-discussion.js';
import { foldBoardTask, type BoardEventRow, type Task } from './board.js';

type Identity = { actor: string; profile?: string };
export type Mapping = { source: string; upstream: string; sourceEpoch: number; upstreamEpoch: number };
export const sourceLeaseEpoch = (mapping: Mapping, native: number) => mapping.sourceEpoch + native - mapping.upstreamEpoch;
export const nativeLeaseEpoch = (mapping: Mapping, source: number) => source - mapping.sourceEpoch + mapping.upstreamEpoch;
type Target = { task: MessageView; claim?: { epoch: number; token: string } };
const clientKey = (forum: string, id: string) => 'discordex-task-' + sha256Json([forum, id]);

async function api<T>(authority: BoardAuthority, who: Identity, path: string, body?: unknown): Promise<T> {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (who.profile) headers.set('x-board-profile', who.profile);
  const result = await authority.request(who.actor, path, {
    headers,
    method: body === undefined ? 'GET' : 'POST',
    body: JSON.stringify(body)
  });
  if (!result.ok) {
    const failure = await result.json().catch(() => ({}));
    throw new Error(
      'Board stage ' +
        path.split('?')[0] +
        ' returned ' +
        result.status +
        ' (' +
        (failure.error?.code ?? 'request failed') +
        ').'
    );
  }
  return result.json();
}
export function deterministicTask(forum: string, digest: string, id: string) {
  // The foreign key includes the fork's original source identity. Retries recreate the same UUID.
  const s = sha256Json([forum, digest, id]);
  return [s.slice(0, 8), s.slice(8, 12), '8' + s.slice(13, 16), 'a' + s.slice(17, 20), s.slice(20, 32)].join('-');
}

export const workerProfile = (actor: string, owner: string) => ({ actor: owner, profile: 'p-' + sha256Hex(actor).slice(0, 30) });

export function assignmentIdentity(actor: string, owner: string, agentOwner: string | undefined): Identity {
  const sameLocalOwner = actor.startsWith('local:') && owner.startsWith('local:') && actor.split('+')[0] === owner.split('+')[0];
  return actor === owner || agentOwner === owner || sameLocalOwner ? workerProfile(actor, owner) : { actor };
}
export const nativeActor = (who: Identity) => boardAuthor(who.actor, who.profile).actor;
const channelFor = (forum: string) => 'tasks/' + forum;

export function sourceState(db: Database, forum: string) {
  if (db.query<{ quick_check: string }, []>('PRAGMA quick_check').get()?.quick_check !== 'ok')
    throw new Error('Source database integrity check failed.');
  const tables = new Set(
    db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => r.name)
  );
  if (!tables.has('board_tasks') || !tables.has('board_events')) throw new Error('No task board in this backup.');
  const active =
    tables.has('board_workers') &&
    db.query("SELECT 1 FROM board_workers WHERE forum=? AND stage!='ended' LIMIT 1").get(forum);
  if (active) throw new Error('Drain active claims and workers on the source before taking a new backup.');
  const tasks = new Map<string, Task>();
  for (const { id, view } of db
    .query<{ id: string; view: string }, [string]>('SELECT id,view FROM board_tasks WHERE forum=? ORDER BY id')
    .iterate(forum)) {
    const task = JSON.parse(view) as Task;
    if (task.id !== id) throw new Error('Invalid task projection.');
    if (task.state === 'claimed')
      throw new Error('Drain active claims and workers on the source before taking a new backup.');
    tasks.set(id, task);
  }
  if (!tasks.size) throw new Error('This forum has no tasks in the backup.');
  const sum = createHash('sha256');
  const section = (name: string) => sum.update(JSON.stringify(name) + '\n');
  const record = (row: unknown) => sum.update(JSON.stringify(row) + '\n');
  section('discordex-task-stage-v1');
  record(forum);
  section('views');
  for (const task of tasks.values()) record(task);
  const agents = new Map<string, string>();
  section('agents');
  // The parked source fingerprint covers the original identity registry. Replayed native events can also name
  // enrollments created by the active writer. Those are matched against board_native_enrollments instead.
  const ticket=tables.has('board_native_enrollments') && writerHandoff(db,forum);
  const additions = new Map(ticket && (ticket.state==='native' || ticket.state==='sealed')
    ? db.query<{agent:string;owner:string},string[]>('SELECT agent,owner FROM board_native_enrollments WHERE forum=? AND ticket=?')
        .all(forum,ticket.ticket).map(row=>[row.agent,row.owner] as const) : []);
  if (tables.has('board_agents'))
    for (const row of db
      .query<
        { agent: string; owner: string },
        [string]
      >('SELECT agent,owner FROM board_agents WHERE forum=? ORDER BY agent')
      .iterate(forum)) {
      agents.set('agent:' + row.agent, 'discord:' + row.owner);
      if(additions.has(row.agent)){
        if(additions.get(row.agent)!==row.owner)throw new Error('A native enrollment has a different owner.');
        additions.delete(row.agent);
      }else record(row);
    }
  let events = 0,
    cursor = 0,
    receipts = 0;
  const lastActor = new Map<string, string>(),
    projected = new Map<string, ReturnType<typeof foldBoardTask>>();
  if(additions.size)throw new Error('A recorded native enrollment is absent.');
  section('history');
  for (const row of db
    .query<BoardEventRow, [string]>('SELECT seq,root,actor,at,fact FROM board_events WHERE forum=? ORDER BY seq')
    .iterate(forum)) {
    if (!tasks.has(row.root)) throw new Error('History references a missing task.');
    record(row);
    cursor = row.seq;
    events++;
    const fact = JSON.parse(row.fact);
    if (fact.type === 'message.posted' && projected.has(row.root))
      throw new Error('Duplicate task root in the source history.');
    projected.set(row.root, foldBoardTask(projected.get(row.root), row, fact));
    if (['task.failed', 'task.completed', 'task.blocked'].includes(fact.type)) lastActor.set(row.root, row.actor);
  }
  for (const [id, task] of tasks) {
    const rebuilt = projected.get(id);
    if (!rebuilt || !isDeepStrictEqual(JSON.parse(JSON.stringify(rebuilt)), task))
      throw new Error('The task projection differs from its history for ' + id + '.');
  }
  section('requests');
  for (const row of db
    .query('SELECT actor,request,digest,response FROM board_requests WHERE forum=? ORDER BY actor,request')
    .iterate(forum)) {
    record(row);
    receipts++;
  }
  section('deliveries');
  const deliveries = [];
  for (const row of db
    .query<OutboxRow, [string]>("SELECT * FROM outbox WHERE json_extract(payload,'$.boardTask.forum')=? ORDER BY key")
    .iterate(forum)) {
    const { payload, failure, ...receipt } = row;
    const checkpoint = {
      ...receipt,
      payloadDigest: sha256Hex(payload),
      failureDigest: failure === null ? null : sha256Hex(failure)
    };
    deliveries.push(checkpoint);
    record(checkpoint);
  }
  section('bridge-cursors');
  const ingress = db
    .query<
      { key: string; value: string },
      [string, string]
    >('SELECT key,value FROM meta WHERE substr(key,1,length(?))=? ORDER BY key')
    .all('board-inbox:' + forum + ':', 'board-inbox:' + forum + ':');
  for (const row of ingress) record(row);
  return {
    forum,
    tasks,
    agents,
    lastActor,
    sourceDigest: sum.digest('hex'),
    cursor,
    receipts,
    events,
    deliveries,
    ingress
  };
}
export type Source = ReturnType<typeof sourceState>;

function dependencyOrder(tasks: Map<string, Task>) {
  // Iterative ordering also handles a long dependency chain without growing the JS call stack.
  const outgoing = new Map<string, string[]>(),
    remaining = new Map<string, number>(),
    ordered: Task[] = [];
  for (const task of tasks.values()) {
    remaining.set(task.id, task.needs.length);
    if (!task.needs.length) ordered.push(task);
    for (const id of task.needs) {
      if (!tasks.has(id)) throw new Error('Missing source prerequisite for ' + task.id);
      const children = outgoing.get(id) ?? [];
      children.push(task.id);
      outgoing.set(id, children);
    }
  }
  for (const task of ordered)
    for (const id of outgoing.get(task.id) ?? []) {
      const n = remaining.get(id)! - 1;
      remaining.set(id, n);
      if (!n) ordered.push(tasks.get(id)!);
    }
  if (ordered.length !== tasks.size) throw new Error('The source prerequisite graph has a cycle.');
  return ordered;
}

async function importTasks(authority: BoardAuthority, source: Source) {
  const refs = new Map<string, string>();
  const order = dependencyOrder(source.tasks);
  for (const task of order) {
    const { task: root } = await api<Target>(authority, { actor: task.owner }, '/tasks', {
      id: clientKey(source.forum, task.id),
      channel: channelFor(source.forum),
      text: task.text,
      labels: task.labels ?? {},
      noSync: true
    });
    refs.set(task.id, root.id);
  }
  // Install all edges while the roots are open, including edges whose prerequisite was later canceled.
  for (const task of order)
    if (task.needs.length)
      await api(authority, { actor: task.owner }, '/tasks/' + refs.get(task.id) + '/needs', {
        needs: task.needs.map((id) => refs.get(id))
      });
  for (const task of order) {
    const owner = { actor: task.owner },
      path = '/tasks/' + refs.get(task.id);
    const actor = source.lastActor.get(task.id) ?? task.owner;
    const worker = actor === task.owner && actor !== task.assignee
      ? owner
      : assignmentIdentity(actor, task.owner, source.agents.get(actor));
    const needsClaim =
      task.state === 'completed' || task.state === 'failed' || (task.state === 'blocked' && !task.ownerHold);
    const claim = needsClaim ? (await api<Target>(authority, worker, path + '/claim', {})).claim : undefined;
    if (needsClaim && !claim) throw new Error('Target did not grant the import claim.');
    if (task.assignee) {
      const assignee = assignmentIdentity(task.assignee, task.owner, source.agents.get(task.assignee));
      if (assignee.actor !== task.owner) throw new Error('The backup cannot establish the assignee’s owner.');
      await api(authority, owner, path + '/assign', { for: nativeActor(assignee) });
    }
    const proof = claim ? { epoch: claim.epoch, token: claim.token } : {};
    if (task.state === 'completed')
      await api(authority, worker, path + '/complete', { ...proof, result: task.result ?? '' });
    else if (task.state === 'failed') await api(authority, worker, path + '/fail', { ...proof, reason: task.reason });
    else if (task.state === 'blocked')
      await api(authority, task.ownerHold ? owner : worker, path + '/block', {
        ...proof,
        reason: task.question,
        kind: task.holdKind
      });
    else if (task.state === 'canceled') await api(authority, owner, path + '/cancel', { reason: task.reason });
  }
}

export function matchesTaskContent(
  root: MessageView,
  task: Task
): root is MessageView & { task: NonNullable<MessageView['task']> } {
  const native = root.task;
  const labels = { ...root.labels };
  delete labels['board.task'];
  return !!native &&
    root.text === task.text &&
    native.state === task.state &&
    isDeepStrictEqual(labels, task.labels ?? {}) &&
    native.reason === (task.reason ?? null) &&
    (native.blocked?.reason ?? null) === (task.question ?? null) &&
    (native.blocked?.kind ?? null) === (task.state === 'blocked' ? (task.holdKind ?? null) : null);
}

type TaskPage = { tasks: { message: MessageView }[]; cursor: string };
export async function readTaskListing(
  channel: string,
  read: (path: string) => Promise<TaskPage>,
  visit: (root: MessageView) => void,
  stalled: () => Error
) {
  const query = new URLSearchParams({ channel, state: 'all', limit: '100' });
  for (;;) {
    const page = await read('/tasks?' + query);
    if (!page.tasks.length) return;
    for (const { message } of page.tasks) visit(message);
    if (!page.cursor || page.cursor === query.get('after')) throw stalled();
    query.set('after', page.cursor);
  }
}

async function verifyTasks(authority: BoardAuthority, source: Source) {
  const refs = new Map<string, MessageView>(),
    mapped: Mapping[] = [];
  for (const task of source.tasks.values()) {
    const { message } = await api<{ message: MessageView }>(
      authority,
      { actor: task.owner },
      '/posts/' + clientKey(source.forum, task.id)
    );
    // Look up by upstream-issued ID too. A retry receipt alone can describe the original create.
    const thread = await api<{ message: MessageView }>(
      authority,
      { actor: task.owner },
      '/messages/' + encodeURIComponent(message.id) + '?limit=1'
    );
    refs.set(task.id, thread.message);
  }
  for (const task of source.tasks.values()) {
    const root = refs.get(task.id)!;
    const expectedAssignee = task.assignee ? nativeActor(assignmentIdentity(task.assignee, task.owner, source.agents.get(task.assignee))) : null;
    if (
      !matchesTaskContent(root, task) ||
      root.channel !== channelFor(source.forum) ||
      !root.noSync ||
      root.deleted ||
      root.re !== null ||
      root.by.actor !== boardPrincipal(task.owner) ||
      root.task.owner !== boardPrincipal(task.owner) ||
      root.task.for !== expectedAssignee ||
      root.task.claim !== null ||
      root.task.epoch > task.epoch ||
      !isDeepStrictEqual([...root.task.needs].sort(), task.needs.map((id) => refs.get(id)!.id).sort()) ||
      root.task.result !== (task.result ?? null)
    )
      throw new Error('Native read-back differs from original task ' + task.id + ' (' + task.state + ').');
    mapped.push({ source: task.id, upstream: root.id, sourceEpoch: task.epoch, upstreamEpoch: root.task.epoch });
  }
  const missing = new Set(mapped.map((row) => row.upstream));
  const principal = { actor: source.tasks.values().next().value!.owner };
  await readTaskListing(channelFor(source.forum), path => api(authority, principal, path), message => {
    if (!missing.delete(message.id)) throw new Error('Unexpected task in the staged board.');
  }, () => new Error('The staged task listing did not advance.'));
  if (missing.size) throw new Error('The staged task listing is incomplete.');
  return mapped;
}

// A2 stores its canonical local sessions separately from derived views and consumer cursors.
export type NativeRow = {
  idx: number;
  event_type: string;
  payload: string;
  event_id: string;
  created_at: number;
  cause: string | null;
};
export const taskLog = 'board\x1fboard';
export const logColumns = 'idx,event_type,payload,event_id,created_at,cause';
export function* taskJournal(db: Database, after = -Infinity, through = Infinity) {
  using rows = db.prepare<NativeRow, [string, number, number]>(
    `SELECT ${logColumns} FROM a2_events WHERE session_id=? AND idx>? AND idx<=? ORDER BY idx`
  );
  yield* rows.iterate(taskLog, after, through);
}
export function nativeCheckpoint(dir: string, through = Number.MAX_SAFE_INTEGER, verifyClock?: (db:Database)=>void) {
  using db = new Database(join(dir, 'local.db'), { readonly: true, strict: true });
  if (verifyClock) verifyClock(db);
  else if (db.query('SELECT 1 FROM a2_events WHERE session_id<>? LIMIT 1').get(taskLog))
    throw Error('Unexpected native session in the task stage.');
  const sum = createHash('sha256');
  let cursor = 0;
  for (const row of taskJournal(db, -Infinity, through)) {
    if (row.idx !== cursor + 1) throw Error('The parked task history has a gap.');
    cursor = row.idx;
    sum.update(JSON.stringify(row) + '\n');
  }
  return { cursor, sha256: sum.digest('hex') };
}
type StageFormat = { format: 2; discussion?: never } | { format: 3; discussion: Discussion };
export type StageReport = Awaited<ReturnType<typeof buildStageReport>>;
export type PublicationBindings = ReturnType<typeof discussionPlan>['bindings'];
export function stageSigningKey(db: Database, forum: string) {
  return db.query<{ value: string }, [string]>('SELECT value FROM meta WHERE key=?').get('board-secret:' + forum)?.value;
}
export function publicationSignature(secret: string, report: StageReport, bindings: PublicationBindings) {
  return createHmac('sha256', secret)
    .update(JSON.stringify(['discordex-native-publication-v1', report, bindings]))
    .digest('hex');
}

export async function readSignedTaskStage(stage: string, forum: string, secret: string) {
  const manifest = join(stage, 'manifest.json'),
    certificate = join(stage, 'publication.json');
  if (!(await lstat(manifest)).isFile() || !(await lstat(certificate)).isFile())
    throw new Error('Invalid signed task stage.');
  const report = JSON.parse(await readFile(manifest, 'utf8')) as StageReport;
  const { signature, bindings } = JSON.parse(await readFile(certificate, 'utf8')) as {
    signature: string;
    bindings: PublicationBindings;
  };
  if (
    report.format !== 3 ||
    report.forum !== forum ||
    report.authority !== '@vercel/board@0.57.0' ||
    !report.discussion ||
    !Array.isArray(bindings) ||
    typeof signature !== 'string' ||
    !/^[a-f0-9]{64}$/.test(signature) ||
    !timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(publicationSignature(secret, report, bindings), 'hex'))
  )
    throw new Error('The signed native stage audience is unavailable for this forum.');
  return { report, bindings };
}

type StageOperation =
  | { kind: 'import' | 'verify'; plan: ReturnType<typeof discussionPlan> }
  | { kind: 'recover'; manifest: StageFormat };

export async function buildStageReport(dir: string, db: Database, source: Source, operation: StageOperation) {
  const native = await openBoardAuthority(dir);
  let mappings: Mapping[], discussion: Discussion | undefined, nativeHistory: ReturnType<typeof nativeCheckpoint>;
  try {
    if (operation.kind === 'import') await importTasks(native, source);
    mappings = await verifyTasks(native, source);
    const plan = operation.kind === 'recover'
      ? operation.manifest.format === 3 && discussionPlan(db, source, operation.manifest.discussion)
      : operation.plan;
    if (plan) discussion = await stageDiscussion(db, plan, source, mappings, native, dir, operation.kind === 'import');
    // Read the journal while the board still has it open. Once it is closed, the SQLite that macOS ships
    // fails to open this database read-only; the release smoke test on macOS covers this.
    nativeHistory = nativeCheckpoint(dir);
  } finally {
    await native.close();
  }
  const format: StageFormat = discussion ? { format: 3, discussion } : { format: 2 };
  return {
    ...format, nativeHistory, authority: '@vercel/board@0.57.0', forum: source.forum,
    sourceDigest: source.sourceDigest, sourceCursor: source.cursor, events: source.events, requestReceipts: source.receipts,
    deliveries: source.deliveries, ingress: source.ingress, mappings
  };
}

export async function verifyTaskStage(
  location: string,
  scratch: string,
  db: Database,
  source: Source,
  plan: ReturnType<typeof discussionPlan>,
  signingKey: string | undefined
) {
  if (!(await lstat(location)).isDirectory() || !(await lstat(join(location, 'manifest.json'))).isFile())
    throw new Error('Invalid staged authority directory.');
  const saved = JSON.parse(await readFile(join(location, 'manifest.json'), 'utf8'));
  if (saved.sourceDigest !== source.sourceDigest) throw new Error('Staged source fingerprint changed.');
  const check = await mkdtemp(join(scratch, 'verification-'));
  await copyRegular(join(location, 'upstream'), check);
  const expected = await buildStageReport(check, db, source, { kind: 'verify', plan });
  if (!isDeepStrictEqual(saved, expected)) throw new Error('Staged mapping or delivery checkpoint changed.');
  if (signingKey && !isDeepStrictEqual(JSON.parse(await readFile(join(location, 'publication.json'), 'utf8')), {
    bindings: plan.bindings, signature: publicationSignature(signingKey, expected, plan.bindings)
  })) throw new Error('Staged publication audience differs from the source.');
  return expected;
}

/** Create an isolated, immutable-by-convention candidate. Runtime cutover is a separate operation. */
export async function stageBoardTasks(backup: string, forum: string, output: string, mode: 'stopped' | 'live' = 'stopped') {
  if (!/^[0-9]{1,20}$/.test(forum)) throw new Error('Supply a Discord forum ID.');
  const sourceDir = await realpath(backup);
  const parent = await outputDirectory(output, [sourceDir], 'Put the staged authority outside the backup.');
  const scratch = await mkdtemp(join(tmpdir(), 'discordex-stage-source-'));
  let build: string | undefined;
  try {
    if (mode === 'live') snapshotLiveRegistry(sourceDir, scratch);
    else await copyBoardDatabase(sourceDir, scratch);
    using db = new Database(registryPath(scratch), { readonly: true, strict: true });
    if (mode === 'live' && transferred(writerHandoff(db, forum)))
      throw new Error('This forum has transferred its writer. Use the managed stage and seal-native for recovery.');
    const source = sourceState(db, forum),
      plan = discussionPlan(db, source);
    const signingKey = stageSigningKey(db, forum);
    const digest = sha256Json([source.sourceDigest, plan.fingerprint, signingKey ? 'publication-v1' : null]);
    const directory = join(parent, 'task-board-v3-' + forum + '-' + digest);
    let checked: StageReport | undefined;
    if (!(await present(directory))) {
      build = await mkdtemp(join(parent, '.discordex-task-stage-'));
      const report = await buildStageReport(join(build, 'upstream'), db, source, { kind: 'import', plan });
      const exclusive = { mode: 0o600, flag: 'wx' } as const;
      await writeFile(join(build, 'manifest.json'), JSON.stringify(report, null, 2) + '\n', exclusive);
      if (signingKey) {
        const certificate = { bindings: plan.bindings, signature: publicationSignature(signingKey, report, plan.bindings) };
        await writeFile(join(build, 'publication.json'), JSON.stringify(certificate) + '\n', exclusive);
      }
      const candidate = await verifyTaskStage(build, scratch, db, source, plan, signingKey);
      if (await publishDirectory(build, directory)) {
        build = undefined;
        checked = candidate;
      }
    }
    const reused = checked === undefined;
    checked ??= await verifyTaskStage(directory, scratch, db, source, plan, signingKey);
    return {
      directory,
      reused,
      sourceDigest: source.sourceDigest,
      tasks: checked.mappings.length,
      events: checked.events,
      requestReceipts: checked.requestReceipts,
      deliveryCheckpoints: checked.deliveries.length,
      ingressCursors: checked.ingress.length,
      discussionCopies: checked.discussion!.copies.length,
      deferredEntries: checked.discussion!.deferred.length
    };
  } finally {
    if (build) await rm(build, { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
  }
}
