import { z } from 'zod';
import { sha256Hex, sha256Json } from './digest.js';
import { basename } from 'node:path';
import { fileReferences } from './file-references.js';
import { responseStates, type ApprovalQuestion, type Binding, type Button, type Delivery, type Item, type SessionResponse, type Turn, type TurnState } from './types.js';

export function deliveryNonce(key: string): string {
  return sha256Hex(key).slice(0, 24);
}

export function compact(text: string, max = 1800): string {
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}
export function compactError(error: unknown) {
  return compact(error instanceof Error ? error.message : String(error));
}
export function countLabel(count: number, singular: string, plural = singular + 's') {
  return `${count} ${count === 1 ? singular : plural}`;
}
export function textPages(text: string, limit: number): string[] {
  if (!Number.isInteger(limit) || limit < 2) throw new RangeError('A text page must fit a UTF-16 surrogate pair.');
  const pages: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + limit, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
    pages.push(text.slice(start, end));
    start = end;
  }
  return pages;
}

export function message(content: string, name = 'response.md', buttons?: Button[]): Delivery {
  if (content.length <= 1950) return { content, buttons };
  return { content: `${compact(content, 1750)}\n\nFull text attached.`, file: { name, content }, buttons };
}
export function card(content: string, presentation: NonNullable<Delivery['card']>, name = 'response.md', buttons?: Button[]): Delivery {
  // Leave room for the heading, footer, and attachment notice in the V2 text budget.
  if (content.length <= 3400) return { content, card: presentation, buttons };
  let preview = compact(content, 3100);
  if ((preview.match(/^```/gm)?.length ?? 0) % 2) preview += '\n```';
  return { content: `${preview}\n\nFull text below.`, card: presentation, buttons, file: { name, content } };
}
export const replyReceipts = [
  ['audit', 'Board reply'], ['contributor', 'Board reply'], ['decision', 'Decision'], ['plan', 'Plan'],
  ['assigned', 'Worker entry'], ['publication', 'Board reply'], ['managedReply', 'Board reply']
] as const;

type BoardTaskDelivery = NonNullable<Delivery['boardTask']>;
type StampedReply = Pick<BoardTaskDelivery, 'forum' | 'id' | 'state' | 'replyTo'> & { entry: number; scopedNonce: true } & {
  [K in typeof replyReceipts[number][0]]?: NonNullable<BoardTaskDelivery[K]> & { marker: string };
};
export function taskReplyCard(actor: string, text: string, artifacts: Delivery['artifacts'], boardTask: StampedReply): Delivery {
  let footer: string | undefined;
  for (const [kind, label] of replyReceipts) {
    const receipt = boardTask[kind];
    if (receipt) {
      footer = (boardTask.managedReply ? 'Board reply' : label) + ' ' + boardTask.entry + ' · ' + receipt.marker;
      break;
    }
  }
  return { ...card(text || 'Attached evidence', { title: 'Task reply', subtitle: actor, footer }, 'reply.txt'), artifacts, boardTask };
}

/** The first card in a linked thread. It names only the turn controls the session's harness offers. */
export const connectionHeading = 'Connected · ';
export const sessionDirections = 'Messages here reach this agent.';

export function sessionCard(binding: Binding, controls: { steer: boolean; stop: boolean } = { steer: true, stop: true }): Delivery {
  const hint = controls.steer && controls.stop ? ' Use `/diswarm steer` to guide an active turn, or `/diswarm stop` to interrupt it.'
    : controls.steer ? ' Use `/diswarm steer` to guide an active turn.' : controls.stop ? ' Use `/diswarm stop` to interrupt an active turn.' : '';
  // A sub-agent shares its parent's thread, and messages there go to the parent.
  const text = binding.parentThreadId ? 'A sub-agent of this session. Its work shows on its own cards here. Messages in this thread still reach the main session.'
    : sessionDirections + hint;
  return card(text, {
    title: binding.label, subtitle: `${connectionHeading}${basename(binding.cwd)}${binding.parentThreadId ? ' · Subagent' : ''}`, tone: 'success',
  });
}
type MessageText = Item & { type: 'agentMessage'; text: string };
export const visibleMessage = (item: Item): item is MessageText => item.type === 'agentMessage' && !item.moderation?.moderated && !item.moderation?.display
  && typeof item.text === 'string' && Boolean(item.text.trim());
/** The plan Codex proposes in plan mode. It arrives as its own item, not as a message. */
export const proposedPlan = (item: Item): item is Item & { type: 'plan'; text: string } => item.type === 'plan' && typeof item.text === 'string' && Boolean(item.text.trim());
export const inline = (value: string) => `\`${compact(value.replace(/[\r\n]+/g, ' ').replace(/`/g, 'ˋ'), 220)}\``;

