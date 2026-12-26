import { sha256Json } from './digest.js';
import type { ForumAgent, RecordView, summary } from './forum-agent.js';
import { compareIds } from './forum-task.js';

type Receipt = { view: RecordView; claim: string };
export type Rounds = { limit: number; completed: number };

type Outcome = Pick<ReturnType<typeof summary>, 'revision' | 'state'>;

export function roundReceipt(result: Outcome & { receipt?: Outcome; formatRetried?: boolean }) {
  const { revision, state } = result.receipt ?? result;
  return { revision, state, ...result.formatRetried && { formatRetried: true } };
}

export function requestKeys(agent: ForumAgent, request: string, limit: number, plan?: string) {
  const first = sha256Json([agent.guild, agent.forum, agent.me, request, ...plan ? [plan] : []]);
  return Array.from({ length: limit }, (_, i) => i ? sha256Json([first, i]) : first);
}

function conflict(): never {
  throw new Error('The pickup request already ran. Inspect its task before starting new work.');
}

function receipts(views: RecordView[], actor: string, keys: string[], command: string) {
  const positions = new Map(keys.map((key, i) => [key, i]));
  const found = new Map<number, Receipt>();
  for (const view of views) {
    for (const message of view.messages) {
      const { id, content, author } = message;
      if (author.id !== actor || !content.startsWith('!claim ') || !view.accepted.has(id)) continue;
      const index = positions.get(content.slice(content.lastIndexOf(' ') + 1));
      if (index === undefined) continue;
      if (found.has(index) || content !== command + ' ' + keys[index]) conflict();
      found.set(index, { view, claim: id });
    }
  }
  return found;
}

function heldClaim(found: Map<number, Receipt>, multiple: boolean) {
  for (let i = 0; i < found.size; i++) {
    const receipt = found.get(i);
    if (!receipt) conflict();
    const { view, claim } = receipt;
    if (view.task.lease?.id !== claim) {
      if (!multiple) conflict();
      continue;
    }
    if (i !== found.size - 1 || view.waitingFor.length) conflict();
    return view;
  }
  return null;
}

function resumeClaim(held: RecordView, index: number, canWait: boolean) {
  if (!held.thread.thread_metadata?.archived) return { index, held };
  if (!canWait || !held.task.lease) conflict();
  return { index, waitUntil: held.task.lease.expiresAt };
}

// A crash can leave the last lease open. Earlier claims consumed a turn even if the outcome was a question.
export function nextClaim(views: RecordView[], actor: string, keys: string[], options: { command: string; rounds?: Rounds; plan?: string }) {
  const { command, rounds } = options;
  if (!keys.length) return { index: 0, content: command };
  const found = receipts(views, actor, keys, command);
  const held = heldClaim(found, !!rounds);
  const index = held ? found.size - 1 : found.size;
  if (rounds && index < rounds.completed) throw new Error('Previous pickup receipts changed. Inspect the tasks before continuing.');
  if (held) return resumeClaim(held, index, !!rounds && !!options.plan);
  const key = keys[index];
  return { index, content: key ? command + ' ' + key : undefined };
}

export function finishedPost(view: RecordView | null | undefined) {
  return !view || view.thread.thread_metadata?.archived || ['cancelled', 'done', 'failed'].includes(view.task.state);
}

// Only replayed transitions belong to the review. Discord also retains losing and stale replies.
export function reviewWindow(actor: string, after: string, direct = false) {
  let decisions: string[] | undefined;
  function applied(view: RecordView | undefined | null) {
    if (!view) throw new Error('The selected review history is unavailable.');
    return view.messages.filter(m => m.author.id === actor && compareIds(m.id, after) > 0 &&
      view.accepted.has(m.id) && /^!(ask|reject|accept)\s/.test(m.content.trimStart())).map(m => m.id);
  }
  function observe(ids: string[]) {
    decisions ??= ids;
    if (ids.length !== decisions.length || ids.some((id, i) => id !== decisions?.[i]))
      {throw new Error('Previous review decisions changed. Inspect the task before continuing.');}
    return ids.length;
  }
  return {
    check(view: RecordView) {
      const opening = direct ? view.task.adoption?.message ?? after : after;
      if (!view.accepted.has(opening)) throw new Error('Choose an applied task control in this post for --after.');
      return observe(applied(view));
    },
    plan(views: Array<RecordView | null | undefined>) {
      return observe(views.flatMap(applied).toSorted(compareIds));
    },
    add(id: string) {
      if (!decisions) throw new Error('Missing review history.');
      decisions = [...decisions,id].toSorted(compareIds);
      return decisions.length;
    },
    summary() {
      return { used: decisions?.length ?? 0, decisions: decisions ?? [] };
    }
  };
}
