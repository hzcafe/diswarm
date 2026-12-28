import { matchesFields } from './validation.js';
import { dependencyOrder } from './task-dependencies.js';
import { sha256Hex, sha256Json } from './digest.js';
import { isDeepStrictEqual } from 'node:util';
import type { MessageView } from '@vercel/board';
import { boardAuthor, boardPrincipal, nativeRequest, type BoardAuthority } from './board-authority.js';
import type { Task } from './board.js';
import type { Source } from './board-task-stage-source.js';

type Identity = { actor: string; profile?: string };
export type Mapping = { source: string; upstream: string; sourceEpoch: number; upstreamEpoch: number };
export const sourceLeaseEpoch = (mapping: Mapping, native: number) => mapping.sourceEpoch + native - mapping.upstreamEpoch;
export const nativeLeaseEpoch = (mapping: Mapping, source: number) => source - mapping.sourceEpoch + mapping.upstreamEpoch;
type Target = { task: MessageView; claim?: { epoch: number; token: string } };
type NativeTask = MessageView & { task: NonNullable<MessageView['task']> };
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
export const channelFor = (forum: string) => 'tasks/' + forum;

function sourceTask(source: Source, id: string) {
  const task = source.tasks.get(id);
  if (!task) throw new Error('The source prerequisite graph names a missing task.');
  return task;
}

async function createRoots(authority: BoardAuthority, source: Source, order: Task[]) {
  const refs = new Map<string, string>();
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
  return refs;
}

function importWorker(source: Source, task: Task): Identity {
  const actor = source.lastActor.get(task.id) ?? task.owner;
  return actor === task.owner && actor !== task.assignee
    ? { actor: task.owner }
    : assignmentIdentity(actor, task.owner, source.agents.get(actor));
}

async function importClaim(authority: BoardAuthority, task: Task, worker: Identity, path: string) {
  const needsClaim =
    task.state === 'completed' || task.state === 'failed' || (task.state === 'blocked' && !task.ownerHold);
  if (!needsClaim) return {};
  const { claim } = await api<Target>(authority, worker, path + '/claim', {});
  if (!claim) throw new Error('Target did not grant the import claim.');
  return { epoch: claim.epoch, token: claim.token };
}

async function assignImported(authority: BoardAuthority, source: Source, task: Task, path: string) {
  if (!task.assignee) return;
  const assignee = assignmentIdentity(task.assignee, task.owner, source.agents.get(task.assignee));
  if (assignee.actor !== task.owner) throw new Error('The backup cannot establish the assignee’s owner.');
  await api(authority, { actor: task.owner }, path + '/assign', { for: nativeActor(assignee) });
}

type Finish = { authority: BoardAuthority; task: Task; worker: Identity; path: string; proof: object };

async function finishImported({ authority, task, worker, path, proof }: Finish) {
  const owner = { actor: task.owner };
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

export async function importTasks(authority: BoardAuthority, source: Source) {
  const order = dependencyOrder(source.tasks, task => task.needs, 'The source prerequisite graph has a cycle.')
    .map(id => sourceTask(source, id));
  const refs = await createRoots(authority, source, order);
  // Install all edges while the roots are open, including edges whose prerequisite was later canceled.
  for (const task of order.filter(t => t.needs.length)) {
    await api(authority, { actor: task.owner }, '/tasks/' + refs.get(task.id) + '/needs', {
      needs: task.needs.map((id) => refs.get(id))
    });
  }
  for (const task of order) {
    const path = '/tasks/' + refs.get(task.id);
    const worker = importWorker(source, task);
    const proof = await importClaim(authority, task, worker, path);
    await assignImported(authority, source, task, path);
    await finishImported({ authority, task, worker, path, proof });
  }
}

const sameLabels = (root: MessageView, task: Task) => {
  const labels = { ...root.labels };
  delete labels['board.task'];
  return isDeepStrictEqual(labels, task.labels ?? {});
};

const sameHold = (native: NativeTask['task'], task: Task) =>
  (native.blocked?.reason ?? null) === (task.question ?? null) &&
  (native.blocked?.kind ?? null) === (task.state === 'blocked' ? (task.holdKind ?? null) : null);

export function matchesTaskContent(root: MessageView, task: Task): root is NativeTask {
  const native = root.task;
  return !!native &&
    root.text === task.text &&
    native.state === task.state &&
    sameLabels(root, task) &&
    native.reason === (task.reason ?? null) &&
    sameHold(native, task);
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

function stagedRoot(refs: Map<string, MessageView>, id: string) {
  const root = refs.get(id);
  if (!root) throw new Error('The staged task listing is incomplete.');
  return root;
}

function sameRoot(root: MessageView, task: Task, source: Source): root is NativeTask {
  return matchesTaskContent(root, task) &&
    root.noSync && !root.deleted && root.by.actor === boardPrincipal(task.owner) &&
    matchesFields(root, { channel: channelFor(source.forum), re: null });
}

function readBack(source: Source, refs: Map<string, MessageView>, task: Task): Mapping {
  const root = stagedRoot(refs, task.id);
  const owner = boardPrincipal(task.owner);
  const expectedAssignee = task.assignee ? nativeActor(assignmentIdentity(task.assignee, task.owner, source.agents.get(task.assignee))) : null;
  const needs = task.needs.map((id) => stagedRoot(refs, id).id).toSorted();
  if (
    !sameRoot(root, task, source) ||
    !matchesFields(root.task, { owner, for: expectedAssignee, claim: null, result: task.result ?? null }) ||
    root.task.epoch > task.epoch ||
    !isDeepStrictEqual(root.task.needs.toSorted(), needs)
  )
    {throw new Error('Native read-back differs from original task ' + task.id + ' (' + task.state + ').');}
  return { source: task.id, upstream: root.id, sourceEpoch: task.epoch, upstreamEpoch: root.task.epoch };
}

function firstOwner(source: Source) {
  for (const task of source.tasks.values()) return task.owner;
  throw new Error('This forum has no tasks in the backup.');
}

export async function verifyTasks(authority: BoardAuthority, source: Source) {
  const listed = new Map<string, MessageView>();
  const reader = { actor: firstOwner(source) };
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
  return Array.from(source.tasks.values(), task => readBack(source, refs, task));
}