type Activity = (item: Item, completed: boolean) => string;
const toolActivity: Activity = (item, completed) =>
  `${completed ? 'Finished' : 'Using'} ${inline([item.server ?? item.namespace, item.tool].filter(Boolean).join('/'))}`;
const commandVerb = (item: Item, completed: boolean) => {
  if (!completed) return 'Running';
  return item.status === 'failed' ? 'Command failed:' : 'Finished';
};
const activities = new Map<string, Activity>([
  ['agentMessage', (item, completed) => completed && visibleMessage(item) ? item.text : 'Working…'],
  ['plan', (item, completed) => completed && proposedPlan(item) ? item.text : 'Writing the plan…'],
  ['commandExecution', (item, completed) => `${commandVerb(item, completed)} ${inline(item.command ?? 'command')}`],
  ['fileChange', (item, completed) => {
    const changes = item.changes ?? [];
    const paths = changes.slice(0, 3).map(c => inline(c.path)).join(', ');
    return `${completed ? 'Finished editing' : 'Editing'} ${paths || 'files'}${changes.length > 3 ? ' …' : ''}`;
  }],
  ['mcpToolCall', toolActivity],
  ['dynamicToolCall', toolActivity],
  ['webSearch', (_, completed) => completed ? 'Search complete' : 'Searching the web…'],
  ['collabAgentToolCall', () => 'Coordinating agents…'],
  ['imageGeneration', () => 'Generating an image…'],
  // The same words a Claude card shows while Claude compacts.
  ['contextCompaction', (_, completed) => completed ? 'Working…' : 'Compacting the conversation…'],
]);

function activity(item: Item | undefined, completed: boolean): string {
  const describe = item && activities.get(item.type);
  return item && describe ? describe(item, completed) : 'Working…';
}

/**
 * A working card's text: what the agent last said, with the step it is on beneath it. A step
 * usually follows a remark at once, so the remark alone would be replaced before anyone saw it.
 */
export function progressText(said: string | undefined, doing: string | undefined): string {
  if (!doing || doing === 'Working…') return said || 'Working…';
  return said ? compact(said, 1100) + '\n\n-# ' + doing : doing;
}

const asyncQuestions = z.array(z.object({
  isSecret: z.literal(false).nullish(), title: z.string().trim().min(1), options: z.array(z.string()).nullable()
})).min(1).max(5);

export function messageQuestions(item: Item, start = 0): ApprovalQuestion[] | undefined {
  if (!visibleMessage(item) || item.delivery !== 'async' || item.phase === 'commentary') return undefined;
  const parsed = asyncQuestions.safeParse(item.questions);
  return parsed.data?.map(({ title, options }, index) => ({
    id: String(start + index), question: title, options: options?.map(label => ({ label }))
  }));
}

