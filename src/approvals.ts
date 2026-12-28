import type { ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import type { Approval } from './store.js';
import type { ApprovalResponse } from './session-harness.js';
import type { ApprovalQuestion, ApprovalRequest, Delivery, Item } from './types.js';

const cardActions = ['accept', 'acceptForSession', 'acceptEdits', 'decline', 'cancel', 'answer'] as const;

type Prompt = Pick<ApprovalRequest, 'method' | 'params'>;

export function reviewJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(/[`\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g,
    c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

/** JSON escaping distinguishes actual keystrokes from literal text such as backslash-f. */
export function terminalInputReview(command: string): string {
  const controls = [...new Set(Array.from(command).filter(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127))];
  const keys = controls.map(c => c === '\x7f' ? 'DEL' : 'Ctrl+' + String.fromCharCode(c.charCodeAt(0) + 64));
  return ['**Input to the running terminal**', '```json\n' + reviewJson(command) + '\n```',
    keys.length ? 'Control keys in this input · ' + keys.join(', ') : ''].filter(Boolean).join('\n');
}

/** Fill the review details a request arrived without. */
export function enrichApproval(packet: ApprovalRequest, item?: Item): ApprovalRequest {
  const next = structuredClone(packet);
  const p = next.params;
  const command = commandItem(next, item);
  if (command) {
    p.command ??= command.command;
    p.cwd ??= command.cwd;
  }
  const diff = fileChangeDiff(next, item);
  if (diff !== undefined) p.discordexDiff ??= diff;
  return next;
}

function commandItem(packet: ApprovalRequest, item?: Item) {
  const p = packet.params;
  if (packet.method !== 'item/commandExecution/requestApproval' || item?.type !== 'commandExecution') return undefined;
  return p.approvalId == null && (!p.kind || ['command', 'humanCommand'].includes(p.kind)) ? item : undefined;
}

function fileChangeDiff(packet: ApprovalRequest, item?: Item): string | undefined {
  if (packet.method !== 'item/fileChange/requestApproval' || item?.type !== 'fileChange') return undefined;
  if (!item.changes?.length || !item.changes.every(c => typeof c.diff === 'string')) return undefined;
  return item.changes.map(c => `${c.path}\n${c.diff}`).join('\n');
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
function decisionLabel(labels: Record<string, string>, action: string): string {
  const label = labels[action];
  if (label === undefined) throw new Error(`No label for the decision ${action}`);
  return label;
}
const elicitationResult = (action: string) => ({ action, content: null, _meta: null });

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
const interrupt = option('interrupt', 'Stop this turn');
const unsupported = option('unsupported', 'Reject unsupported request');
function ordinaryOption(p: Prompt['params'], decision: string, ready: boolean): ReviewOption[] {
  const label = ordinaryDecisions[decision];
  if (label === undefined || (!ready && decision !== 'decline' && decision !== 'cancel')) return [];
  return [option(decision, p.kind === 'writeStdin' && decision === 'accept' ? 'Send input once' : label, { decision })];
}
function ruleLabel(decision: object): string | undefined {
  if ('acceptWithExecpolicyAmendment' in decision) return 'Approve and save command rule';
  return 'applyNetworkPolicyAmendment' in decision ? 'Apply network rule' : undefined;
}
function executionOption(p: Prompt['params'], ready: boolean, decision: unknown, i: number): ReviewOption[] {
  if (p.kind === 'humanCommand' && !['accept', 'decline', 'cancel'].some(oneTime => decision === oneTime)) return [];
  if (typeof decision === 'string' && Object.hasOwn(ordinaryDecisions, decision)) return ordinaryOption(p, decision, ready);
  if (!ready || !decision || typeof decision !== 'object') return [];
  const label = ruleLabel(decision);
  return label ? [option('rule-' + i, label + ' (option ' + (i + 1) + ')', { decision })] : [];
}
function execution(p: Prompt['params'], state: ReviewState, defaults: string[]) {
  const choices: unknown[] = p.availableDecisions ?? defaults;
  const offered = choices.flatMap((decision, i) => executionOption(p, state === 'ready', decision, i));
  return menu(state, offered.length ? offered : [p.turnId ? interrupt : unsupported]);
}
function legacy(ready: boolean) {
  return menu('unsupported', [...(ready ? [option('accept', 'Approve once', { decision: 'approved' }),
    option('acceptForSession', 'Approve for this session', { decision: 'approved_for_session' })] : []),
    option('decline', 'Decline', { decision: { denied: { rejection: 'Declined by the Discord approver' } } }),
    option('cancel', 'Cancel turn', { decision: 'abort' })]);
}
const handlers = new Map(Object.entries({
  'harness/permission': p => menu(p.request?.preview?.trim() ? 'ready' : 'unsupported',
    // Cancel also ends the turn, as on a Codex command request.
    [...(p.suggestions?.length ? ['accept', 'acceptForSession', 'decline'] : ['accept', 'decline']), ...(p.cancellable ? ['cancel'] : [])]
      .map(action => option(action, decisionLabel(ordinaryDecisions, action))), 'permission'),
  'harness/plan': p => {
    const ready = typeof p.plan === 'string' && !!p.plan.trim();
    // Codex already edits inside its sandbox without asking, so its plan has one way to approve.
    return menu(ready ? 'ready' : 'unsupported', (!ready ? ['decline'] : p.autoAccept === false ? ['accept', 'decline'] : ['accept', 'acceptEdits', 'decline'])
      .map(action => option(action, decisionLabel(planDecisions, action))), 'plan');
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
    const accept = formModes.includes(p.mode) && p.requestedSchema?.type === 'object' ? [option('form', 'Fill in the form')]
      : p.mode === 'url' && safeElicitationUrl(p.url) ? [option('accept', 'Confirm external step', elicitationResult('accept'))] : [];
    return menu('unsupported', [...accept, option('decline', 'Decline request', elicitationResult('decline')),
      option('cancel', 'Cancel request', elicitationResult('cancel'))]);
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
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {}
  return undefined;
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
  if (!publicCard && privateReview !== approval.packet) throw new Error('The request changed. Open a fresh review.');
  const choice = (publicCard ? review.card : review.choices).find(o => o.action === action);
  if (!choice) throw new Error(publicCard ? 'This decision is not offered for this request' : 'That decision is not offered for this request.');
  if (publicCard && (approval.state !== 'pending' || (review.needsReceipt && approval.reviewDelivery !== 'ready')))
    {throw new Error('The full review has not been delivered here. Open the private review on the prompt card.');}
  return choice;
}

export function menuOptions({ options }: ApprovalQuestion) {
  if (!options?.length || options.length > 25) return undefined;
  const labels = options.map(o => o.label.trim());
  if (labels.includes('') || options.some(o => o.label.length > 100 || !o.label.isWellFormed()) || new Set(labels).size !== labels.length) return undefined;
  return options;
}

export function hasMenu(questions: ApprovalQuestion[]) {
  return new Set(questions.map(q => q.id)).size === questions.length && questions.some(menuOptions);
}

// Typed numbers and commas are shortcuts in Claude Code. A menu selection identifies an exact option.
export function selectedLabels(q: Pick<ApprovalQuestion, 'options' | 'multiSelect'>, indexes: number[]) {
  const options = q.options;
  if (!options || !indexes.length || (!q.multiSelect && indexes.length > 1) || new Set(indexes).size !== indexes.length)
    {throw new Error('Choose the requested number of distinct options.');}
  return indexes.map(index => {
    const selected = options[index];
    if (!Number.isInteger(index) || !selected?.label.trim()) throw new Error('Choose an option from this question.');
    return selected.label;
  });
}

export async function reviewedResponse(packet: ApprovalRequest, choice: ReviewOption, answers: ApprovalResponse['answers'] = {}): Promise<unknown> {
  if (choice.result !== undefined) return choice.result;
  if (choice.action === 'answer') {
    const { questions } = packet.params;
    if (!questions) throw new Error('This request has no questions to answer.');
    const fields = questions.map(q => {
      const value = Object.hasOwn(answers, q.id) ? answers[q.id] : undefined;
      if (Array.isArray(value)) return [q.id, { answers: selectedLabels(q, value) }];
      if (!value?.trim()) throw new Error('Every question needs an answer.');
      return [q.id, { answers: [value] }];
    });
    return { answers: Object.fromEntries(fields) };
  }
  return { action: 'accept', content: await elicitationForm(packet.params.requestedSchema, answers.form), _meta: null };
}

export async function elicitationForm(schema: Record<string, unknown>, text?: string | number[]) {
  let content: unknown;
  try { content = JSON.parse(typeof text === 'string' ? text : ''); } catch { throw new Error('Enter a JSON object for the form.'); }
  if (!content || typeof content !== 'object' || Array.isArray(content)) throw new Error('Enter a JSON object for the form.');
  const { AjvJsonSchemaValidator } = await import('@modelcontextprotocol/sdk/validation/ajv');
  const valid = new AjvJsonSchemaValidator().getValidator<NonNullable<ElicitResult['content']>>(schema)(content);
  if (!valid.valid) throw new Error('The entry does not match the requested form fields. Review their types and required values.');
  return valid.data;
}
