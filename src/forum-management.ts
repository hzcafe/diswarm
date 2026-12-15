import { canAssign } from './forum-team.js';
import { sha256Json } from './digest.js';
import type { ForumThread } from './forum-api.js';
import type { ForumTask } from './forum-task.js';

export const labels = {
  hold:'Hold', resume:'Resume', release:'Release claim', assign:'Assign', pool:'Return to pool',
  needs:'Edit prerequisites', reopen:'Reopen', cancel:'Cancel task'
};
export type Action = keyof typeof labels;

export function actions(task:ForumTask):Action[] {
  if (!task.controlRelease || !task.plan || ['discussion','cancelled','done'].includes(task.state)) return [];
  if (task.state==='failed') return ['reopen','cancel'];
  const list:Action[] = [];
  if (task.state==='ready') list.push('hold');
  if (task.hold) list.push('resume');
  if (task.state==='claimed') list.push('release');
  list.push('assign');
  if (task.assignee) list.push('pool');
  if (!task.holder) list.push('needs');
  list.push('cancel');
  return list;
}

function assignment(task:ForumTask, thread:ForumThread, command:string):Action | undefined {
  const id = /^!assign <@([1-9]\d{16,19})>$/.exec(command)?.[1];
  if (!id || !canAssign(task.team,id) || [task.inboxFor,task.inboxBot,thread.owner_id,task.assignee].includes(id)) return undefined;
  return 'assign';
}

function parse(task:ForumTask, thread:ForumThread, command:string):Action | undefined {
  if (command==='!assign') return 'pool';
  if (command==='!resume') return 'resume';
  if (command==='!release') return 'release';
  if (command==='!reopen') return 'reopen';
  if (/^!hold \S.{0,399}$/u.test(command)) return 'hold';
  if (/^!cancel \S.{0,399}$/u.test(command)) return 'cancel';
  if (/^!needs (?:none|<#[1-9]\d{16,19}>(?: <#[1-9]\d{16,19}>){0,19})$/.test(command)) return 'needs';
  return assignment(task,thread,command);
}

export function managementReceipt(task:ForumTask, thread:ForumThread, command:string) {
  const action = parse(task,thread,command);
  if (!action || !actions(task).includes(action) || !task.inboxFor || !task.inboxBot) return undefined;
  const digest = sha256Json([thread.id,thread.owner_id,task.plan,task.controlRelease,task.inboxFor,task.inboxBot,
    task.revision,task.state,task.holder,task.assignee,task.lease?.id,task.review?.message,task.questionId,task.hold?.id,task.needs,command]);
  return '!plan-control <@'+task.inboxFor+'> · '+command+'\n-# Release '+task.controlRelease+' · SHA-256 '+digest;
}

export function managedCommand(task:ForumTask, thread:ForumThread, input:{actor:string; bot?:boolean; content:string}) {
  if (!input.bot || input.actor!==task.inboxBot || !input.content.startsWith('!plan-control ')) return undefined;
  const command = /^!plan-control <@\d+> · (.+)\n/.exec(input.content)?.[1];
  return command && managementReceipt(task,thread,command)===input.content ? command : undefined;
}
