import { sha256Json } from './digest.js';
import type { RecordView } from './forum-agent.js';
import type { ForumMessage } from './forum-api.js';
import { compareIds } from './forum-task.js';

type Binding = { combined:string; message:string };
type Result = { reviewer:string; exit:number; sha256:string };
type Invalid = { reviewer:string; status:'unverified' };
export type PlanCheck = Invalid | (Result & { message:string; status:'passed'|'failed' });

export function reviewers(views:RecordView[]) {
  const ids = new Set(views.flatMap(v=>v.task.approved ? [v.task.approved.reviewer] : []));
  for (const {task} of views) if (task.holder) ids.delete(task.holder);
  return ids;
}

export function checkBody({combined,message}:Binding, {reviewer,exit,sha256}:Result) {
  const proof = sha256Json(['plan-check',message,combined,reviewer,sha256,exit]);
  return '**Plan check '+(exit===0?'passed':'failed')+'** · `'+combined+'`\n'+
    'Check SHA-256 `'+sha256+'` · exit '+exit+'\n-# Receipt SHA-256 '+proof;
}

function parse(report:Binding, reply:ForumMessage):PlanCheck {
  const reviewer = reply.author.id;
  const invalid:Invalid = {reviewer,status:'unverified'};
  if (reply.edited_timestamp || reply.components.length || reply.attachments.length ||
      compareIds(reply.id,report.message)<=0) return invalid;
  const match = /Check SHA-256 `([a-f0-9]{64})` · exit (\d{1,3})/.exec(reply.content);
  if (!match?.[1]) return invalid;
  const exit = Number(match[2]);
  const result = {reviewer,exit,sha256:match[1]};
  if (exit>255 || reply.content!==checkBody(report,result)) return invalid;
  return {...result,message:reply.id,status:exit===0?'passed':'failed'};
}

export function planChecks(views:RecordView[], report:Binding, replies:ForumMessage[]) {
  const allowed = reviewers(views);
  const records = new Map<string,PlanCheck>();
  for (const reply of replies) {
    const reviewer = reply.author.id;
    if (!allowed.has(reviewer) || !reply.author.bot || reply.webhook_id || !reply.content.startsWith('**Plan check ')) continue;
    records.set(reviewer,records.has(reviewer) ? {reviewer,status:'unverified'} : parse(report,reply));
  }
  return [...records.values()];
}

export function checkLabel(checks?:PlanCheck[]) {
  if (!checks?.length) return undefined;
  if (checks.some(c=>c.status==='failed')) return 'Checks failed';
  if (checks.some(c=>c.status==='unverified')) return 'Check receipt unavailable';
  return 'Checks passed';
}
