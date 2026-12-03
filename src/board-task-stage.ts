import { registryPath } from './install.js';
import { Database } from 'bun:sqlite';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { MessageView } from '@vercel/board';
import { boardPrincipal, openBoardAuthority } from './board-authority.js';
import { copyBoardDatabase, copyRegular, present, snapshotLiveRegistry } from './board-backup.js';
import { writerHandoff } from './board-writer-park.js';
import { discussionPlan, stageDiscussion, type Discussion } from './board-task-discussion.js';
import { foldBoardTask, type Task } from './board.js';

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
type Identity = { actor: string; profile?: string };
export type Mapping = { source: string; upstream: string; sourceEpoch: number; upstreamEpoch: number };
type Authority = Awaited<ReturnType<typeof openBoardAuthority>>;
type Target = { task: MessageView; claim?: { epoch: number; token: string } };
const clientKey = (forum: string, id: string) => 'discordex-task-' + hash(JSON.stringify([forum, id]));

async function api<T>(authority: Authority, who: Identity, path: string, body?: unknown): Promise<T> {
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
  const s = hash(JSON.stringify([forum, digest, id]));
  return [s.slice(0, 8), s.slice(8, 12), '8' + s.slice(13, 16), 'a' + s.slice(17, 20), s.slice(20, 32)].join('-');
}

