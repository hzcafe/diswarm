import { pause } from './forum-inference.js';
import type { ForumAgent, RecordView } from './forum-agent.js';
import type { ForumTask } from './forum-task.js';

type Lease = NonNullable<ForumTask['lease']>;
type Guard = { claim: string; check: (view: RecordView) => void; signal?: AbortSignal };
type Active = Guard & { signal: AbortSignal; finish: () => Promise<void> };

const due = (lease: Lease) => lease.expiresAt - lease.seconds * 2000 / 3;

async function refresh(agent: ForumAgent, post: string, guard: Guard) {
  const view = await agent.snapshot()(post);
  guard.check(view);
  const lease = view.task.lease;
  if (!lease) throw new Error('Lost worker lease.');
  if (due(lease) > agent.now()) return lease;
  const result = await agent.change(post, '!renew', { claim: guard.claim, check: guard.check, expected: view.task.revision });
  if (result.lease?.id !== guard.claim) throw new Error('Lost worker lease during renewal.');
  if (due(result.lease) <= agent.now()) throw new Error('Renewal is already overdue. Check the worker clock and network.');
  return result.lease;
}

type Watch = { post: string; lease: Lease; guard: Guard; halt: AbortSignal; lost: AbortController };

// The local deadline can stop a model even if Discord is still processing a heartbeat.
async function watch(agent: ForumAgent, { post, lease, guard, halt, lost }: Watch) {
  while (!halt.aborted) {
    const timeout = setTimeout(() => lost.abort(new Error('Worker lease expired.')), lease.expiresAt - agent.now());
    try {
      const delay = Math.min(5000, due(lease) - agent.now());
      if (delay > 0 && !await pause(delay, halt)) return;
      lease = await refresh(agent, post, guard);
    } finally { clearTimeout(timeout); }
  }
}

export async function underLease<T>(agent: ForumAgent, view: RecordView, guard: Guard, run: (active: Active) => Promise<T>) {
  const { claim } = guard;
  const { id: post, owner_id: owner } = view.thread;
  const lease = view.task.lease;
  if (lease?.id !== claim) throw new Error('Work requires a timed claim.');
  const lost = new AbortController(); const done = new AbortController();
  const signal = guard.signal ? AbortSignal.any([guard.signal, lost.signal]) : lost.signal;
  const halt = AbortSignal.any([signal, done.signal]);
  const check = (fresh: RecordView) => {
    signal.throwIfAborted();
    guard.check(fresh);
  };
  const monitor = watch(agent, { post, lease, guard: { claim, check }, halt, lost }).catch(error => lost.abort(error));
  const finish = async () => {
    done.abort();
    await monitor;
    signal.throwIfAborted();
  };
  try {
    check(view);
    return await run({ claim, check, finish, signal });
  } catch (error) {
    if (guard.signal?.aborted) {
      await monitor;
      await agent.change(post, '!release', { claim, owner, check: guard.check });
      throw new Error('Released task ' + post + '. Use a fresh request key to reclaim it.', { cause: error });
    }
    signal.throwIfAborted();
    throw error;
  } finally {
    done.abort();
    await monitor;
  }
}
