import { canAssign } from './forum-team.js';
import { sha256Json } from './digest.js';
import type { ForumThread } from './forum-api.js';
import type { ForumTask } from './forum-task.js';

export const labels = {
  hold:'Hold', resume:'Resume', release:'Release claim', assign:'Assign', pool:'Return to pool',
  needs:'Edit prerequisites', reopen:'Reopen', cancel:'Cancel task', reviewer:'Change reviewer'
};
export type Action = keyof typeof labels;

function canSwitch({review,team,reviewChanges}:ForumTask) {
  return reviewChanges && review && (!team || team.reviewers.length>1);
}

export function directReview(task:ForumTask) {
  return task.reviewChanges && !task.plan && !task.controlRelease && !task.operatorGrant ? task.review : undefined;
}

function taskReceipt(task:ForumTask, thread:ForumThread, command:string) {
  const review = directReview(task);
  if (!review || !task.inboxBot || assignment(task,thread,command)!=='reviewer') return undefined;
  const digest = sha256Json([thread.id,thread.owner_id,task.inboxBot,task.revision,task.state,
    task.holder,task.assignee,review,task.questionId,command]);
  return '!task-control <@'+thread.owner_id+'> · '+command+'\n-# Patch '+review.message+' · SHA-256 '+digest;
}

function manageable(task:ForumTask) {
  return (task.operatorGrant || (task.controlRelease && task.plan)) && !['discussion','cancelled','done'].includes(task.state);
}

export function actions(task:ForumTask):Action[] {
  if (!manageable(task)) return [];
  if (task.state==='failed') return ['reopen','cancel'];
  const list:Action[] = [];
  if (task.state==='ready') list.push('hold');
  if (task.hold) list.push('resume');
  if (task.state==='claimed') list.push('release');
  if (canSwitch(task)) list.push('reviewer');
  list.push('assign');
  if (task.assignee) list.push('pool');
  if (!task.holder) list.push('needs');
  list.push('cancel');
  return list;
}

function assignment(task:ForumTask, thread:ForumThread, command:string):Action | undefined {
  const match = /^!(assign|reviewer) <@([1-9]\d{16,19})>$/.exec(command);
  const id = match?.[2];
  if (!id || [task.inboxFor,task.inboxBot,thread.owner_id,task.assignee].includes(id)) return undefined;
  if (match[1]==='assign') return canAssign(task.team,id) ? 'assign' : undefined;
  if ([task.holder,task.review?.reviewer].includes(id)) return undefined;
  return task.team && !task.team.reviewers.includes(id) ? undefined : 'reviewer';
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
  if (!task.plan && !task.operatorGrant) return taskReceipt(task,thread,command);
  const action = parse(task,thread,command);
  if (!action || !actions(task).includes(action) || !task.inboxFor || !task.inboxBot) return undefined;
  return receipt(task,thread,command,action);
}

function receipt(task:ForumTask,thread:ForumThread,command:string,action:Action) {
  const release = task.operatorGrant?.message ?? task.controlRelease;
  const digest = sha256Json([thread.id,thread.owner_id,task.plan,release,task.inboxFor,task.inboxBot,
    task.revision,task.state,task.holder,task.assignee,task.lease?.id,task.review?.message,task.questionId,task.hold?.id,task.needs,command,
    ...action==='reviewer' ? [task.review] : []]);
  if (task.operatorGrant) return '!task-control <@'+task.inboxFor+'> · '+command+'\n-# Task '+release+' · SHA-256 '+digest;
  return '!plan-control <@'+task.inboxFor+'> · '+command+'\n-# Release '+task.controlRelease+' · SHA-256 '+digest;
}

type Sender = { actor:string; bot?:boolean; content:string };

function managedCommand(task:ForumTask, thread:ForumThread, input:Sender) {
  if (!input.bot || input.actor!==task.inboxBot) return undefined;
  const command = /^!(?:plan|task)-control <@\d+> · (.+)\n/.exec(input.content)?.[1];
  return command && managementReceipt(task,thread,command)===input.content ? command : undefined;
}

export function authorize(task:ForumTask, thread:ForumThread, input:Sender) {
  const delegated = managedCommand(task,thread,input);
  const reviewer = delegated?.match(/^!reviewer <@(\d+)>$/)?.[1];
  const { review } = task;
  if (reviewer && review) return { replacement:{ ...task, review:{ ...review, originalReviewer:review.originalReviewer ?? review.reviewer, reviewer } } };
  return { owner:!!delegated || input.actor===thread.owner_id, content:delegated ?? input.content.trimStart() };
}
