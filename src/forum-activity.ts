import { setTimeout as sleep } from 'node:timers/promises';
import { deadlineCursor, nextDeadline } from './forum-deadline.js';
import { sha256Json } from './digest.js';
import { entry, summary, type ForumAgent, type RecordView } from './forum-agent.js';
import { messageVersion, type ForumMessage, type ForumThread } from './forum-api.js';
import { ForumCheckpoint, type Watch } from './forum-checkpoint.js';
import { addressed, compareIds, directReason } from './forum-task.js';

type Options = { archived?: boolean; all?: boolean; limit: number; seconds: number };
type Reason = 'mention' | 'reply' | 'following' | 'discussion' | 'edited' | 'deleted' | 'task';
type Event = {
  reason: Reason; post: string; id: string; version: string | null;
  message?: ReturnType<typeof entry>; task?: ReturnType<typeof summary>;
};
type Audience = { me: string; all: boolean; watch: Watch | null; since?: string; own: Set<string> };
type Seen = ReturnType<ForumCheckpoint['seen']>;

function audience(view: RecordView, me: string, all: boolean, preference: Watch | null): Audience {
  const own = new Set<string>();
  let since: string | undefined;
  for (const message of view.messages) {
    if (message.webhook_id) continue;
    if (message.author.id === me) own.add(message.id);
    if (!since && (own.size || (view.accepted.has(message.id) && addressed(message, me)))) since = message.id;
  }
  return { me, all, watch: preference, since, own };
}

function following(id: string, { watch: preference, since }: Audience) {
  if (preference?.mode === 'mute') return false;
  if (preference && compareIds(id, preference.after) <= 0) return false;
  return preference?.mode === 'follow' || (!!since && compareIds(id, since) > 0);
}

function deliveryReason(m: ForumMessage, reader: Audience, thread: ForumThread): Reason | undefined {
  const direct = directReason(m, thread, reader.me, reader.own);
  if (direct) return direct;
  if (reader.all) return 'discussion';
  return following(m.id, reader) ? 'following' : undefined;
}

function taskPosition(view: RecordView) {
  const { task, readyAfter } = view;
  if (task.stopped) return task.stopped.id;
  if (task.timedOut && task.deadline) return deadlineCursor(task.deadline);
  const last = readyAfter && compareIds(readyAfter, task.revision) > 0 ? readyAfter : task.revision;
  return task.pickup && compareIds(task.pickup.id,last)>0 ? task.pickup.id : last;
}

function relevantTask(view: RecordView, reader: Audience) {
  const { task, thread } = view;
  if (task.state === 'discussion') return false;
  if ([thread.owner_id, task.holder, task.assignee, task.review?.reviewer, task.expired?.holder].includes(reader.me)) return true;
  return reader.all || following(taskPosition(view), reader);
}

function taskVersion(view: RecordView, reader: Audience, previous: ReturnType<Seen['get']>) {
  const relevant = relevantTask(view, reader);
  if (!relevant && (!previous || reader.watch?.mode === 'mute')) return undefined;
  const version = relevant ? sha256Json([view.task, view.waitingFor, view.readyAfter]) : null;
  if (version === previous?.version) return undefined;
  return version;
}

function localSource({ task }: RecordView) {
  return task.plan ? task.revision : task.stopped?.id ?? task.pickup?.id ?? task.revision;
}

function taskUpdate(view: RecordView, reader: Audience, previous: ReturnType<Seen['get']>): Event | undefined {
  const { thread, task, messages } = view;
  const version = taskVersion(view, reader, previous);
  if (version === undefined) return undefined;
  const id = localSource(view);
  const source = messages.find(m => m.id === id);
  const ownAction = !task.timedOut && !task.expired && source?.author.id === reader.me && taskPosition(view) === id;
  if (ownAction && previous?.id !== id) return undefined;
  return { reason: 'task', post: thread.id, id, version, task: summary(view),
    message: source && entry(source, view.thread, view.accepted) };
}

function incoming(view: RecordView, reader: Audience, m: ForumMessage) {
  return !m.webhook_id && !reader.own.has(m.id) && !view.accepted.has(m.id);
}

