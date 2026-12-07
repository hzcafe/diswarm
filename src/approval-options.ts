import type { Packet } from './types.js';
import { approvalActions, approvalDetails } from './approvals.js';

export interface ReviewOption { action: string; label: string; result?: unknown }
const option = (action: string, label: string, result?: unknown): ReviewOption => ({ action, label, result });
const ordinaryDecisions: Record<string, string> = {
  accept: 'Approve once', acceptForSession: 'Approve for this session', decline: 'Decline', cancel: 'Cancel turn',
};
const planDecisions: Record<string, string> = {
  accept: 'Approve plan', acceptEdits: 'Approve and auto-accept edits', decline: 'Keep planning',
};
const formModes = ['form', 'openai/form', 'openaiForm'];

export function reviewOptions(packet: Packet): ReviewOption[] {
  const p = packet.params!;
  switch (packet.method) {
    case 'harness/permission':
      return approvalActions(packet).map(action => option(action, ordinaryDecisions[action]!));
    case 'harness/plan':
      return approvalActions(packet).map(action => option(action, planDecisions[action]!));
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval': {
      const ready = approvalDetails(packet) === 'ready';
      const defaults = packet.method === 'item/fileChange/requestApproval' ? ['accept', 'acceptForSession', 'decline', 'cancel'] : ['accept', 'decline', 'cancel'];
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
      return offered.length ? offered : [p.turnId ? option('interrupt', 'Stop this turn') : option('unsupported', 'Reject unsupported request')];
    }
    case 'item/permissions/requestApproval': {
      const permissions = p.permissions && Object.fromEntries(Object.entries(p.permissions).filter(([, value]) => value != null));
      return [...(permissions ? [option('accept', 'Allow for this turn', { permissions, scope: 'turn' }),
        option('acceptForSession', 'Allow for this session', { permissions, scope: 'session' })] : []),
        option('decline', 'Deny', { permissions: {}, scope: 'turn' })];
    }
    case 'execCommandApproval':
    case 'applyPatchApproval': {
      const ready = packet.method === 'execCommandApproval' ? Array.isArray(p.command) && p.command.length > 0 : Object.keys(p.fileChanges ?? {}).length > 0;
      return [...(ready ? [option('accept', 'Approve once', { decision: 'approved' }),
        option('acceptForSession', 'Approve for this session', { decision: 'approved_for_session' })] : []),
        option('decline', 'Decline', { decision: { denied: { rejection: 'Declined by the Discord approver' } } }),
        option('cancel', 'Cancel turn', { decision: 'abort' })];
    }
    case 'mcpServer/elicitation/request': {
      const result = (action: string) => ({ action, content: null, _meta: null });
      const accept = formModes.includes(p.mode) && p.requestedSchema?.type === 'object' ? [option('form', 'Fill in the form')]
        : p.mode === 'url' && safeElicitationUrl(p.url) ? [option('accept', 'Confirm external step', result('accept'))] : [];
      return [...accept, option('decline', 'Decline request', result('decline')), option('cancel', 'Cancel request', result('cancel'))];
    }
    case 'item/tool/requestUserInput':
      return [...(p.questions?.length ? [option('answer', 'Answer privately')] : []), option('skip', 'Skip these questions', { answers: {} })];
    default: return [option('unsupported', 'Reject unsupported request'), ...(p.turnId ? [option('interrupt', 'Stop this turn')] : [])];
  }
}

export function safeElicitationUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {}
}

export function approvalReviewText(packet: Packet): string {
  const p = packet.params!;
  let details = p;
  if (packet.method === 'mcpServer/elicitation/request') {
    details = { server: p.serverName, mode: p.mode, message: p.message ?? p.description, title: p.title,
      schema: p.requestedSchema, url: safeElicitationUrl(p.url) };
  }
  // Keep the exact callback, including whitespace and control characters, reviewable as inert text.
  return packet.method + '\n' + JSON.stringify(details, null, 2).replace(/[`\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g,
    ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

export async function reviewedResponse(packet: Packet, action: string, answers?: Record<string, string>): Promise<unknown> {
  const choice = reviewOptions(packet).find(o => o.action === action);
  if (!choice) throw Error('Codex does not offer that decision for this request.');
  if (choice.result !== undefined) return choice.result;
  if (action === 'answer') {
    const fields = packet.params!.questions.map((q: {id: string}) => {
      if (!Object.hasOwn(answers ?? {}, q.id) || !answers![q.id]?.trim()) throw Error('Every question needs an answer.');
      return [q.id, { answers: [answers![q.id]] }];
    });
    return { answers: Object.fromEntries(fields) };
  }
  let content;
  try { content = JSON.parse(answers?.form ?? ''); } catch { throw Error('Enter a JSON object for the form.'); }
  if (!content || typeof content !== 'object' || Array.isArray(content)) throw Error('Enter a JSON object for the form.');
  const { AjvJsonSchemaValidator } = await import('@modelcontextprotocol/sdk/validation/ajv');
  const valid = new AjvJsonSchemaValidator().getValidator(packet.params!.requestedSchema)(content);
  if (!valid.valid) throw Error('The entry does not match the requested form fields. Review their types and required values.');
  return { action: 'accept', content, _meta: null };
}
