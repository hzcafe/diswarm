import type { ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import type { Approval } from './store.js';
import type { ApprovalResponse } from './session-harness.js';
import type { ApprovalRequest, Delivery, Item } from './types.js';

const cardActions = ['accept', 'acceptForSession', 'acceptEdits', 'decline', 'cancel', 'answer'] as const;

type Prompt = Pick<ApprovalRequest, 'method' | 'params'>;

export function reviewJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(/[`\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g,
    c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

/** JSON escaping distinguishes actual keystrokes from literal text such as backslash-f. */
export function terminalInputReview(command: string): string {
  const controls = [...new Set([...command].filter(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127))];
  const keys = controls.map(c => c === '\x7f' ? 'DEL' : 'Ctrl+' + String.fromCharCode(c.charCodeAt(0) + 64));
  return ['**Input to the running terminal**', '```json\n' + reviewJson(command) + '\n```',
    keys.length ? 'Control keys in this input · ' + keys.join(', ') : ''].filter(Boolean).join('\n');
}

/** Fill missing review details; never replace an action already shown to an approver. */
export function enrichApproval(packet: ApprovalRequest, item?: Item): ApprovalRequest {
  const next = structuredClone(packet);
  const p = next.params;
  if (next.method === 'item/commandExecution/requestApproval' && item?.type === 'commandExecution'
    && p.approvalId == null && (!p.kind || ['command', 'humanCommand'].includes(p.kind))) {
    p.command ??= item.command;
    p.cwd ??= item.cwd;
  }
  if (next.method === 'item/fileChange/requestApproval' && item?.type === 'fileChange' && item.changes?.length
    && item.changes.every((c: any) => typeof c.diff === 'string')) {
    p.discordexDiff ??= item.changes.map((c: any) => `${c.path}\n${c.diff}`).join('\n');
  }
  return next;
}

/** Losing a required review file is an explicit delivery outcome, not a formatting choice. */
export function unavailableReview(delivery: Delivery): Delivery {
  const privateReview = delivery.buttons?.find(b => b.id.startsWith('dx:review:'));
  return { ...delivery, buttons: privateReview ? [privateReview] : undefined,
    approvalReview: delivery.approvalReview && { ...delivery.approvalReview, state: 'unavailable' } };
}

export interface ReviewOption { action: string; label: string; result?: unknown }
const option = (action: string, label: string, result?: unknown): ReviewOption => ({ action, label, result });
const ordinaryDecisions: Record<string, string> = {
  accept: 'Approve once', acceptForSession: 'Approve for this session', decline: 'Decline', cancel: 'Cancel turn',
};
const planDecisions: Record<string, string> = {
  accept: 'Approve plan', acceptEdits: 'Approve and auto-accept edits', decline: 'Keep planning',
};
const formModes = ['form', 'openai/form', 'openaiForm'];

type ReviewState = 'ready' | 'loading' | 'unsupported';
type CardPolicy = 'receipt' | 'permission' | 'plan';
function menu(state: ReviewState, choices: ReviewOption[], policy: CardPolicy = 'receipt') {
  const byAction = new Map(choices.map(choice => [choice.action, choice]));
  const card = state !== 'ready' && policy === 'receipt' ? [] : cardActions.flatMap(action => {
    const choice = byAction.get(action);
    return choice && (action !== 'acceptForSession' || policy === 'permission') ? [choice] : [];
  });
  return { state, choices, card, needsReceipt: policy === 'receipt' };
}
function execution(p: Prompt['params'], state: ReviewState, defaults: string[]) {
  const ready = state === 'ready';
  const choices: unknown[] = p.availableDecisions ?? defaults;
  const offered = choices.flatMap((decision, i) => {
    if (p.kind === 'humanCommand' && !['accept', 'decline', 'cancel'].some(oneTime => decision === oneTime)) return [];
    if (typeof decision === 'string' && Object.hasOwn(ordinaryDecisions, decision)) {
      if (!ready && decision !== 'decline' && decision !== 'cancel') return [];
      const label = p.kind === 'writeStdin' && decision === 'accept' ? 'Send input once' : ordinaryDecisions[decision]!;
      return [option(decision, label, { decision })];
    }
    if (!ready || !decision || typeof decision !== 'object') return [];
    const label = 'acceptWithExecpolicyAmendment' in decision ? 'Approve and save command rule'
      : 'applyNetworkPolicyAmendment' in decision ? 'Apply network rule' : undefined;
    return label ? [option('rule-' + i, label + ' (option ' + (i + 1) + ')', { decision })] : [];
  });
  return menu(state, offered.length ? offered : [p.turnId ? interrupt : unsupported]);
}
const interrupt = option('interrupt', 'Stop this turn');
const unsupported = option('unsupported', 'Reject unsupported request');
function legacy(ready: boolean) {
  return menu('unsupported', [...(ready ? [option('accept', 'Approve once', { decision: 'approved' }),
    option('acceptForSession', 'Approve for this session', { decision: 'approved_for_session' })] : []),
    option('decline', 'Decline', { decision: { denied: { rejection: 'Declined by the Discord approver' } } }),
    option('cancel', 'Cancel turn', { decision: 'abort' })]);
}
const handlers = new Map(Object.entries({
  'harness/permission': p => menu(p.request?.preview?.trim() ? 'ready' : 'unsupported',
    // A session's request can also end the turn, as a Codex command request can. A swarm worker's turn belongs to its run.
    [...(p.suggestions?.length ? ['accept', 'acceptForSession', 'decline'] : ['accept', 'decline']), ...(p.cancellable ? ['cancel'] : [])]
      .map(action => option(action, ordinaryDecisions[action]!)), 'permission'),
  'harness/plan': p => {
    const ready = typeof p.plan === 'string' && !!p.plan.trim();
    // Auto-accept is a Claude mode. A plan from a harness without it offers approve and keep planning only.
    return menu(ready ? 'ready' : 'unsupported', (!ready ? ['decline'] : p.autoAccept === false ? ['accept', 'decline'] : ['accept', 'acceptEdits', 'decline'])
      .map(action => option(action, planDecisions[action]!)), 'plan');
  },
  'item/commandExecution/requestApproval': p => execution(p,
    p.kind && !['command', 'humanCommand', 'writeStdin'].includes(p.kind) ? 'unsupported'
      : typeof p.command === 'string' && p.command.trim() ? 'ready' : 'loading', ['accept', 'decline', 'cancel']),
  'item/fileChange/requestApproval': p => execution(p, p.discordexDiff ? 'ready' : 'loading', ['accept', 'acceptForSession', 'decline', 'cancel']),
  'item/permissions/requestApproval': p => {
    const permissions = p.permissions && Object.fromEntries(Object.entries(p.permissions).filter(([, value]) => value != null));
    return menu(permissions ? 'ready' : 'loading', [...(permissions ? [option('accept', 'Allow for this turn', { permissions, scope: 'turn' }),
      option('acceptForSession', 'Allow for this session', { permissions, scope: 'session' })] : []),
      option('decline', 'Deny', { permissions: {}, scope: 'turn' })]);
  },
  execCommandApproval: p => legacy(Array.isArray(p.command) && p.command.length > 0),
  applyPatchApproval: p => legacy(Object.keys(p.fileChanges ?? {}).length > 0),
  'mcpServer/elicitation/request': p => {
    const result = (action: string) => ({ action, content: null, _meta: null });
    const accept = formModes.includes(p.mode) && p.requestedSchema?.type === 'object' ? [option('form', 'Fill in the form')]
      : p.mode === 'url' && safeElicitationUrl(p.url) ? [option('accept', 'Confirm external step', result('accept'))] : [];
    return menu('unsupported', [...accept, option('decline', 'Decline request', result('decline')), option('cancel', 'Cancel request', result('cancel'))]);
  },
  'item/tool/requestUserInput': p => menu(
    p.questions?.length && p.questions.length <= 5 && !p.questions.some(q => q.isSecret) ? 'ready' : 'unsupported',
    [...(p.questions?.length ? [option('answer', 'Answer privately')] : []), option('skip', 'Skip these questions', { answers: {} })]),
} satisfies Record<string, (params: Prompt['params']) => ReturnType<typeof menu>>));
export const approvalMethods = () => handlers.keys();
export function approvalMenu({ method, params }: Prompt) {
  return handlers.get(method)?.(params) ?? menu('unsupported', [unsupported, ...(params.turnId ? [interrupt] : [])]);
}

export function safeElicitationUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {}
}

export function approvalReviewText(packet: ApprovalRequest): string {
  const p = packet.params;
  let details = p;
  if (packet.method === 'mcpServer/elicitation/request') {
    details = { server: p.serverName, mode: p.mode, message: p.message ?? p.description, title: p.title,
      schema: p.requestedSchema, url: safeElicitationUrl(p.url) };
  }
  // Keep the exact callback, including whitespace and control characters, reviewable as inert text.
  return packet.method + '\n' + reviewJson(details);
}

export function offeredChoice(approval: Approval, packet: ApprovalRequest, { action, privateReview }: ApprovalResponse): ReviewOption {
  const review = approvalMenu(packet);
  const publicCard = privateReview === undefined;
  if (!publicCard && privateReview !== approval.packet) throw Error('The request changed. Open a fresh review.');
  const choice = (publicCard ? review.card : review.choices).find(o => o.action === action);
  if (!choice) throw Error(publicCard ? 'This decision is not offered for this request' : 'That decision is not offered for this request.');
  if (publicCard && (approval.state !== 'pending' || (review.needsReceipt && approval.reviewDelivery !== 'ready')))
    throw Error('The full review has not been delivered here. Open the private review on the prompt card.');
  return choice;
}

export async function reviewedResponse(packet: ApprovalRequest, choice: ReviewOption, answers: Record<string, string> = {}): Promise<unknown> {
  if (choice.result !== undefined) return choice.result;
  if (choice.action === 'answer') {
    const fields = packet.params.questions!.map(q => {
      if (!Object.hasOwn(answers, q.id) || !answers[q.id]?.trim()) throw Error('Every question needs an answer.');
      return [q.id, { answers: [answers[q.id]] }];
    });
    return { answers: Object.fromEntries(fields) };
  }
  return { action: 'accept', content: await elicitationForm(packet.params.requestedSchema, answers.form), _meta: null };
}

export async function elicitationForm(schema: Record<string, unknown>, text?: string) {
  let content: unknown;
  try { content = JSON.parse(text ?? ''); } catch { throw Error('Enter a JSON object for the form.'); }
  if (!content || typeof content !== 'object' || Array.isArray(content)) throw Error('Enter a JSON object for the form.');
  const { AjvJsonSchemaValidator } = await import('@modelcontextprotocol/sdk/validation/ajv');
  const valid = new AjvJsonSchemaValidator().getValidator<NonNullable<ElicitResult['content']>>(schema)(content);
  if (!valid.valid) throw Error('The entry does not match the requested form fields. Review their types and required values.');
  return valid.data;
}
