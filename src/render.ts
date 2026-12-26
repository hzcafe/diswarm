import { z } from 'zod';
import { sha256Hex, sha256Json } from './digest.js';
import type { Approval } from './store.js';
import { approvalMenu, hasMenu, terminalInputReview, type ReviewOption } from './approvals.js';
import { basename } from 'node:path';
import { fileReferences } from './file-references.js';
import { fenced, previewNote, toolRequestDetails } from './tool-request.js';
import { responseStates, storedApproval, type ApprovalQuestion, type Binding, type Button, type Delivery, type Item, type SessionResponse, type Turn, type TurnState } from './types.js';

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
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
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

function activity(item: Item | undefined, completed: boolean): string {
  if (!item) return 'Working…';
  if (item.type === 'agentMessage') return completed && visibleMessage(item) ? item.text : 'Working…';
  if (item.type === 'plan') return completed && proposedPlan(item) ? item.text : 'Writing the plan…';
  if (item.type === 'commandExecution') return `${completed ? (item.status === 'failed' ? 'Command failed:' : 'Finished') : 'Running'} ${inline(item.command ?? 'command')}`;
  if (item.type === 'fileChange') {
    const changes = item.changes ?? [];
    const paths = changes.slice(0, 3).map(c => inline(c.path)).join(', ');
    return `${completed ? 'Finished editing' : 'Editing'} ${paths || 'files'}${changes.length > 3 ? ' …' : ''}`;
  }
  if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
    return `${completed ? 'Finished' : 'Using'} ${inline([item.server ?? item.namespace, item.tool].filter(Boolean).join('/'))}`;
  }
  if (item.type === 'webSearch') return completed ? 'Search complete' : 'Searching the web…';
  if (item.type === 'collabAgentToolCall') return 'Coordinating agents…';
  if (item.type === 'imageGeneration') return 'Generating an image…';
  // The same words a Claude card shows while Claude compacts.
  if (item.type === 'contextCompaction') return completed ? 'Working…' : 'Compacting the conversation…';
  return 'Working…';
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

export function turnResponse(state: TurnState, waiting = false): SessionResponse {
  const { turn, lastItemId } = state;
  const completed = new Set(state.completedItemIds);
  if (turn.status === 'inProgress') {
    const item = turn.items?.find(i => i.id === lastItemId);
    const said = (turn.items ?? []).findLast((i): i is MessageText => i !== item && completed.has(i.id) && visibleMessage(i));
    return { status: waiting ? 'waiting' : 'working', model: state.model,
      text: waiting ? 'Waiting for your response…' : progressText(said?.text, activity(item, Boolean(item && completed.has(item.id)))) };
  }
  const text = (turn.items ?? []).filter(i => completed.has(i.id) && ((visibleMessage(i) && i.phase !== 'commentary') || proposedPlan(i))).map(i => i.text).join('\n\n');
  const prompt = !state.questionsClosed && chatQuestions(turn);
  return { status: turn.status === 'completed' ? 'complete' : turn.status, text, model: state.model, error: turn.error?.message,
    ...prompt && { questionKey: prompt.key } };
}

/** A note about one Discord message, shown as a reply to it so the message is one click away. */
export const inputNotice = (messageId: string, content: string): Delivery => ({ content, replyTo: messageId });

