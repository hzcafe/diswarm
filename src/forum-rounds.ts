import { sha256Json } from './digest.js';
import type { ForumAgent, RecordView } from './forum-agent.js';

type Receipt = { view: RecordView; claim: string };
export type Rounds = { limit: number; completed: number };

export function requestKeys(agent: ForumAgent, request: string, limit: number) {
  const first = sha256Json([agent.guild, agent.forum, agent.me, request]);
  return Array.from({ length: limit }, (_, i) => i ? sha256Json([first, i]) : first);
}

function conflict(): never {
  throw Error('The pickup request already ran. Inspect its task before starting new work.');
}

function receipts(views: RecordView[], actor: string, keys: string[], lease: number) {
  const positions = new Map(keys.map((key, i) => [key, i]));
  const found = new Map<number, Receipt>();
  for (const view of views) {
    for (const message of view.messages) {
      const { id, content, author } = message;
      if (author.id !== actor || !content.startsWith('!claim ') || !view.accepted.has(id)) continue;
      const index = positions.get(content.slice(content.lastIndexOf(' ') + 1));
      if (index === undefined) continue;
      if (found.has(index) || content !== '!claim ' + lease + ' ' + keys[index]) conflict();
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
    if (i !== found.size - 1 || view.thread.thread_metadata?.archived || view.waitingFor.length) conflict();
    return view;
  }
  return null;
}

// A crash can leave the last lease open. Earlier claims consumed a turn even if the outcome was a question.
export function nextClaim(views: RecordView[], actor: string, keys: string[], options: { lease: number; rounds?: Rounds }) {
  const { lease, rounds } = options;
  const command = '!claim ' + lease;
  if (!keys.length) return { index: 0, content: command };
  const found = receipts(views, actor, keys, lease);
  const held = heldClaim(found, !!rounds);
  const index = held ? found.size - 1 : found.size;
  if (rounds && index < rounds.completed) throw Error('Previous pickup receipts changed. Inspect the tasks before continuing.');
  if (held) return { index, held };
  const key = keys[index];
  return { index, content: key ? command + ' ' + key : undefined };
}

export function finished(view: RecordView | undefined) {
  return !view || view.thread.thread_metadata?.archived || ['cancelled', 'done', 'failed'].includes(view.task.state);
}

// Only replayed transitions belong to the review. Discord also retains losing and stale replies.
export function reviewWindow(actor: string, after: string) {
  let decisions: string[] | undefined;
  return {
    check({ messages, accepted }: RecordView) {
      const start = messages.findIndex(m => m.id === after);
      if (start < 0 || !accepted.has(after)) throw Error('Choose an applied task control in this post for --after.');
      const ids = messages.slice(start + 1).filter(m => m.author.id === actor && accepted.has(m.id) &&
        /^!(ask|reject|accept)\s/.test(m.content.trimStart())).map(m => m.id);
      decisions ??= ids;
      if (ids.length !== decisions.length || ids.some((id, i) => id !== decisions?.[i]))
        throw Error('Previous review decisions changed. Inspect the task before continuing.');
      return ids.length;
    },
    add(id: string) {
      if (!decisions) throw Error('Missing review history.');
      decisions.push(id);
      return decisions.length;
    },
    summary() {
      return { used: decisions?.length ?? 0, decisions: decisions ?? [] };
    }
  };
}
