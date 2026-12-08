import { sha256Hex } from './digest.js';
import type { Approval } from './store.js';
import { approvalControls, approvalDetails, terminalInputReview, type ApprovalAction } from './approvals.js';
import { reviewOptions } from './approval-options.js';
import { basename } from 'node:path';
import { fileReferences } from './file-references.js';
import { toolRequestDetails } from './tool-request.js';
import type { Binding, Button, Delivery, Item, Packet, SessionResponse, TurnState } from './types.js';

export function deliveryNonce(key: string): string {
  return sha256Hex(key).slice(0, 24);
}

export function compact(text: string, max = 1800): string {
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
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
/** The first card in a linked thread. It names only the turn controls the session's harness offers. */
export function sessionCard(binding: Binding, controls: { steer: boolean; stop: boolean } = { steer: true, stop: true }): Delivery {
  const hint = controls.steer && controls.stop ? ' Use `/diswarm steer` to guide an active turn, or `/diswarm stop` to interrupt it.'
    : controls.steer ? ' Use `/diswarm steer` to guide an active turn.' : controls.stop ? ' Use `/diswarm stop` to interrupt an active turn.' : '';
  return card('Messages here reach this agent.' + hint, {
    title: binding.label, subtitle: `Connected · ${basename(binding.cwd)}${binding.parentThreadId ? ' · Subagent' : ''}`, tone: 'success',
  });
}
export const visibleMessage = (item: Item) => item.type === 'agentMessage' && !item.moderation?.moderated && !item.moderation?.display
  && typeof item.text === 'string' && Boolean(item.text.trim());
/** The plan Codex proposes in plan mode. It arrives as its own item, not as a message. */
export const proposedPlan = (item: Item) => item.type === 'plan' && typeof item.text === 'string' && Boolean(item.text.trim());
export const inline = (value: string) => `\`${compact(value.replace(/[\r\n]+/g, ' ').replace(/`/g, 'ˋ'), 220)}\``;

function activity(item: Item | undefined, completed: boolean): string {
  if (!item) return 'Working…';
  if (item.type === 'agentMessage') return completed && visibleMessage(item) ? item.text : 'Working…';
  if (item.type === 'plan') return completed && proposedPlan(item) ? item.text : 'Writing the plan…';
  if (item.type === 'commandExecution') return `${completed ? (item.status === 'failed' ? 'Command failed:' : 'Finished') : 'Running'} ${inline(item.command ?? 'command')}`;
  if (item.type === 'fileChange') {
    const paths = (item.changes ?? []).slice(0, 3).map((c: any) => inline(c.path)).join(', ');
    return `${completed ? 'Finished editing' : 'Editing'} ${paths || 'files'}${item.changes?.length > 3 ? ' …' : ''}`;
  }
  if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
    return `${completed ? 'Finished' : 'Using'} ${inline([item.server ?? item.namespace, item.tool].filter(Boolean).join('/'))}`;
  }
  if (item.type === 'webSearch') return completed ? 'Search complete' : 'Searching the web…';
  if (item.type === 'collabAgentToolCall') return 'Coordinating agents…';
  if (item.type === 'imageGeneration') return 'Generating an image…';
  return 'Working…';
}

export function turnResponse(state: TurnState, waiting = false): SessionResponse {
  const { turn, completedItemIds, lastItemId } = state;
  if (turn.status === 'inProgress') {
    const item = turn.items?.find(i => i.id === lastItemId);
    return { status: waiting ? 'waiting' : 'working', model: state.model,
      text: waiting ? 'Waiting for your response…' : activity(item, Boolean(item && completedItemIds.includes(item.id))) };
  }
  const text = (turn.items ?? []).filter(i => completedItemIds.includes(i.id) && ((visibleMessage(i) && i.phase !== 'commentary') || proposedPlan(i))).map(i => i.text).join('\n\n');
  return { status: turn.status === 'completed' ? 'complete' : turn.status, text, model: state.model, error: turn.error?.message };
}

