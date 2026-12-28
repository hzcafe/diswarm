import { checkEvidence, requireEvidence, type CheckoutEvidence } from './forum-evidence.js';
import type { RecordView } from './forum-agent.js';
import { sha256Hex } from './digest.js';
import { attachmentVersion, messageBody } from './forum-api.js';
import type { FullReply } from './forum-reply.js';
import { commandTarget, patchName, transition, type ForumTask } from './forum-task.js';

export class ClaimTaken extends Error {}

export type ChangeProof = {
  usage?:string;
  expected?: string; owner?: string; claim?: string; patch?: Buffer; full?: FullReply; evidence?: CheckoutEvidence;
  exclude?: (id: string) => boolean; check?: (view: RecordView) => void | Promise<void>;
};

export function changePayload(id:string, task:ForumTask, content:string, proof:ChangeProof) {
  const file = proof.patch ? { name:patchName, data:proof.patch } : proof.full;
  const files = file ? [{ name:file.name, data:file.data }] : undefined;
  const message_reference = { message_id: commandTarget(task, content), channel_id: id, fail_if_not_exists: true };
  const attempt = task.pickup && /^!claim(?:\s|$)/.test(content) ? [task.pickup.id] : [];
  const nonce = sha256Hex(JSON.stringify([id, task.revision, content, ...attempt])).slice(0,24);
  const body = { ...messageBody(content), ...task.usage && proof.usage && { embeds:[{ description:proof.usage }] }, message_reference, enforce_nonce:true, nonce };
  return { body,files };
}

export function matchesAdoption({ task, messages }: RecordView, content: string) {
  const id = task.adoption?.message;
  return !!id && messages.some(m => m.id === id && m.content === content);
}

export function matchesEdit(view: RecordView, expected: string, content: string) {
  const last = view.messages.find(m => m.id === view.task.revision);
  return last?.content === content && last.message_reference?.message_id === expected && view.accepted.has(last.id);
}

export function needsAttention({ task, thread, evidenceIssue }: RecordView, me: string) {
  if (evidenceIssue && [thread.owner_id, task.holder, task.approved?.reviewer].includes(me)) return true;
  if (['blocked', 'failed'].includes(task.state) && thread.owner_id === me) return true;
  if (['done', 'cancelled', 'failed'].includes(task.state)) return false;
  return [task.holder, task.assignee, task.review?.reviewer, task.expired?.holder].includes(me);
}

export function checkClaim(task: Pick<ForumTask, 'lease' | 'holder'>, actor: string, id?: string) {
  if (id !== undefined && (task.lease?.id !== id || task.holder !== actor))
    {throw new Error('This claim is stale or belongs to another worker. Read the current task.');}
  if (task.lease && task.holder === actor && !id)
    {throw new Error('Supply --claim ID from the original lease.');}
}

function contested(view: RecordView, actor: string, proof: ChangeProof) {
  if (proof.owner !== view.thread.owner_id) return false;
  if (view.task.state === 'claimed') return view.task.holder !== actor;
  return !!proof.expected && view.messages.some(m => m.message_reference?.message_id === proof.expected &&
    m.author.id !== actor && /^!claim(?:\s|$)/.test(m.content) && view.accepted.has(m.id));
}

function checkTarget(view: RecordView, actor: string, proof: ChangeProof, content:string) {
  const target = commandTarget(view.task,content);
  if (proof.owner && view.thread.thread_metadata?.archived) throw new Error('The task has been archived.');
  if (/^!claim(?:\s|$)/.test(content) && contested(view, actor, proof)) throw new ClaimTaken('Another worker took this task.');
  if (proof.expected !== undefined && proof.expected !== target)
    {throw new Error('The task changed during verification.');}
  if (proof.owner !== undefined && proof.owner !== view.thread.owner_id)
    {throw new Error('The task owner changed during verification.');}
}

export function checkChange(view: RecordView, actor: string, content: string, proof: ChangeProof) {
  if (view.task.hold && /^!resume(?:\s|$)/.test(content.trimStart()) && !proof.expected) throw new Error('Supply the current hold.id to resume.');
  checkTarget(view, actor, proof, content);
  if (proof.evidence) checkEvidence(view, proof.evidence);
  if (/^!(claim|renew|submit|done|accept|ask|block)(?:\s|$)/.test(content)) requireEvidence(view);
  if (proof.claim || /^!(renew|submit|release|fail|block|handoff|done)(?:\s|$)/.test(content))
    {checkClaim(view.task, actor, proof.claim);}
  return proof.check?.(view);
}

type Change = { prior: ForumTask; content: string; proof: ChangeProof };
type Sent = { id: string } | { error: unknown };

function unconfirmed(fresh: RecordView, actor: string, {content,proof}:Change, sent: Sent): never {
  if ('error' in sent) throw sent.error;
  if (/^!claim(?:\s|$)/.test(content) && !fresh.accepted.has(sent.id) && fresh.messages.some(m=>m.id===sent.id)) {
    if (fresh.task.pickup?.paused) throw new ClaimTaken('Pickup paused.');
    if (contested(fresh,actor,proof)) throw new ClaimTaken('Another worker took this task.');
  }
  throw new Error('The post changed or the command was unconfirmed. Read the current task before acting.');
}

function lastControl(task: ForumTask) {
  if (!task.plan && task.pickup && !task.stopped) return task.pickup.id;
  return task.stopped?.id ?? task.revision;
}

function checkReceipt(view: RecordView, proof: ChangeProof, id: string) {
  if (proof.evidence) checkEvidence(view, proof.evidence);
  if (view.task.writtenInputs && view.task.revision === id) requireEvidence(view);
}

// The next worker can act before Discord returns our write.
export function confirmChange(fresh: RecordView, actor: string, change:Change, sent: Sent) {
  const {prior,content,proof} = change;
  const message = fresh.messages.find(m => m.author.id === actor && m.content === content &&
    m.message_reference?.message_id === commandTarget(prior, content) && fresh.accepted.has(m.id));
  if (!message) unconfirmed(fresh, actor, change, sent);
  if ('id' in sent && message.id !== sent.id) throw new Error('Discord returned a different command receipt.');
  checkReceipt(fresh, proof, message.id);
  if (lastControl(fresh.task) === message.id) {
    if (fresh.task.expired) throw new Error('The claim expired before confirmation. Read the current task.');
    if (!proof.patch) return {};
  }
  if (/^!(claim|renew)(?:\s|$)/.test(content)) unconfirmed(fresh, actor, change, sent);
  const applied = transition(prior, fresh.thread, message, fresh.readyAfter);
  if (!applied) unconfirmed(fresh, actor, change, sent);
  return { receipt: { revision: message.id, state: applied.state, version: attachmentVersion(message) } };
}
