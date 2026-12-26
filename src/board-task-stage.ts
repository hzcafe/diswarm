import { hasTable } from './sqlite-columns.js';
import { nativeCheckpoint } from './board-journal.js';
export { journalCheckpoints, logColumns, nativeCheckpoint, taskJournal, taskLog, type NativeRow } from './board-journal.js';
import { temporaryDirectory } from './temporary-directory.js';
import { matchesFields } from './validation.js';
import { dependencyOrder } from './task-dependencies.js';
import type { OutboxRow } from './store.js';
import { sha256Hex, sha256Json } from './digest.js';
import { registryPath } from './install.js';
import { Database } from 'bun:sqlite';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { MessageView } from '@vercel/board';
import { boardAuthor, boardPrincipal, nativeRequest, openBoardAuthority, type BoardAuthority } from './board-authority.js';
import { copyBoardDatabase, copyRegular, outputDirectory, present, snapshotLiveRegistry } from './board-backup.js';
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
  const result = await authority.request(who.actor, path, nativeRequest(body, who.profile));
  if (!result.ok) {
    const failure = await result.json().catch(() => ({}));
    throw new Error(`Board stage ${path.split('?')[0]} returned ${result.status} (${failure.error?.code ?? 'request failed'}).`);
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
    {throw new Error('Source database integrity check failed.');}
  if (!hasTable(db, 'board_tasks') || !hasTable(db, 'board_events')) throw new Error('No task board in this backup.');
  const active =
    hasTable(db, 'board_workers') &&
    db.query("SELECT 1 FROM board_workers WHERE forum=? AND stage!='ended' LIMIT 1").get(forum);
  if (active) throw new Error('Drain active claims and workers on the source before taking a new backup.');
  const sum = createHash('sha256');
  const record = (row: unknown) => sum.update(JSON.stringify(row) + '\n');
  record('discordex-task-stage-v1');
  record(forum);
  record('views');
  const tasks = new Map<string, Task>();
  for (const { id, view } of db
    .query<{ id: string; view: string }, [string]>('SELECT id,view FROM board_tasks WHERE forum=? ORDER BY id')
    .iterate(forum)) {
    const task = JSON.parse(view) as Task;
    if (task.id !== id) throw new Error('Invalid task projection.');
    if (task.state === 'claimed')
      {throw new Error('Drain active claims and workers on the source before taking a new backup.');}
    tasks.set(id, task);
    record(task);
  }
  if (!tasks.size) throw new Error('This forum has no tasks in the backup.');
  const agents = new Map<string, string>();
  record('agents');
  // The parked source fingerprint covers the original identity registry. Replayed native events can also name
  // enrollments created by the active writer. Those are matched against board_native_enrollments instead.
  const ticket = hasTable(db, 'board_native_enrollments') ? writerHandoff(db, forum) : undefined;
  const additions = new Map(transferred(ticket)
    ? db.query<{agent:string;owner:string},string[]>('SELECT agent,owner FROM board_native_enrollments WHERE forum=? AND ticket=?')
        .all(forum,ticket.ticket).map(row=>[row.agent,row.owner] as const) : []);
  if (hasTable(db, 'board_agents'))
    {for (const row of db
      .query<
        { agent: string; owner: string },
        [string]
      >('SELECT agent,owner FROM board_agents WHERE forum=? ORDER BY agent')
      .iterate(forum)) {
      agents.set('agent:' + row.agent, 'discord:' + row.owner);
      const owner = additions.get(row.agent);
      if (owner === undefined) record(row);
      else if (owner === row.owner) additions.delete(row.agent);
      else throw new Error('A native enrollment has a different owner.');
    }}
  let events = 0;
    let cursor = 0;
    let receipts = 0;
  const lastActor = new Map<string, string>();
    const projected = new Map<string, ReturnType<typeof foldBoardTask>>();
  if(additions.size)throw new Error('A recorded native enrollment is absent.');
  record('history');
  for (const row of db
    .query<BoardEventRow, [string]>('SELECT seq,root,actor,at,fact FROM board_events WHERE forum=? ORDER BY seq')
    .iterate(forum)) {
    if (!tasks.has(row.root)) throw new Error('History references a missing task.');
    record(row);
    cursor = row.seq;
    events++;
    const fact = JSON.parse(row.fact);
    if (fact.type === 'message.posted' && projected.has(row.root))
      {throw new Error('Duplicate task root in the source history.');}
    projected.set(row.root, foldBoardTask(projected.get(row.root), row, fact));
    if (['task.failed', 'task.completed', 'task.blocked'].includes(fact.type)) lastActor.set(row.root, row.actor);
  }
  for (const [id, task] of tasks) {
    const rebuilt = projected.get(id);
    if (!rebuilt || !isDeepStrictEqual(JSON.parse(JSON.stringify(rebuilt)), task))
      {throw new Error('The task projection differs from its history for ' + id + '.');}
  }
  record('requests');
  for (const row of db
    .query('SELECT actor,request,digest,response FROM board_requests WHERE forum=? ORDER BY actor,request')
    .iterate(forum)) {
    record(row);
    receipts++;
  }
  record('deliveries');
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
  record('bridge-cursors');
  const prefix = 'board-inbox:' + forum + ':';
  const ingress = db
    .query<{ key: string; value: string }, [string, string]>('SELECT key,value FROM meta WHERE substr(key,1,length(?))=? ORDER BY key')
    .all(prefix, prefix);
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

async function importTasks(authority: BoardAuthority, source: Source) {
  const refs = new Map<string, string>();
  const order = dependencyOrder(source.tasks, task => task.needs, 'The source prerequisite graph has a cycle.')
    .map(id => source.tasks.get(id)!);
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
    {if (task.needs.length)
      {await api(authority, { actor: task.owner }, '/tasks/' + refs.get(task.id) + '/needs', {
        needs: task.needs.map((id) => refs.get(id))
      });}}
  for (const task of order) {
    const owner = { actor: task.owner };
      const path = '/tasks/' + refs.get(task.id);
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
      {await api(authority, worker, path + '/complete', { ...proof, result: task.result ?? '' });}
    else if (task.state === 'failed') await api(authority, worker, path + '/fail', { ...proof, reason: task.reason });
    else if (task.state === 'blocked')
      {await api(authority, task.ownerHold ? owner : worker, path + '/block', {
        ...proof,
        reason: task.question,
        kind: task.holdKind
      });}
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

type TaskPage = { tasks: Array<{ message: MessageView }>; cursor: string };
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
  const listed = new Map<string, MessageView>();
  const reader = { actor: source.tasks.values().next().value!.owner };
  await readTaskListing(channelFor(source.forum), path => api(authority, reader, path), message => {
    if (listed.has(message.id)) throw new Error('Unexpected task in the staged board.');
    listed.set(message.id, message);
  }, () => new Error('The staged task listing did not advance.'));
  const refs = new Map<string, MessageView>();
  for (const task of source.tasks.values()) {
    const { message } = await api<{ message: MessageView }>(authority, { actor: task.owner }, '/posts/' + clientKey(source.forum, task.id));
    const root = listed.get(message.id);
    if (!root) throw new Error('The staged task listing is incomplete.');
    refs.set(task.id, root);
    listed.delete(message.id);
  }
  if (listed.size) throw new Error('Unexpected task in the staged board.');
  return Array.from(source.tasks.values(), task => {
    const root = refs.get(task.id)!;
    const owner = boardPrincipal(task.owner);
    const expectedAssignee = task.assignee ? nativeActor(assignmentIdentity(task.assignee, task.owner, source.agents.get(task.assignee))) : null;
    if (
      !matchesTaskContent(root, task) ||
      !root.noSync || root.deleted || root.by.actor !== owner ||
      !matchesFields(root, { channel: channelFor(source.forum), re: null }) ||
      !matchesFields(root.task, { owner, for: expectedAssignee, claim: null, result: task.result ?? null }) ||
      root.task.epoch > task.epoch ||
      !isDeepStrictEqual([...root.task.needs].sort(), task.needs.map((id) => refs.get(id)!.id).sort())
    )
      {throw new Error('Native read-back differs from original task ' + task.id + ' (' + task.state + ').');}
    return { source: task.id, upstream: root.id, sourceEpoch: task.epoch, upstreamEpoch: root.task.epoch };
  });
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
  const manifest = join(stage, 'manifest.json');
    const certificate = join(stage, 'publication.json');
  if (!(await lstat(manifest)).isFile() || !(await lstat(certificate)).isFile())
    {throw new Error('Invalid signed task stage.');}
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
    {throw new Error('The signed native stage audience is unavailable for this forum.');}
  return { report, bindings };
}

type StageOperation =
  | { kind: 'import' | 'verify'; plan: ReturnType<typeof discussionPlan> }
  | { kind: 'recover'; parked: Parameters<typeof discussionPlan>[2] };

export async function buildStageReport(dir: string, db: Database, source: Source, operation: StageOperation) {
  await using native = await openBoardAuthority(dir);
  if (operation.kind === 'import') await importTasks(native, source);
  const mappings = await verifyTasks(native, source);
  const plan = operation.kind === 'recover'
    ? operation.parked && discussionPlan(db, source, operation.parked)
    : operation.plan;
  const discussion = plan ? await stageDiscussion({ db, plan, source, mappings, authority: native, dir, write: operation.kind === 'import' }) : undefined;
  // On macOS the read-only checkpoint needs the SQLite files held open by the native Board.
  const nativeHistory = nativeCheckpoint(dir);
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
    {throw new Error('Invalid staged authority directory.');}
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
  await using scratch = await temporaryDirectory(join(tmpdir(), 'discordex-stage-source-'));
  if (mode === 'live') snapshotLiveRegistry(sourceDir, scratch.path);
  else await copyBoardDatabase(sourceDir, scratch.path);
  using db = new Database(registryPath(scratch.path), { readonly: true, strict: true });
  if (mode === 'live' && transferred(writerHandoff(db, forum)))
    {throw new Error('This forum has transferred its writer. Use the managed stage and seal-native for recovery.');}
  const source = sourceState(db, forum);
    const plan = discussionPlan(db, source);
  const signingKey = stageSigningKey(db, forum);
  const digest = sha256Json([source.sourceDigest, plan.fingerprint, signingKey ? 'publication-v1' : null]);
  const directory = join(parent, 'task-board-v3-' + forum + '-' + digest);
  const verify = (path: string) => verifyTaskStage(path, scratch.path, db, source, plan, signingKey);
  async function buildStage() {
    await using build = await temporaryDirectory(join(parent, '.discordex-task-stage-'));
    const report = await buildStageReport(join(build.path, 'upstream'), db, source, { kind: 'import', plan });
    const exclusive = { mode: 0o600, flag: 'wx' } as const;
    await writeFile(join(build.path, 'manifest.json'), JSON.stringify(report, null, 2) + '\n', exclusive);
    if (signingKey) {
      const certificate = { bindings: plan.bindings, signature: publicationSignature(signingKey, report, plan.bindings) };
      await writeFile(join(build.path, 'publication.json'), JSON.stringify(certificate) + '\n', exclusive);
    }
    const reportOnDisk = await verify(build.path);
    return await build.publish(directory) ? reportOnDisk : undefined;
  }
  const created = await present(directory) ? undefined : await buildStage();
  const checked = created ?? await verify(directory);
  return {
    directory,
    reused: created === undefined,
    sourceDigest: source.sourceDigest,
    tasks: checked.mappings.length,
    events: checked.events,
    requestReceipts: checked.requestReceipts,
    deliveryCheckpoints: checked.deliveries.length,
    ingressCursors: checked.ingress.length,
    discussionCopies: checked.discussion!.copies.length,
    deferredEntries: checked.discussion!.deferred.length
  };
}
