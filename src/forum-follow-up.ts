import type { ForumAgent, RecordView } from './forum-agent.js';
import { additionReceipt, declineReceipt, type Pending } from './forum-additions.js';
import type { Transport } from './forum-api.js';
import { createTask } from './forum-create.js';
import { followUp } from './forum-plan.js';
import { planRequest, type Confirmed } from './forum-publish.js';
import { readPlan } from './forum-plan-scope.js';

const changed = 'Check the original plan and requested task before retrying.';
type Context = Confirmed & { result:NonNullable<Confirmed['result']> };

function cancelled(views:RecordView[], pending:Pending) {
  return views.some(v=>pending.needs.includes(v.thread.id) && v.task.state==='cancelled');
}

async function active(agent:ForumAgent, request:Context) {
  const { plan,release } = request.result;
  const current = await readPlan(agent,plan,new Set([agent.me]),{ release,expected:request.plan });
  const fresh = planRequest(await agent.discussion(request.source),request);
  const meta = current.gate.thread.thread_metadata;
  if (meta?.archived || meta?.locked) throw Error(changed);
  validate(request,fresh);
  return current;
}

function validate(request:Context, fresh:ReturnType<typeof planRequest>) {
  const { plan,release } = request.result;
  if (fresh.digest!==request.digest || fresh.confirmation!==request.confirmation || fresh.report() ||
      fresh.result?.receipt!==request.result.receipt || fresh.result.plan!==plan || fresh.result.release!==release) throw Error(changed);
}

export async function addRequested(agent:ForumAgent, rest:Transport, request:Context, signal?:AbortSignal) {
  const { plan,release } = request.result;
  const current = await active(agent,request);
  const pending = current.pending;
  if (!pending) return undefined;
  const decline = cancelled(current.views,pending);
  const check = async () => {
    const fresh = await active(agent,request);
    if (fresh.pending?.id!==pending.id || fresh.pending.digest!==pending.digest) throw Error(changed);
    if (cancelled(fresh.views,pending)!==decline) throw Error(changed);
    signal?.throwIfAborted();
  };
  if (decline) {
    const sent = await agent.answer(plan,pending.id,declineReceipt(pending),check);
    return { plan,release,declined:pending.id,message:sent.id };
  }
  const {writer,guarded} = await guardedWriter(agent,rest,check);
  const task = await createTask(writer,guarded,followUp(current,pending));
  if (!task.adoption || !untouched(task)) throw Error(changed);
  const body = additionReceipt(pending,task.id,task.adoption.message,task.adoption.version);
  const sent = await agent.answer(plan,pending.id,body,check);
  const saved = await active(agent,request);
  if (saved.extra?.members.get(task.id)?.receipt!==sent.id) throw Error(changed);
  return { plan,release,added:task.id,message:sent.id };
}

function untouched(task:Awaited<ReturnType<typeof createTask>>) {
  if (task.archived || task.revision!==task.adoption?.message) return false;
  return !task.messages.some(m=>/^!claim(?:\s|$)/.test(m.text.trimStart()));
}

async function guardedWriter(agent:ForumAgent, rest:Transport, check:()=>Promise<void>) {
  const guarded:Transport = {
    get:(path,options)=>rest.get(path,options),
    post:async (path,options)=>{ await check(); return rest.post(path,options); }
  };
  const { ForumAgent:Client } = await import('./forum-agent.js');
  const writer = await Client.connect(guarded,agent.forum,agent.now);
  if (writer.me!==agent.me || writer.guild!==agent.guild) throw Error(changed);
  return { writer,guarded };
}