export function responseDelivery(binding: Binding, response: SessionResponse): Delivery {
  const { label: status, tone, phase } = responseStates[response.status];
  let content = response.text;
  if (phase !== 'ended') {
    content = compact(content, 1500);
    if ((content.match(/^```/gm)?.length ?? 0) % 2) content += '\n```';
  } else if (response.error) content = [content, `Turn failed: ${response.error}`].filter(Boolean).join('\n\n');
  if (!content) content = `Turn ${status.toLowerCase()}.`;
  const model = response.model;
  const provider = response.agent ? compact(response.agent, 40) : binding.parentThreadId ? compact(binding.label, 40) : binding.harness?.name ?? 'Codex';
  const delivery = card(content, { title: binding.label, hideHeader: true, tone,
    footer: [provider, model && compact(model.name, 70), model?.effort, status].filter(Boolean).join(' · ') });
  if (response.questionKey && !binding.parentThreadId && (!binding.harness || binding.harness.id === 'codex'))
    {delivery.buttons = [{ id: 'dx:chat-answer:' + response.questionKey, label: 'Reply to Codex', style: 'primary' }];}
  if (response.cancelContinuation)
    {delivery.buttons = [{ id: 'dx:cancel-continue:' + response.cancelContinuation, label: 'Cancel', style: 'secondary' }];}
  if (phase === 'ended') {
    const references = fileReferences(response.text);
    if (references.length) delivery.artifactRequest = { cwd: binding.cwd, references };
  }
  return delivery;
}
export function turnDelivery(binding: Binding, state: TurnState, waiting = false): Delivery {
  return responseDelivery(binding, turnResponse(state, waiting));
}
const resolvedApproval = {
  submitted: { title: 'Response submitted', harness: 'Decision submitted.', codex: 'Decision submitted; waiting for Codex.' },
  uncertain: { title: 'Response unconfirmed', harness: 'Decision delivery is unconfirmed.', codex: 'Waiting for Codex to confirm or replay this request.' },
  expired: { title: 'Prompt expired', harness: 'This request is closed.', codex: 'Connection changed. Use the new card if Codex replays this request.' },
  resolved: { title: 'Prompt resolved', harness: 'This request is closed.', codex: 'This request is closed.' },
} satisfies Record<Exclude<Approval['state'], 'pending'>, { title: string; harness: string; codex: string }>;

function promptButtons(token: string, {action,label}: ReviewOption, questions?: ApprovalQuestion[] | null): Button[] {
  const id = 'dx:' + token + ':' + action;
  if (action === 'answer') {
    if (questions && hasMenu(questions)) {return [
      { id: 'dx:choose:' + token, label: 'Choose', style: 'primary' },
      { id, label: 'Type answer', style: 'secondary' }
    ];}
    return [{ id, label: 'Answer', style: 'primary' }];
  }
  const style = action === 'accept' ? 'success' : action === 'cancel' ? 'secondary' : action === 'decline' ? 'danger' : 'primary';
  return [{ id, label, style }];
}

export function approvalDelivery(approval: Approval, binding?: Binding): Delivery {
  const packet = storedApproval(approval);
  const p = packet.params;
  const stdin = packet.method === 'item/commandExecution/requestApproval' && p.kind === 'writeStdin';
  const details = [p.reason, p.command ? (stdin ? terminalInputReview(p.command) : `\`\`\`sh\n${p.command}\n\`\`\``) : '',
    p.cwd ? `**${stdin ? 'Terminal launch directory' : 'Working directory'}**\n\`${p.cwd}\`` : '',
    p.networkApprovalContext ? `**Network access**\n${JSON.stringify(p.networkApprovalContext)}` : '',
    p.additionalPermissions ? `**Additional permissions**\n${JSON.stringify(p.additionalPermissions)}` : '',
    p.permissions ? `**Requested permissions**\n${JSON.stringify(p.permissions)}` : ''].filter(Boolean);
  if (packet.method === 'harness/permission') {
    const { tool, description, preview } = p.request;
    details.push(...toolRequestDetails({ tool, description, preview }, binding?.cwd));
    const note = approval.state === 'pending' && previewNote(preview);
    if (note) details.push(note);
    if (approval.state === 'pending' && typeof p.sessionRule === 'string' && p.sessionRule) {
      details.push('Approve for this session also allows, for the rest of this session and after a restart: ' + inline(p.sessionRule));
    }
  }
  if (packet.method === 'harness/plan') {
    details.push(typeof p.plan === 'string' && p.plan.trim() ? p.plan.trim() : 'The plan text is missing, so only Keep planning is offered.');
    if (approval.state === 'pending') details.push('-# ' + (typeof p.approveNote === 'string' ? p.approveNote : 'Approving lets Claude leave plan mode and start. Auto-accept also lets it edit files without asking.'));
  }
  if (packet.method === 'item/fileChange/requestApproval') details.push(p.discordexDiff ? fenced('diff', p.discordexDiff) : 'Waiting for the proposed diff.');
  if (p.grantRoot) details.push('**Requested write root**\n' + p.grantRoot);
  if (p.questions && !p.questions.some(q => q.isSecret)) for (const q of p.questions) details.push(`**${q.question}**\n${(q.options ?? []).map(o => '- **' + o.label + '**' + (o.description ? ' — ' + o.description : '')).join('\n')}`);
  if (packet.method === 'mcpServer/elicitation/request') details.push('Input requested by ' + inline(p.serverName || 'MCP server') + '. Open the private review for details.');
  const review = approvalMenu(packet);
  const closed = approval.state === 'pending' ? undefined : resolvedApproval[approval.state];
  const actions = closed ? [] : review.card;
  const buttons = actions.flatMap(o => promptButtons(approval.token, o, p.questions));
  if (closed) details.push(binding?.harness || !review.needsReceipt ? closed.harness : closed.codex);
  else if (!actions.length) {details.push(review.state === 'loading'
    ? 'Waiting for the review details from Codex. Controls will appear when the details are available.'
    : 'Open the private review to respond.');}
  const title = closed?.title ?? (packet.method === 'item/tool/requestUserInput' ? 'Your input is needed'
    : packet.method === 'harness/plan' ? 'Plan ready for review' : 'Approval needed');
  const delivery = card(details.join('\n\n'), { title, subtitle: binding?.label ?? 'Codex',
    tone: approval.state === 'pending' ? 'warning' : approval.state === 'resolved' ? 'success' : 'neutral' }, 'approval.txt', buttons);
  // An approval card shows the exact action: executable, cwd, file targets and network scope.
  // Reference hiding is for ordinary output.
  delivery.preserveReferences = true;
  delivery.approvalReview = { token: approval.token, state: review.state === 'ready' ? 'ready' : 'unavailable' };
  if (approval.state === 'pending' &&
      (delivery.file || review.choices.some(o => !actions.some(a => a.action === o.action)))) {
    buttons.push({ id: 'dx:review:' + approval.token, label: 'Review privately', style: 'secondary' });
  }
  if (delivery.file && buttons.length && packet.method !== 'harness/permission') delivery.file.requiredForActions = true;
  return delivery;
}
