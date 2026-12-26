import type { ForumTask } from './forum-task.js';

const discordEpoch = 1420070400000;
export const postedAt = (id:string) => discordEpoch + Number(BigInt(id) >> 22n);

// Expiry has no Discord message. Its ordering boundary sits between the last possible on-time reply and the first late one.
export const deadlineCursor = (deadline:number) => String((BigInt(deadline - discordEpoch) << 22n) - 1n);

export function nextDeadline(task:ForumTask) {
  return task.state === 'done' || task.state === 'cancelled' ? Infinity : task.deadline ?? Infinity;
}

function duration(value?:string) {
  const minutes = Number(value);
  return Number.isInteger(minutes) && String(minutes)===value && minutes>=5 && minutes<=240 ? minutes : undefined;
}

export function planMinutes(value?:string) {
  if (value === undefined) return undefined;
  const minutes = duration(value);
  if (!minutes) throw new Error('Choose 5–240 whole minutes for this plan.');
  return minutes;
}

export type TaskLimits = { minutes?:string; usage?:boolean };

export function limitText({ minutes, usage }:TaskLimits) {
  if (minutes!==undefined && !duration(minutes)) throw new Error('Choose 5–240 whole minutes for this task.');
  return (minutes ? ' for '+minutes+'m' : '') + (usage ? ' with usage' : '');
}

export function taskLimits(args:string[], receipt?:string) {
  const initial = args.length;
  const limits:Pick<ForumTask,'deadline'|'usage'> = {};
  if (args[0]==='for') {
    const minutes = duration(args[1]?.match(/^([1-9]\d{0,2})m$/)?.[1]);
    if (!minutes) return undefined;
    if (receipt) limits.deadline = postedAt(receipt)+minutes*60000;
    args.splice(0,2);
  }
  if (args[0]==='with' && args[1]==='usage') {
    limits.usage = true;
    args.splice(0,2);
  }
  if (args.length!==initial && args[0]==='under') return undefined;
  return limits;
}

export function timeoutReason(task:ForumTask) {
  return (task.plan || task.operator ? 'Plan' : 'Task')+' time limit reached.';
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
export async function beforeDeadline<T>(task:ForumTask, now:()=>number, parent:AbortSignal, run:(signal:AbortSignal)=>Promise<T>) {
  if (task.deadline === undefined) return run(parent);
  const remaining = task.deadline - now();
  const reason = new Error(timeoutReason(task));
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
