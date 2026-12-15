import { draftBrief } from './forum-create.js';
import { sha256Json } from './digest.js';
import type { Discussion } from './forum-agent.js';
import { attachmentVersion, type ForumMessage } from './forum-api.js';
import { taskStarter } from './session-post.js';
import { controlText, replyTo } from './forum-task.js';

type Audience = { actors: Set<string>; bot: boolean; me: string; mentioned?: boolean };
type Turn = { input: ForumMessage; answers: ForumMessage[]; stopped: boolean };
export class ReplyStopped extends Error {}

function incoming(m: ForumMessage, audience: Audience) {
  return !m.webhook_id && !!m.author.bot === audience.bot && audience.actors.has(m.author.id) &&
    !controlText(m.content.trimStart()) && (!!m.content.trim() || m.attachments.length > 0);
}

// Discord also lists the author of a quoted message in mentions, even without an explicit address.
function leadingAddress(message: ForumMessage) {
  return /^\s*<@!?([1-9]\d{16,19})>/.exec(message.content)?.[1];
}

function route(view: Discussion, starter: ForumMessage, audience: Audience, included: Set<string>) {
  const worker = leadingAddress(starter);
  const defaultRecipient = worker ? worker === audience.me && !starter.edited_timestamp : !audience.mentioned;
  return (message: ForumMessage) => {
    const address = leadingAddress(message);
    if (address) return !message.edited_timestamp && address === audience.me;
    if (message.message_reference) {
      const parent = replyTo(message, view.thread);
      return !!parent && included.has(parent);
    }
    return defaultRecipient;
  };
}

function canStop(m: ForumMessage, owner: string, turn: Turn) {
  return !m.edited_timestamp && !turn.answers.length && (owner === m.author.id || turn.input.author.id === m.author.id);
}

function turns(view: Discussion, starter: ForumMessage, audience: Audience, result?:{message:string;owner:string}) {
  const questions = new Map<string, Turn>();
  const included = new Set(result ? [result.message] : []);
  const forMe = route(view, starter, audience, included);
  const owner = result?.owner ?? view.thread.owner_id;
  function reply(message: ForumMessage, sender: boolean) {
    const turn = questions.get(replyTo(message, view.thread) ?? '');
    if (!turn || turn.stopped) return;
    if (sender && canStop(message, owner, turn)) {
      turn.stopped = true;
      included.delete(turn.input.id);
    } else if (message.author.id === audience.me && !message.webhook_id && !controlText(message.content)) {
      turn.answers.push(message);
      included.add(message.id);
    }
  }
  for (const message of view.messages) {
    const sender = incoming(message, audience);
    if (sender && message.content.trim() !== '!stop') {
      if (forMe(message)) {
        questions.set(message.id, { input: message, answers: [], stopped: false });
        included.add(message.id);
      }
    } else reply(message, sender);
  }
  return questions;
}

function select(questions: Map<string, Turn>, target?: string) {
  if (target && questions.get(target)?.stopped) throw new ReplyStopped();
  const history: ForumMessage[] = [];
  // A follow-up can reach Discord before the answer to the preceding question.
  for (const { input, answers, stopped } of questions.values()) {
    if (stopped) continue;
    history.push(input);
    if (target ? input.id === target : !answers.length)
      return { input, history, digest: sha256Json(history.map(attachmentVersion)) };
    history.push(...answers);
  }
  return undefined;
}

function converted({ thread, messages }: Discussion, target?: string) {
  const control = messages.find(m => m.author.id === thread.owner_id && controlText(m.content.trimStart()));
  if (!control) return false;
  if (target && !control.webhook_id && !control.edited_timestamp && taskStarter(control.content) &&
      replyTo(control, thread) === thread.id) throw new ReplyStopped();
  return true;
}

export function context(view: Discussion, audience: Audience, target?: string) {
  const starter = view.messages[0];
  if (!starter || view.thread.thread_metadata?.archived || draftBrief(starter) !== undefined || !incoming(starter, audience)) return undefined;
  if (converted(view, target)) return undefined;
  return select(turns(view, starter, audience), target);
}

export function resultContext(view:Discussion, audience:Audience, result:{completion:string;message:string;owner:string}, target?:string) {
  const index = view.messages.findIndex(m=>m.id===result.completion);
  const completion = view.messages[index];
  if (!completion) return undefined;
  const messages = view.messages.slice(index+1).filter(m=>!m.message_reference || !!replyTo(m,view.thread));
  return select(turns({...view,messages},completion,{...audience,mentioned:true},result),target);
}
