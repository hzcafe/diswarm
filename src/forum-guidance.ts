import { elapsed, postedAt } from './forum-deadline.js';
import type { Discussion, RecordView } from './forum-agent.js';
import type { ForumMessage } from './forum-api.js';
import { compareIds, references, type ForumTask } from './forum-task.js';

export type Guidance = { id:string; member:string; text:string };
type Grant = { member:string; bot:string; release:string };
export const guidanceLimit = 1500;

export function guidanceBody(grant:Grant, after:string, text:string) {
  return '!plan-guide <@' + grant.member + '> · next pickup\n' + text + '\n-# Release ' + grant.release + ' · after ' + after;
}

function trusted(message:ForumMessage, log:Discussion, grant:Grant) {
  return message.author.id === grant.bot && message.author.bot && !message.edited_timestamp && !message.webhook_id &&
    message.channel_id === log.thread.id && references(message,log.thread,log.thread.id) &&
    !message.attachments.length && !message.components.length;
}

function parse(message:ForumMessage, log:Discussion, grant:Grant, after:string) {
  if (!trusted(message,log,grant)) return undefined;
  if (compareIds(message.id,grant.release) <= 0 || compareIds(message.id,after) <= 0) return undefined;
  const text = message.content.split('\n').slice(1,-1).join('\n').trim();
  if (!text || text.length > guidanceLimit || message.content !== guidanceBody(grant,after,text)) return undefined;
  return { id:message.id, member:grant.member, text };
}

function authority(task:ForumTask, gate?:RecordView) {
  const { operator:member, stopVia:bot, revision:release, guidance } = gate?.task ?? {};
  if (guidance && release && bot && member && bot === task.inboxBot && member === task.inboxFor) return { member,bot,release };
  return undefined;
}

function closedAt(task:ForumTask) {
  return task.stopped?.id ?? (['done','cancelled'].includes(task.state) ? task.revision : undefined);
}

export function readGuidance(log:Discussion & { accepted:Set<string> }, task:ForumTask, gate?:RecordView) {
  const grant = authority(task,gate);
  if (!grant) return undefined;
  const entries:Guidance[] = [];
  const closed = closedAt(task);
  for (const message of log.messages) {
    if ((closed && compareIds(message.id,closed) >= 0) || elapsed(task,postedAt(message.id))) break;
    const note = parse(message,log,grant,entries.at(-1)?.id ?? log.thread.id);
    if (note) {
      log.accepted.add(note.id);
      entries.push(note);
    }
  }
  return entries;
}

// A retry of the same lease and the independent review of its patch share the author's cutoff.
export function pickupGuidance({ guidance, messages, accepted }:RecordView) {
  if (!guidance?.length) return [];
  const claim = messages.findLast(m => accepted.has(m.id) && /^!claim(?:\s|$)/.test(m.content.trimStart()));
  if (!claim) return [];
  return guidance.filter(note => compareIds(note.id,claim.id) < 0).slice(-5);
}