export function identity(actor: string, owner: string, agents: Map<string, string>): Identity {
  if (
    actor !== owner &&
    (agents.get(actor) === owner ||
      (actor.startsWith('local:') && owner.startsWith('local:') && actor.split('+')[0] === owner.split('+')[0]))
  )
    return { actor: owner, profile: 'p-' + hash(actor).slice(0, 30) };
  return { actor };
}
// Board reserves assignments for a profile of the owner, including an explicit assignment to oneself.
export function assignmentIdentity(actor:string,owner:string,agents:Map<string,string>):Identity {
  return actor===owner ? {actor:owner,profile:'p-'+hash(actor).slice(0,30)} : identity(actor,owner,agents);
}
export const nativeActor = (who: Identity) => boardPrincipal(who.actor) + (who.profile ? '+' + who.profile : '');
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
  // enrollments created by the active writer, all of which must have their recorded owner in this backup.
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
    .query<
      { seq: number; root: string; actor: string; at: number; fact: string },
      [string]
    >('SELECT seq,root,actor,at,fact FROM board_events WHERE forum=? ORDER BY seq')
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
    .query<
      {
        key: string;
        channel: string;
        message: string | null;
        revision: number;
        generation: number;
        pending: number;
        blocked: number;
        partial: number;
        firstSendRevision: number | null;
        payload: string;
        attempts: number;
        nextAttempt: number;
        failure: string | null;
      },
      [string]
    >("SELECT * FROM outbox WHERE json_extract(payload,'$.boardTask.forum')=? ORDER BY key")
    .iterate(forum)) {
    const { payload, failure, ...receipt } = row;
    const checkpoint = {
      ...receipt,
      payloadDigest: hash(payload),
      failureDigest: failure === null ? null : hash(failure)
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

async function importTasks(authority: Authority, source: Source) {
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
    const worker = actor === task.assignee
      ? assignmentIdentity(actor, task.owner, source.agents)
      : identity(actor, task.owner, source.agents);
    const needsClaim =
      task.state === 'completed' || task.state === 'failed' || (task.state === 'blocked' && !task.ownerHold);
    const claim = needsClaim ? (await api<Target>(authority, worker, path + '/claim', {})).claim : undefined;
    if (needsClaim && !claim) throw new Error('Target did not grant the import claim.');
    if (task.assignee) {
      const assignee = assignmentIdentity(task.assignee, task.owner, source.agents);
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

export async function verifyTasks(authority: Authority, source: Source) {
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
    const root = refs.get(task.id)!,
      native = root.task;
    const expectedAssignee = task.assignee ? nativeActor(assignmentIdentity(task.assignee, task.owner, source.agents)) : null;
    const labels = { ...root.labels };
    delete labels['board.task'];
    if (
      !native ||
      root.channel !== channelFor(source.forum) ||
      root.text !== task.text ||
      !root.noSync ||
      root.deleted ||
      root.re !== null ||
      root.by.actor !== boardPrincipal(task.owner) ||
      native.owner !== boardPrincipal(task.owner) ||
      native.for !== expectedAssignee ||
      native.state !== task.state ||
      native.claim !== null ||
      native.epoch > task.epoch ||
      !isDeepStrictEqual([...native.needs].sort(), task.needs.map((id) => refs.get(id)!.id).sort()) ||
      !isDeepStrictEqual(labels, task.labels ?? {}) ||
      native.result !== (task.result ?? null) ||
      native.reason !== (task.reason ?? null) ||
      (native.blocked?.reason ?? null) !== (task.question ?? null) ||
      (native.blocked?.kind ?? null) !== (task.state === 'blocked' ? (task.holdKind ?? null) : null)
    )
      throw new Error('Native read-back differs from original task ' + task.id + ' (' + task.state + ').');
    mapped.push({ source: task.id, upstream: root.id, sourceEpoch: task.epoch, upstreamEpoch: native.epoch });
  }
  const missing = new Set(mapped.map((row) => row.upstream));
  const principal = { actor: source.tasks.values().next().value!.owner };
  const query = new URLSearchParams({ channel: channelFor(source.forum), state: 'all', limit: '100' });
  for (;;) {
    const page = await api<{ tasks: { message: MessageView }[]; cursor: string }>(
      authority,
      principal,
      '/tasks?' + query
    );
    for (const { message } of page.tasks)
      if (!missing.delete(message.id)) throw new Error('Unexpected task in the staged board.');
    if (!page.tasks.length) break;
    if (!page.cursor || page.cursor === query.get('after')) throw new Error('The staged task listing did not advance.');
    query.set('after', page.cursor);
  }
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
export function nativeCheckpoint(dir: string, through = Number.MAX_SAFE_INTEGER, verifyClock?: (db:Database)=>void) {
  const db = new Database(join(dir, 'local.db'), { readonly: true, strict: true });
  try {
    if (verifyClock) verifyClock(db);
    else if (db.query('SELECT 1 FROM a2_events WHERE session_id<>? LIMIT 1').get(taskLog))
      throw Error('Unexpected native session in the task stage.');
    const sum = createHash('sha256');
    let cursor = 0;
    for (const row of db
      .query<
        NativeRow,
        [string, number]
      >('SELECT ' + logColumns + ' FROM a2_events WHERE session_id=? AND idx<=? ORDER BY idx')
      .iterate(taskLog, through)) {
      if (row.idx !== cursor + 1) throw Error('The parked task history has a gap.');
      cursor = row.idx;
      sum.update(JSON.stringify(row) + '\n');
    }
    return { cursor, sha256: sum.digest('hex') };
  } finally {
    db.close();
  }
}
export const stageReport = (
  source: Source,
  mappings: Mapping[],
  nativeHistory: ReturnType<typeof nativeCheckpoint>,
  discussion?: Discussion
) => ({
  format: discussion ? 3 : 2,
  ...(discussion ? { discussion } : {}),
  nativeHistory,
  authority: '@vercel/board@0.57.0',
  forum: source.forum,
  sourceDigest: source.sourceDigest,
  sourceCursor: source.cursor,
  events: source.events,
  requestReceipts: source.receipts,
  deliveries: source.deliveries,
  ingress: source.ingress,
  mappings
});

export type StageReport = ReturnType<typeof stageReport>;
export type PublicationBindings = ReturnType<typeof discussionPlan>['bindings'];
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
  const authority = await openBoardAuthority(check);
  try {
    const mappings = await verifyTasks(authority, source);
    const discussion = await stageDiscussion(db, plan, source, mappings, authority, check, false);
    const expected = stageReport(source, mappings, nativeCheckpoint(check), discussion);
    if (!isDeepStrictEqual(saved, expected)) throw new Error('Staged mapping or delivery checkpoint changed.');
    if (
      signingKey &&
      !isDeepStrictEqual(JSON.parse(await readFile(join(location, 'publication.json'), 'utf8')), {
        bindings: plan.bindings,
        signature: publicationSignature(signingKey, expected, plan.bindings)
      })
    )
      throw new Error('Staged publication audience differs from the source.');
    return expected;
  } finally {
    await authority.close();
  }
}

/** Create an isolated, immutable-by-convention candidate. Runtime cutover is a separate operation. */
export async function stageBoardTasks(backup: string, forum: string, output: string, mode: 'stopped' | 'live' = 'stopped') {
  if (!/^[0-9]{1,20}$/.test(forum)) throw new Error('Supply a Discord forum ID.');
  const sourceDir = await realpath(backup);
  // Resolve existing parents before making a scratch directory, including when the output path is an alias.
  let parent = resolve(output),
    ancestor = parent;
  while (!(await present(ancestor))) ancestor = dirname(ancestor);
  parent = resolve(await realpath(ancestor), relative(ancestor, parent));
  if (parent === sourceDir || parent.startsWith(sourceDir + sep))
    throw new Error('Put the staged authority outside the backup.');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(tmpdir(), 'discordex-stage-source-'));
  let build: string | undefined, db: Database | undefined;
  try {
    if (mode === 'live') snapshotLiveRegistry(sourceDir, scratch);
    else await copyBoardDatabase(sourceDir, scratch);
    db = new Database(registryPath(scratch), { readonly: true, strict: true });
    if (mode === 'live') {
      const handoff = writerHandoff(db, forum);
      if (handoff?.state === 'native' || handoff?.state === 'sealed')
        throw new Error('This forum has transferred its writer. Use the managed stage and seal-native for recovery.');
    }
    const source = sourceState(db, forum),
      plan = discussionPlan(db, source);
    const signingKey = db
      .query<{ value: string }, [string]>('SELECT value FROM meta WHERE key=?')
      .get('board-secret:' + forum)?.value;
    const audience = (report: StageReport) => ({
      bindings: plan.bindings,
      signature: publicationSignature(signingKey!, report, plan.bindings)
    });
    const directory = join(
      parent,
      'task-board-v3-' +
        forum +
        '-' +
        hash(JSON.stringify([source.sourceDigest, plan.fingerprint, signingKey ? 'publication-v1' : null]))
    );
    let reused = true;
    let checked: ReturnType<typeof stageReport> | undefined;
    if (!(await present(directory))) {
      build = await mkdtemp(join(parent, '.discordex-task-stage-'));
      const upstream = await openBoardAuthority(join(build, 'upstream'));
      try {
        await importTasks(upstream, source);
        const mappings = await verifyTasks(upstream, source);
        const discussion = await stageDiscussion(db, plan, source, mappings, upstream, join(build, 'upstream'), true);
        const report = stageReport(source, mappings, nativeCheckpoint(join(build, 'upstream')), discussion);
        await writeFile(join(build, 'manifest.json'), JSON.stringify(report, null, 2) + '\n', {
          mode: 0o600,
          flag: 'wx'
        });
        if (signingKey)
          await writeFile(join(build, 'publication.json'), JSON.stringify(audience(report)) + '\n', {
            mode: 0o600,
            flag: 'wx'
          });
      } finally {
        await upstream.close();
      }
      const candidate = await verifyTaskStage(build, scratch, db, source, plan, signingKey);
      try {
        await rename(build, directory);
        build = undefined;
        reused = false;
        checked = candidate;
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    }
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
    db?.close();
    if (build) await rm(build, { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
  }
}
