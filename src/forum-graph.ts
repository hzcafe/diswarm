import type { Discussion, RecordView } from './forum-agent.js';
import type { ForumMessage, ForumThread } from './forum-api.js';
import { missing } from './forum-discussion.js';
import { prerequisiteEvidence } from './forum-evidence.js';
import { compareIds, controlText, initialTask, taskAt, transition, type ForumTask } from './forum-task.js';

type Frame = { task: ForumTask; prerequisiteBase?: string | null };
type Read = (id: string) => Promise<Frame | undefined>;

function prerequisiteBase(parents: (Frame | undefined)[]) {
  const bases = new Set(parents.flatMap(p => [p?.prerequisiteBase, p?.task.commit]));
  bases.delete(undefined);
  return bases.size > 1 ? null : bases.values().next().value;
}

// A hidden edge still gates pickup. Dropping it would make the previous plan runnable.
export async function validNeeds(id: string, needs: string[], read: Read, adopting = false) {
  const seen = new Set<string>();
  const direct = new Set(adopting ? [] : needs);
  async function reachable(parent: string): Promise<boolean> {
    if (id === parent) return false;
    if (seen.has(parent)) return true;
    seen.add(parent);
    const prior = await read(parent);
    if (!prior) return true;
    if (direct.has(parent) && ['discussion', 'cancelled'].includes(prior.task.state)) return false;
    return (await Promise.all(prior.task.needs.map(reachable))).every(Boolean);
  }
  return (await Promise.all(needs.map(reachable))).every(Boolean);
}

async function advance(prior: Frame, thread: ForumThread, message: ForumMessage, read: Read): Promise<Frame | undefined> {
  const task = transition(prior.task, thread, message, thread.id);
  if (!task) return undefined;
  const command = message.content.trimStart().split(/\s+/, 1)[0];
  if (message.id !== thread.id && (command === '!needs' || command === '!task')) {
    if (!await validNeeds(thread.id, task.needs, read, command === '!task')) return undefined;
    return { task };
  }
  return command === '!claim' ? claimFrame(task, read) : { ...prior, task };
}

async function claimFrame(task: ForumTask, read: Read): Promise<Frame | undefined> {
  const parents = await Promise.all(task.needs.map(read));
  if (parents.some(parent => parent?.task.state !== 'done')) return undefined;
  const base = prerequisiteBase(parents);
  if (task.project && base !== undefined && base !== task.commit) return undefined;
  return { task, prerequisiteBase: base };
}

type History = Discussion & { accepted: Set<string>; steps: Map<string, Promise<Frame>> };
type Load = (id: string, known?: ForumThread) => Promise<Discussion>;

function journals(load: Load) {
  const cache = new Map<string, Promise<History>>();
  return (id: string, known?: ForumThread) => {
    const current = cache.get(id);
    if (current) return current;
    const pending = load(id, known).then(view => ({ ...view, accepted: new Set<string>(), steps: new Map<string, Promise<Frame>>() }));
    cache.set(id, pending);
    return pending;
  };
}

function absent(error: unknown) {
  if (!missing(error)) throw error;
  return undefined;
}

// A claim or a change of plan depends only on earlier controls. Even opposing edits in two
// posts can therefore be replayed concurrently without waiting on each other's final state.
function timeline(history: ReturnType<typeof journals>) {
  async function at(log: History, before?: string) {
    let state = Promise.resolve<Frame>({ task: initialTask(log.thread) });
    for (const m of log.messages) {
      if (before && compareIds(m.id, before) >= 0) break;
      if (!controlText(m.content)) continue;
      const cached = log.steps.get(m.id);
      if (cached) { state = cached; continue; }
      state = state.then(async prior => {
        const read = (id: string) => history(id).then(parent => at(parent, m.id)).catch(absent);
        const next = await advance(prior, log.thread, m, read);
        if (next) log.accepted.add(m.id);
        return next ?? prior;
      });
      log.steps.set(m.id, state);
    }
    return state;
  }
  return at;
}

function dependencies(id: string, needs: string[], parents: (RecordView | undefined)[]) {
  const waitingFor: string[] = [];
  let readyAfter = id;
  for (const [i, need] of needs.entries()) {
    const prior = parents[i];
    if (prior?.task.state !== 'done') waitingFor.push(need);
    else if (compareIds(prior.task.revision, readyAfter) > 0) readyAfter = prior.task.revision;
  }
  return { waitingFor, readyAfter: waitingFor.length ? null : readyAfter, ...prerequisiteEvidence(parents),
    prerequisiteBase: prerequisiteBase(parents) };
}

export function graph(load: Load, now: () => number) {
  const history = journals(load);
  const at = timeline(history);
  const cache = new Map<string, Promise<RecordView>>();
  const read = (id: string, known?: ForumThread): Promise<RecordView> => {
    const saved = cache.get(id);
    if (saved) return saved;
    const pending = resolve(id, known);
    cache.set(id, pending);
    return pending;
  };
  async function resolve(id: string, known?: ForumThread): Promise<RecordView> {
    const log = await history(id, known);
    const { task } = await at(log);
    const parents = await Promise.all(task.needs.map(need => read(need).catch(absent)));
    return { thread: log.thread, messages: log.messages, task: taskAt(task, now()), accepted: log.accepted,
      ...dependencies(id, task.needs, parents) };
  }
  return read;
}
