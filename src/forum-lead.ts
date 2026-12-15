import { attachmentVersion, type ForumMessage, type ForumThread } from './forum-api.js';
import { taskHeader, requestDigest } from './forum-create.js';
import { postedAt } from './forum-deadline.js';
import { SessionPost } from './forum-discussion.js';
import { draftBrief, starterLine } from './forum-publication.js';
import { firstLine } from './forum-reference.js';
import { transition } from './forum-task.js';

export type Lead = {bot:string;member:string;bridge:string};

function published(message:ForumMessage, lead:Lead) {
  return message.author.bot && message.author.id===lead.bot && !message.webhook_id &&
    !message.edited_timestamp && !message.attachments.length && !message.components.length;
}

function header(thread:ForumThread, message:ForumMessage, lead:Lead) {
  if (!published(message,lead)) return undefined;
  const start = transition({state:'discussion',revision:thread.id,needs:[]},thread,message,thread.id);
  if (!start || start.plan || start.inboxFor!==lead.member || start.inboxBot!==lead.bridge) return undefined;
  const minutes = start.deadline ? String((start.deadline-postedAt(message.id))/60000) : undefined;
  const expected = taskHeader({for:start.assignee,needs:start.needs,base:start.commit,project:start.project,
    minutes,usage:start.usage,
    inbox:lead.member,via:lead.bridge,operator:start.operatorGrant && lead.member},lead.bot);
  return firstLine(message.content)===expected ? expected : undefined;
}

function original(thread:ForumThread, root:ForumMessage, lead:Lead) {
  return thread.owner_id===lead.bot && thread.id===root.id && !root.message_reference && published(root,lead);
}

type Draft = {thread:ForumThread; root:ForumMessage; brief:string; lead:Lead};

function activation({thread,root,brief,lead}:Draft, reply:ForumMessage) {
  const line = header(thread,reply,lead);
  if (!line || reply.content!==line+starterLine(attachmentVersion(root))) return false;
  const digest = requestDigest(thread.name,brief,line,(thread.applied_tags ?? []).toSorted());
  return firstLine(root.content).endsWith(' · '+digest);
}

export function leadOpening(thread:ForumThread, messages:ForumMessage[], lead:Lead) {
  const root = messages[0];
  if (!root || !original(thread,root,lead)) return undefined;
  const brief = draftBrief(root);
  if (brief) return messages.find(m=>m!==root && activation({thread,root,brief,lead},m))?.id;
  const line = header(thread,root,lead);
  return line && root.content.startsWith(line+'\n') && root.content.slice(line.length).trim() ? root.id : undefined;
}

export async function leadCandidate(thread:ForumThread, root:ForumMessage, lead:Lead, read:()=>Promise<ForumMessage[]>) {
  if (!original(thread,root,lead)) return false;
  if (!draftBrief(root)) return !!leadOpening(thread,[root],lead);
  if (thread.last_message_id===thread.id) return false;
  try { return !!leadOpening(thread,await read(),lead); }
  catch (error) {
    if (error instanceof SessionPost) return false;
    throw error;
  }
}
