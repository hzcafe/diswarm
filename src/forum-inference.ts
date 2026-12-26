import { setTimeout as sleep } from 'node:timers/promises';

// Some native replies put a sentence before the requested output.
export function afterPreface(text: string) {
  const match = /^([^\r\n!{}]{1,400})\r?\n\r?\n([\s\S]+)$/.exec(text);
  if (!match?.[1] || /\b(?:approv|reject|change|question|deny|denied)/i.test(match[1])) return undefined;
  return match[2];
}

export async function pause(delay: number, signal: AbortSignal) {
  try { await sleep(delay, undefined, { signal }); }
  catch (error) { if (!signal.aborted) throw error; }
  return !signal.aborted;
}

async function watch(halt: AbortSignal, check: () => Promise<void>) {
  while (await pause(5000, halt)) await check();
}

// A Discord read already in flight can invalidate even a model response that finished first.
export async function whileCurrent<T>(parent: AbortSignal | undefined, check: () => Promise<void>, run: (signal: AbortSignal) => Promise<T>) {
  parent?.throwIfAborted();
  const lost = new AbortController(); const done = new AbortController();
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