function changes(view: RecordView, reader: Audience, seen: Seen) {
  const post = view.thread.id;
  const events: Event[] = [];
  const task = taskUpdate(view, reader, seen.get('task'));
  if (task) events.push(task);
  seen.delete('task');
  for (const m of view.messages) {
    const previous = seen.get(m.id);
    seen.delete(m.id);
    if (!incoming(view, reader, m)) continue;
    const cause = previous ? 'edited' : deliveryReason(m, reader, view.thread);
    if (!cause) continue;
    const version = messageVersion(m);
    if (version !== previous?.version) events.push({ reason: cause, post, id: m.id, version, message: entry(m, view.thread, view.accepted) });
  }
  for (const id of seen.keys()) events.push({ reason: 'deleted', post, id, version: null });
  return events;
}

function mark({ post, reason, id, version }: Event) {
  return { post, slot: reason === 'task' ? 'task' : id, id, version };
}

function nextPage(state: ForumCheckpoint, events: Event[], limit: number) {
  const pending = state.pending();
  if (pending.length && pending.length <= limit) {
    const available = new Map(events.map(event => [JSON.stringify(mark(event)), event]));
    const retry = pending.map(key => available.get(JSON.stringify(key)));
    if (retry.every((event): event is Event => !!event)) return retry;
  }
  return events.toSorted((a, b) => compareIds(a.id, b.id)).slice(0, limit);
}

async function readEvents(agent: ForumAgent, state: ForumCheckpoint, threads: ForumThread[], all: boolean) {
  const { changed, views } = await agent.collect(threads);
  const events: Event[] = [], unavailable: string[] = [];
  let deadline = Infinity;
  for (const [i, thread] of changed.entries()) {
    const view = views[i];
    if (view === null) continue;
    if (!view) { unavailable.push(thread.id); continue; }
    deadline = Math.min(deadline, nextDeadline(view.task), view.task.lease?.expiresAt ?? Infinity);
    const reader = audience(view, agent.me, all, state.watch(thread.id));
    for (const event of changes(view, reader, state.seen(thread.id))) events.push(event);
  }
  return { events, unavailable, deadline };
}

async function poll(agent: ForumAgent, state: ForumCheckpoint, options: Options, scan: { threads: ForumThread[]; generation: number }) {
  const { events, unavailable, deadline } = await readEvents(agent, state, scan.threads, !!options.all);
  const items = nextPage(state, events, options.limit);
  const receipt = state.stage(scan.generation, items.map(mark));
  return { deadline, page: { me: agent.me, receipt, items, more: events.length > items.length, unavailable } };
}

export async function activity(agent: ForumAgent, path: string, options: Options) {
  using state = ForumCheckpoint.open(path, agent);
  state.bindFilter(JSON.stringify([!!options.archived, !!options.all]));
  const end = Date.now() + options.seconds * 1000;
  const delay = Math.min(5000, options.seconds * 500);
  let previous = '', recheck = 0;
  for (;;) {
    const generation = state.position();
    const threads = await agent.threads(!!options.archived);
    const revision = sha256Json([generation, threads.map(t => [t.id, t.last_message_id, t.thread_metadata?.archived])]);
    // An edit or deletion may leave the latest message ID unchanged.
    if (previous !== revision || Date.now() >= recheck) {
      const { deadline, page } = await poll(agent, state, options, { threads, generation });
      if (page.items.length || page.unavailable.length || Date.now() >= end) return page;
      previous = revision;
      recheck = Math.min(end, Date.now() + Math.min(30000, deadline - agent.now()));
    }
    await sleep(Math.min(recheck - Date.now(), delay));
  }
}

export async function watch(agent: ForumAgent, path: string, post: string, mode: Watch['mode']) {
  using state = ForumCheckpoint.open(path, agent);
  const generation = state.position();
  const view = await agent.snapshot()(post);
  const last = view.messages.at(-1)?.id ?? post;
  const ready = taskPosition(view);
  return state.subscribe(post, mode, compareIds(last, ready) > 0 ? last : ready, generation);
}

export function acknowledge(agent: ForumAgent, path: string, receipt: string) {
  using state = ForumCheckpoint.open(path, agent, false);
  return state.ack(receipt);
}