/** A note about one Discord message, shown as a reply to it so nobody has to look up a message ID. */
export const inputNotice = (messageId: string, content: string): Delivery => ({ content, replyTo: messageId });

export function responseDelivery(binding: Binding, response: SessionResponse): Delivery {
  const styles = { working: ['Working', 'info'], waiting: ['Waiting for your response', 'warning'],
    usageLimited: ['Usage limited', 'warning'], paused: ['Paused', 'warning'],
    complete: ['Complete', 'success'], interrupted: ['Interrupted', 'warning'], failed: ['Failed', 'danger'] } as const;
  const [status, tone] = styles[response.status];
  const active = response.status === 'working' || response.status === 'waiting' || response.status === 'usageLimited' || response.status === 'paused';
  let content = response.text;
  if (active) {
    content = compact(content, 1500);
    if ((content.match(/^```/gm)?.length ?? 0) % 2) content += '\n```';
  } else if (response.error) content = [content, `Turn failed: ${response.error}`].filter(Boolean).join('\n\n');
  if (!content) content = `Turn ${status.toLowerCase()}.`;
  const model = response.model;
  const provider = response.agent ? compact(response.agent, 40) : binding.parentThreadId ? compact(binding.label, 40) : binding.harness?.name ?? 'Codex';
  const delivery = card(content, { title: binding.label, hideHeader: true, tone,
    footer: [provider, model && compact(model.name, 70), model?.effort, status].filter(Boolean).join(' · ') });
  if (response.cancelContinuation)
    delivery.buttons = [{ id: 'dx:cancel-continue:' + response.cancelContinuation, label: 'Cancel', style: 'secondary' }];
  if (!active) {
    const references = fileReferences(response.text);
    if (references.length) delivery.artifactRequest = { cwd: binding.cwd, references };
  }
  return delivery;
}
export function turnDelivery(binding: Binding, state: TurnState, waiting = false): Delivery {
  return responseDelivery(binding, turnResponse(state, waiting));
}
export function approvalDelivery(approval: Approval, binding?: Binding): Delivery {
  const packet: Packet = JSON.parse(approval.packet);
  const p = packet.params!;
  const stdin = packet.method === 'item/commandExecution/requestApproval' && p.kind === 'writeStdin';
  const details = [p.reason, p.command ? (stdin ? terminalInputReview(p.command) : `\`\`\`sh\n${p.command}\n\`\`\``) : '',
    p.cwd ? `**${stdin ? 'Terminal launch directory' : 'Working directory'}**\n\`${p.cwd}\`` : '',
    p.networkApprovalContext ? `**Network access**\n${JSON.stringify(p.networkApprovalContext)}` : '',
    p.additionalPermissions ? `**Additional permissions**\n${JSON.stringify(p.additionalPermissions)}` : '',
    p.permissions ? `**Requested permissions**\n${JSON.stringify(p.permissions)}` : ''].filter(Boolean);
  if (packet.method === 'harness/permission') {
    const { tool, description, preview } = p.request;
    if (approval.state === 'pending') details.push(preview.trim()
      ? 'Approve once allows the entire tool call. The harness may shorten the preview.'
      : 'The harness supplied no input preview. Approve once allows the entire tool call.');
    details.push(...toolRequestDetails({ tool, description, preview }, binding?.cwd));
    if (approval.state === 'pending' && typeof p.sessionRule === 'string' && p.sessionRule) {
      details.push('Approve for this session also allows, until this Claude session ends: ' + inline(p.sessionRule));
    }
  }
  if (packet.method === 'harness/plan') {
    details.push(typeof p.plan === 'string' && p.plan.trim() ? p.plan.trim() : 'The plan text is missing, so only Keep planning is offered.');
    if (approval.state === 'pending') details.push('-# ' + (typeof p.approveNote === 'string' ? p.approveNote : 'Approving lets Claude leave plan mode and start. Auto-accept also lets it edit files without asking.'));
  }
  if (packet.method === 'item/fileChange/requestApproval') details.push(p.discordexDiff || 'Waiting for the proposed diff.');
  if (p.grantRoot) details.push('**Requested write root**\n' + p.grantRoot);
  if (p.questions && !p.questions.some((q: any) => q.isSecret)) for (const q of p.questions) details.push(`**${q.question}**\n${(q.options ?? []).map((o: any) => `- **${o.label}** — ${o.description}`).join('\n')}`);
  if (packet.method === 'mcpServer/elicitation/request') details.push('Input requested by ' + inline(p.serverName || 'MCP server') + '. Open the private review for details.');
  const review = approvalDetails(packet);
  // This is a proposed delivery. The receipt separately records whether Discord received the review.
  const actions = approvalControls(approval, 'ready');
  const permissions = packet.method === 'item/permissions/requestApproval';
  const plan = packet.method === 'harness/plan';
  const labels: Record<ApprovalAction, string> = { accept: stdin ? 'Send input once' : permissions ? 'Allow for this turn' : plan ? 'Approve plan' : 'Approve once',
    acceptForSession: 'Approve for this session', acceptEdits: 'Approve and auto-accept edits',
    decline: permissions ? 'Deny' : plan ? 'Keep planning' : 'Decline', cancel: 'Cancel turn', answer: 'Answer' };
  const buttons: Button[] = actions.map(action => ({ id: `dx:${approval.token}:${action}`, label: labels[action],
    style: action === 'accept' ? 'success' : action === 'cancel' ? 'secondary' : action === 'decline' ? 'danger' : 'primary' }));
  if (approval.state === 'pending' && !actions.length) {
    if (review === 'loading') {
      details.push('Waiting for the review details from Codex. Controls will appear when the details are available.');
    } else if (reviewOptions(packet).length) details.push('Open the private review to respond.');
    else details.push('Codex has supplied no supported decision for this request. Use the stop command in this thread to interrupt the active turn.');
  } else if ((packet.method === 'harness/permission' || packet.method === 'harness/plan' || binding?.harness) && approval.state !== 'pending') {
    details.push(approval.state === 'submitted' ? 'Decision submitted.' : approval.state === 'uncertain' ? 'Decision delivery is unconfirmed.' : 'This request is closed.');
  } else if (approval.state !== 'pending') details.push(`**${approval.state === 'expired' ? 'Connection changed. Use the new card if Codex replays this request.' : approval.state === 'uncertain' ? 'Waiting for Codex to confirm or replay this request.' : approval.state === 'submitted' ? 'Decision submitted; waiting for Codex.' : 'Resolved in Codex.'}**`);
  const title = approval.state === 'pending' ? (packet.method === 'item/tool/requestUserInput' ? 'Your input is needed' : plan ? 'Plan ready for review' : 'Approval needed')
    : approval.state === 'submitted' ? 'Response submitted' : approval.state === 'uncertain' ? 'Response unconfirmed' : approval.state === 'expired' ? 'Prompt expired' : 'Prompt resolved';
  const delivery = card(details.join('\n\n'), { title, subtitle: binding?.label ?? 'Codex',
    tone: approval.state === 'pending' ? 'warning' : approval.state === 'resolved' ? 'success' : 'neutral' }, 'approval.txt', buttons);
  // Approval details must describe the exact action, including executable, cwd,
  // file targets, and network scope. Reference hiding is for ordinary output.
  delivery.preserveReferences = true;
  delivery.approvalReview = { token: approval.token, state: review === 'ready' ? 'ready' : 'unavailable' };
  if (approval.state === 'pending' &&
      (delivery.file || reviewOptions(packet).some(o => !actions.some(a => a === o.action)))) {
    buttons.push({ id: 'dx:review:' + approval.token, label: 'Review privately', style: 'secondary' });
  }
  if (delivery.file && buttons.length && packet.method !== 'harness/permission') delivery.file.requiredForActions = true;
  return delivery;
}
