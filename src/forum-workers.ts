import type { RecordView } from './forum-agent.js';
import type { ForumMessage } from './forum-api.js';
import { measurement } from './forum-meter.js';
import { compareIds } from './forum-task.js';

type Usage = { replies:number; missing:number; turns:number; measured:number; tokens?:number; lastSample?:string };
type Actor = Usage & {
  id:string; claims:number; work:number; reviews:number; held:number; awaiting:number; blocked:number;
  latest?:{ post:string; message:string }; codex?:number; claude?:number;
};

function counts():Usage {
  return { replies:0, missing:0, turns:0, measured:0 };
}

function participant(id:string):Actor {
  return { id, claims:0, work:0, reviews:0, held:0, awaiting:0, blocked:0, ...counts() };
}

type Sample = ReturnType<typeof measurement>;

function record(usage:Usage, message:string, sample:Sample) {
  usage.replies++;
  if (!sample) {
    usage.missing++;
    return;
  }
  usage.turns += sample.turns;
  usage.measured += sample.measured;
  usage.tokens = (usage.tokens ?? 0) + sample.tokens;
  if (!usage.lastSample || compareIds(message,usage.lastSample)>0) usage.lastSample = message;
}

function event(actor:Actor, task:RecordView['task'], {command,message}:{command:string; message:ForumMessage}, totals:Usage) {
  const { id } = message;
  if (!actor.latest || compareIds(id,actor.latest.message)>0) actor.latest = { post:message.channel_id, message:id };
  if (command === '!claim') { actor.claims++; return; }
  if (command === '!ask' || command === '!accept' || command === '!reject') actor.reviews++;
  else actor.work++;
  const sample = measurement(task,message);
  if (sample) actor[sample.harness] = (actor[sample.harness] ?? 0) + sample.tokens;
  record(actor,id,sample);
  record(totals,id,sample);
}

function current(task:RecordView['task'], get:(id:string)=>Actor) {
  if (task.state === 'claimed' && task.holder) get(task.holder).held++;
  if (task.state === 'review' && task.review) get(task.review.reviewer).awaiting++;
  if (task.state === 'blocked') {
    const id = task.review?.reviewer ?? task.holder;
    if (id) get(id).blocked++;
  }
}

export function workers(views:RecordView[]) {
  const actors = new Map<string,Actor>();
  const totals = counts();
  const get = (id:string) => {
    let actor = actors.get(id);
    if (!actor) { actor = participant(id); actors.set(id,actor); }
    return actor;
  };
  for (const view of views) {
    if (!view.thread.thread_metadata?.archived) current(view.task,get);
    for (const message of view.messages) {
      if (!view.accepted.has(message.id)) continue;
      const command = /^!(?:claim|done|submit|block|fail|accept|reject|ask)(?=\s|$)/.exec(message.content.trimStart())?.[0];
      if (command) event(get(message.author.id),view.task,{command,message},totals);
    }
  }
  const participants = [...actors.values()].toSorted((a,b)=>compareIds(a.id,b.id));
  return { reporting:!!views[0]?.task.usage, participants, totals };
}

export function taskUsage(view:RecordView) {
  const {usage,plan,operator} = view.task;
  return usage && !plan && !operator ? {usageTotals:workers([view]).totals} : {};
}
