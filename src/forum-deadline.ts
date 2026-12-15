import type { ForumTask } from './forum-task.js';

const discordEpoch = 1420070400000;
export const postedAt = (id:string) => discordEpoch + Number(BigInt(id) >> 22n);

// Expiry has no Discord message. Its ordering boundary sits between the last possible on-time reply and the first late one.
export const deadlineCursor = (deadline:number) => String((BigInt(deadline - discordEpoch) << 22n) - 1n);

export function nextDeadline(task:ForumTask) {
  return task.state === 'done' || task.state === 'cancelled' ? Infinity : task.deadline ?? Infinity;
}

export function planMinutes(value?:string) {
  if (value === undefined) return undefined;
  const minutes = Number(value);
  if (!Number.isInteger(minutes) || String(minutes) !== value || minutes < 5 || minutes > 240)
    throw Error('Choose 5–240 whole minutes for this plan.');
  return minutes;
}

export function deadlineLine(minutes?:number) {
  return minutes === undefined ? '' : '\n-# Time limit · ' + planMinutes(String(minutes)) + ' minutes from release';
}

export function elapsed(task:ForumTask, now:number) {
  return task.deadline !== undefined && now >= task.deadline;
}

export function actionable(task:ForumTask, {receipt,now}:{receipt?:string; now?:number}) {
  if (task.state === 'cancelled') return false;
  return !task.deadline || !elapsed(task,receipt ? postedAt(receipt) : now ?? Date.now());
}

// A host can lose its Discord connection in the middle of a turn.
export async function beforeDeadline(task:ForumTask, now:()=>number, parent:AbortSignal, run:(signal:AbortSignal)=>Promise<string>) {
  if (task.deadline === undefined) return run(parent);
  const remaining = task.deadline - now();
  const reason = Error('Plan time limit reached.');
  if (remaining <= 0) throw reason;
  const timer = new AbortController();
  const signal = AbortSignal.any([parent,timer.signal]);
  const alarm = setTimeout(() => timer.abort(reason),remaining);
  try {
    signal.throwIfAborted();
    const answer = await run(signal);
    signal.throwIfAborted();
    if (elapsed(task,now())) throw reason;
    return answer;
  } finally { clearTimeout(alarm); }
}
