import type { Approval } from './store.js';
import { approvalMenu, hasMenu, terminalInputReview, type ReviewOption } from './approvals.js';
import { fenced, previewNote, toolRequestDetails } from './tool-request.js';
import { card, inline } from './render.js';
import { storedApproval, type ApprovalQuestion, type ApprovalRequest, type Binding, type Button, type Delivery } from './types.js';

type Params = ApprovalRequest['params'];
type ClosedState = Exclude<Approval['state'], 'pending'>;
type Closing = { title: string; harness: string; codex: string };
type Review = ReturnType<typeof approvalMenu>;

const resolvedApproval = {
  submitted: { title: 'Response submitted', harness: 'Decision submitted.', codex: 'Decision submitted; waiting for Codex.' },
  uncertain: { title: 'Response unconfirmed', harness: 'Decision delivery is unconfirmed.', codex: 'Waiting for Codex to confirm or replay this request.' },
  expired: { title: 'Prompt expired', harness: 'This request is closed.', codex: 'Connection changed. Use the new card if Codex replays this request.' },
  resolved: { title: 'Prompt resolved', harness: 'This request is closed.', codex: 'This request is closed.' },
} satisfies Record<ClosedState, Closing>;

const buttonStyles = new Map<string, Button['style']>([['accept', 'success'], ['cancel', 'secondary'], ['decline', 'danger']]);

function promptButtons(token: string, {action,label}: ReviewOption, questions?: ApprovalQuestion[] | null): Button[] {
  const id = 'dx:' + token + ':' + action;
  if (action === 'answer') {
    if (questions && hasMenu(questions)) {return [
      { id: 'dx:choose:' + token, label: 'Choose', style: 'primary' },
      { id, label: 'Type answer', style: 'secondary' }
    ];}
    return [{ id, label: 'Answer', style: 'primary' }];
  }
  return [{ id, label, style: buttonStyles.get(action) ?? 'primary' }];
}

const jsonDetails = [
  ['networkApprovalContext', 'Network access'], ['additionalPermissions', 'Additional permissions'], ['permissions', 'Requested permissions'],
] as const;

function commandDetail(p: Params, stdin: boolean): string {
  if (!p.command) return '';
  return stdin ? terminalInputReview(p.command) : `\`\`\`sh\n${p.command}\n\`\`\``;
}

function requestDetails(packet: ApprovalRequest): string[] {
  const p = packet.params;
  const stdin = packet.method === 'item/commandExecution/requestApproval' && p.kind === 'writeStdin';
  const cwd = p.cwd ? `**${stdin ? 'Terminal launch directory' : 'Working directory'}**\n\`${p.cwd}\`` : '';
  const json = jsonDetails.map(([key, title]) => p[key] ? `**${title}**\n${JSON.stringify(p[key])}` : '');
  return [p.reason, commandDetail(p, stdin), cwd, ...json].filter(Boolean);
}

function permissionDetails(approval: Approval, p: Params, binding?: Binding): string[] {
  const { tool, description, preview } = p.request;
  const details = [...toolRequestDetails({ tool, description, preview }, binding?.cwd)];
  if (approval.state !== 'pending') return details;
  const note = previewNote(preview);
  if (note) details.push(note);
  if (typeof p.sessionRule === 'string' && p.sessionRule) {
    details.push('Approve for this session also allows, for the rest of this session and after a restart: ' + inline(p.sessionRule));
  }
  return details;
}

function planDetails(approval: Approval, p: Params): string[] {
  const plan = typeof p.plan === 'string' && p.plan.trim() ? p.plan.trim() : 'The plan text is missing, so only Keep planning is offered.';
  if (approval.state !== 'pending') return [plan];
  return [plan, '-# ' + (typeof p.approveNote === 'string' ? p.approveNote : 'Approving lets Claude leave plan mode and start. Auto-accept also lets it edit files without asking.')];
}

type MethodDetails = (approval: Approval, p: Params, binding?: Binding) => string[];
const methodDetails = new Map<string, MethodDetails>([
  ['harness/permission', permissionDetails],
  ['harness/plan', planDetails],
  ['item/fileChange/requestApproval', (_, p) => [p.discordexDiff ? fenced('diff', p.discordexDiff) : 'Waiting for the proposed diff.']],
]);

function questionDetails(p: Params): string[] {
  if (!p.questions || p.questions.some(q => q.isSecret)) return [];
  return p.questions.map(q => `**${q.question}**\n${(q.options ?? []).map(o => '- **' + o.label + '**' + (o.description ? ' — ' + o.description : '')).join('\n')}`);
}

function approvalDetails(approval: Approval, packet: ApprovalRequest, binding?: Binding): string[] {
  const p = packet.params;
  const details = [...requestDetails(packet), ...methodDetails.get(packet.method)?.(approval, p, binding) ?? []];
  if (p.grantRoot) details.push('**Requested write root**\n' + p.grantRoot);
  details.push(...questionDetails(p));
  if (packet.method === 'mcpServer/elicitation/request') details.push('Input requested by ' + inline(p.serverName || 'MCP server') + '. Open the private review for details.');
  return details;
}

function statusDetail(closed: Closing | undefined, review: Review, offered: boolean, binding?: Binding): string | undefined {
  if (closed) return binding?.harness || !review.needsReceipt ? closed.harness : closed.codex;
  if (offered) return undefined;
  return review.state === 'loading'
    ? 'Waiting for the review details from Codex. Controls will appear when the details are available.'
    : 'Open the private review to respond.';
}

const methodTitles = new Map([['item/tool/requestUserInput', 'Your input is needed'], ['harness/plan', 'Plan ready for review']]);
const tones = new Map<Approval['state'], NonNullable<Delivery['card']>['tone']>([['pending', 'warning'], ['resolved', 'success']]);

function privateReviewOffered(approval: Approval, delivery: Delivery, review: Review, actions: ReviewOption[]): boolean {
  return approval.state === 'pending' && (Boolean(delivery.file) || review.choices.some(o => !actions.some(a => a.action === o.action)));
}

function approvalCard(approval: Approval, packet: ApprovalRequest, review: Review, binding?: Binding) {
  const closed = approval.state === 'pending' ? undefined : resolvedApproval[approval.state];
  const actions = closed ? [] : review.card;
  const buttons = actions.flatMap(o => promptButtons(approval.token, o, packet.params.questions));
  const status = statusDetail(closed, review, actions.length > 0, binding);
  const details = [...approvalDetails(approval, packet, binding), ...status === undefined ? [] : [status]];
  const title = closed?.title ?? methodTitles.get(packet.method) ?? 'Approval needed';
  const delivery = card(details.join('\n\n'), { title, subtitle: binding?.label ?? 'Codex',
    tone: tones.get(approval.state) ?? 'neutral' }, 'approval.txt', buttons);
  return { delivery, actions, buttons };
}

export function approvalDelivery(approval: Approval, binding?: Binding): Delivery {
  const packet = storedApproval(approval);
  const review = approvalMenu(packet);
  const { delivery, actions, buttons } = approvalCard(approval, packet, review, binding);
  // An approval card shows the exact action: executable, cwd, file targets and network scope.
  // Reference hiding is for ordinary output.
  delivery.preserveReferences = true;
  delivery.approvalReview = { token: approval.token, state: review.state === 'ready' ? 'ready' : 'unavailable' };
  if (privateReviewOffered(approval, delivery, review, actions)) {
    buttons.push({ id: 'dx:review:' + approval.token, label: 'Review privately', style: 'secondary' });
  }
  if (delivery.file && buttons.length && packet.method !== 'harness/permission') delivery.file.requiredForActions = true;
  return delivery;
}
