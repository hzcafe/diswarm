import { canAssign } from './forum-team.js';
import { sha256Json } from './digest.js';
import type { Discussion } from './forum-agent.js';
import type { ForumMessage } from './forum-api.js';
import { elapsed, postedAt } from './forum-deadline.js';
import { compareIds, discordId, references, type ForumTask } from './forum-task.js';

type Gate = Discussion & { task:ForumTask };
export type FollowUp = { text:string; kind:'code'|'text'; needs:string[]; assignee?:string };
export type Pending = FollowUp & { id:string; after:string; digest:string };
export type Added = { request:Pending; receipt:string; opening:string; version:string };
const declined = '**Task declined** · Cancelled prerequisite.';
const heading = '**Task added** · ';
const invalid = 'Check the added task, its request and the publisher receipt in the release.';
export const briefLimit = 1050;
export const taskLimit = 500;

function checkText(text:string) {
  if (!text || text.trim()!==text || text.length>briefLimit || text.includes('\u0000')) throw new Error(invalid);
}

export function declineReceipt(pending:Pending) {
  return declined+'\n-# Request '+pending.digest;
}

export function additionBody({ thread,task }:Gate, ids:string[], after:string, draft:FollowUp) {
  const { text,kind,needs,assignee } = draft;
  checkText(text);
  if (!canAssign(task.team,assignee)) throw new Error(invalid);
  if (ids.length>=taskLimit ||
      needs.length>20 || new Set(needs).size!==needs.length || needs.some(id=>!ids.includes(id))) throw new Error(invalid);
  const forBot = assignee ? ' for <@'+discordId(assignee)+'>' : '';
  const dependencies = needs.length ? ' after '+needs.map(id=>'<#'+id+'>').join(' ') : '';
  const header = '!plan-add <@'+discordId(task.operator)+'> · '+kind+forBot+dependencies;
  const digest = sha256Json([thread.id,task.revision,after,ids,header,text]);
  return { content:header+'\n'+text+'\n-# Request SHA-256 '+digest, digest };
}

function parse(gate:Gate, message:ForumMessage, ids:string[], after:string) {
  const [header,...lines] = message.content.split('\n');
  const parts = /^!plan-add <@\d+> · (code|text)(?: for <@(\d+)>)?(?: after (.+))?$/.exec(header ?? '');
  if (!parts || parts[1]!=='code' && parts[1]!=='text') throw new Error(invalid);
  const needs = parts[3]?.split(' ').map(part=>discordId(part.slice(2,-1))) ?? [];
  const draft:FollowUp = { text:lines.slice(0,-1).join('\n'), kind:parts[1], needs, assignee:parts[2] };
  const { content,digest } = additionBody(gate,ids,after,draft);
  if (message.content!==content) throw new Error(invalid);
  return { ...draft,id:message.id,after,digest };
}

export function additionReceipt(pending:Pending, post:string, opening:string, version:string) {
  return heading+'<#'+post+'>\n-# Request '+pending.digest+' · opening '+opening+' · '+version;
}

function acknowledged(message:ForumMessage, request:Pending, ids:string[]) {
  const parts = /^\*\*Task added\*\* · <#(\d+)>\n-# Request [a-f0-9]{64} · opening (\d+) · ([a-f0-9]{64})$/.exec(message.content);
  const post = discordId(parts?.[1]); const opening = discordId(parts?.[2]);
  const version = parts?.[3];
  if (!version || ids.includes(post) || compareIds(post,request.id)<=0 || compareIds(opening,post)<=0 ||
      compareIds(message.id,opening)<=0 || message.content!==additionReceipt(request,post,opening,version)) throw new Error(invalid);
  return { post,opening,version };
}

function clean(message:ForumMessage) {
  return message.author.bot && !message.webhook_id && !message.edited_timestamp && !message.attachments.length && !message.components.length;
}

function offered(message:ForumMessage,gate:Gate,after:string) {
  if (message.content.startsWith('!plan-add ') && references(message,gate.thread,after) && clean(message)) return 'ask';
  return undefined;
}

function action(message:ForumMessage, gate:Gate, after:string) {
  if (message.webhook_id || message.channel_id!==gate.thread.id || compareIds(message.id,after)<=0) return undefined;
  if (message.author.id===gate.task.stopVia) return offered(message,gate,after);
  if (message.author.id!==gate.thread.owner_id) return undefined;
  if (message.content.startsWith(heading)) return 'add';
  return message.content.startsWith(declined) ? 'decline' : undefined;
}

function accept(message:ForumMessage, gate:Gate, pending?:Pending) {
  if (!pending || !clean(message) || !references(message,gate.thread,pending.id)) throw new Error(invalid);
  return pending;
}

export function additions(gate:Gate, initial:string[]) {
  const ids = [...initial];
  const members = new Map<string,Added>(); const requests = new Map<string,Pending>();
  let pending:Pending|undefined;
  let after = gate.task.revision;
  let rejection:string|undefined;
  for (const message of gate.messages) {
    if (elapsed(gate.task,postedAt(message.id))) break;
    const kind = action(message,gate,after);
    if (!kind) continue;
    if (kind==='ask') {
      pending ??= parse(gate,message,ids,after);
      requests.set(after,pending);
      continue;
    }
    const request = accept(message,gate,pending);
    after = message.id;
    if (kind==='add') {
      const { post,opening,version } = acknowledged(message,request,ids);
      ids.push(post);
      members.set(post,{ request,receipt:after,opening,version });
      rejection = undefined;
    } else {
      if (message.content!==declineReceipt(request)) throw new Error(invalid);
      rejection = message.id;
    }
    pending = undefined;
  }
  return { after,ids,members,pending,requests,rejection };
}
