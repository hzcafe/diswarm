import { setTimeout as sleep } from 'node:timers/promises';

export async function pause(delay: number, signal: AbortSignal) {
  try { await sleep(delay, undefined, { signal }); }
  catch (error) { if (!signal.aborted) throw error; }
  return !signal.aborted;
}

async function watch(halt: AbortSignal, check: () => Promise<void>) {
  while (await pause(5000, halt)) await check();
}

// A Discord read already in flight can invalidate even a model response that finished first.
export async function whileCurrent(parent: AbortSignal | undefined, check: () => Promise<void>, run: (signal: AbortSignal) => Promise<string>) {
  parent?.throwIfAborted();
  const lost = new AbortController(), done = new AbortController();
  const signal = parent ? AbortSignal.any([parent, lost.signal]) : lost.signal;
  const halt = AbortSignal.any([signal, done.signal]);
  const monitor = watch(halt, check).catch(error => lost.abort(error));
  try {
    return await run(signal);
  } finally {
    done.abort();
    await monitor;
    signal.throwIfAborted();
  }
}