// Codex delivers request_user_input_async as an agent message. A reply starts a normal chat turn.
export function chatQuestions(turn: Turn): { key: string; questions: ApprovalQuestion[] } | undefined {
  if (turn.status !== 'completed') return undefined;
  const messages = (turn.items ?? []).filter(visibleMessage).filter(item => item.phase !== 'commentary');
  if (messages.at(-1)?.delivery !== 'async') return undefined;
  const questions: ApprovalQuestion[] = [];
  for (const item of messages.filter(m => m.delivery === 'async')) {
    const group = messageQuestions(item, questions.length);
    if (!group || questions.length + group.length > 5) return undefined;
    questions.push(...group);
  }
  return { key: sha256Json([turn.id, messages.map(m => [m.id, m.text]), questions]).slice(0, 24), questions };
}

function workingResponse(state: TurnState, completed: Set<string>, waiting: boolean): SessionResponse {
  const { turn, lastItemId } = state;
  if (waiting) return { status: 'waiting', model: state.model, text: 'Waiting for your response…' };
  const item = turn.items?.find(i => i.id === lastItemId);
  const said = (turn.items ?? []).findLast((i): i is MessageText => i !== item && completed.has(i.id) && visibleMessage(i));
  return { status: 'working', model: state.model, text: progressText(said?.text, activity(item, Boolean(item && completed.has(item.id)))) };
}

const finalMessage = (completed: Set<string>) => (i: Item): i is MessageText =>
  completed.has(i.id) && ((visibleMessage(i) && i.phase !== 'commentary') || proposedPlan(i));

export function turnResponse(state: TurnState, waiting = false): SessionResponse {
  const { turn } = state;
  const completed = new Set(state.completedItemIds);
  if (turn.status === 'inProgress') return workingResponse(state, completed, waiting);
  const text = (turn.items ?? []).filter(finalMessage(completed)).map(i => i.text).join('\n\n');
  const prompt = !state.questionsClosed && chatQuestions(turn);
  return { status: turn.status === 'completed' ? 'complete' : turn.status, text, model: state.model, error: turn.error?.message,
    ...prompt && { questionKey: prompt.key } };
}

/** A note about one Discord message, shown as a reply to it so the message is one click away. */
export const inputNotice = (messageId: string, content: string): Delivery => ({ content, replyTo: messageId });

function responseContent(response: SessionResponse, ended: boolean, status: string): string {
  let content = response.text;
  if (!ended) {
    content = compact(content, 1500);
    if ((content.match(/^```/gm)?.length ?? 0) % 2) content += '\n```';
  } else if (response.error) content = [content, `Turn failed: ${response.error}`].filter(Boolean).join('\n\n');
  return content || `Turn ${status.toLowerCase()}.`;
}

function responseProvider(binding: Binding, response: SessionResponse): string {
  if (response.agent) return compact(response.agent, 40);
  return binding.parentThreadId ? compact(binding.label, 40) : binding.harness?.name ?? 'Codex';
}

function responseButtons(binding: Binding, response: SessionResponse): Button[] | undefined {
  if (response.cancelContinuation) return [{ id: 'dx:cancel-continue:' + response.cancelContinuation, label: 'Cancel', style: 'secondary' }];
  const codex = !binding.harness || binding.harness.id === 'codex';
  if (response.questionKey && !binding.parentThreadId && codex) return [{ id: 'dx:chat-answer:' + response.questionKey, label: 'Reply to Codex', style: 'primary' }];
  return undefined;
}

export function responseDelivery(binding: Binding, response: SessionResponse): Delivery {
  const { label: status, tone, phase } = responseStates[response.status];
  const ended = phase === 'ended';
  const model = response.model;
  const delivery = card(responseContent(response, ended, status), { title: binding.label, hideHeader: true, tone,
    footer: [responseProvider(binding, response), model && compact(model.name, 70), model?.effort, status].filter(Boolean).join(' · ') });
  const buttons = responseButtons(binding, response);
  if (buttons) delivery.buttons = buttons;
  if (ended) {
    const references = fileReferences(response.text);
    if (references.length) delivery.artifactRequest = { cwd: binding.cwd, references };
  }
  return delivery;
}
export function turnDelivery(binding: Binding, state: TurnState, waiting = false): Delivery {
  return responseDelivery(binding, turnResponse(state, waiting));
}
