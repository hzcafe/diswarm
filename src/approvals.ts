import type { Approval } from './store.js';
import type { Delivery, Item, Packet } from './types.js';

export type ApprovalAction = 'accept' | 'acceptForSession' | 'acceptEdits' | 'decline' | 'cancel' | 'answer';

export function approvalDetails(packet: Packet): 'ready' | 'loading' | 'unsupported' {
  const p = packet.params ?? {};
  switch (packet.method) {
    case 'harness/permission': return p.request?.preview?.trim() ? 'ready' : 'unsupported';
    case 'harness/plan': return typeof p.plan === 'string' && p.plan.trim() ? 'ready' : 'unsupported';
    case 'item/commandExecution/requestApproval':
      if (p.kind && !['command', 'humanCommand', 'writeStdin'].includes(p.kind)) return 'unsupported';
      return typeof p.command === 'string' && p.command.trim() ? 'ready' : 'loading';
    case 'item/fileChange/requestApproval': return p.discordexDiff ? 'ready' : 'loading';
    case 'item/permissions/requestApproval': return p.permissions ? 'ready' : 'loading';
    case 'item/tool/requestUserInput':
      return p.questions?.length > 0 && p.questions.length <= 5 && !p.questions.some((q: any) => q.isSecret) ? 'ready' : 'unsupported';
    default: return 'unsupported';
  }
}

/** JSON escaping distinguishes actual keystrokes from literal text such as backslash-f. */
export function terminalInputReview(command: string): string {
  const quoted = JSON.stringify(command).replace(/[`\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g,
    c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  const controls = [...new Set([...command].filter(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127))];
  const keys = controls.map(c => c === '\x7f' ? 'DEL' : 'Ctrl+' + String.fromCharCode(c.charCodeAt(0) + 64));
  return ['**Input to the running terminal**', '```json\n' + quoted + '\n```',
    keys.length ? 'Control keys in this input · ' + keys.join(', ') : ''].filter(Boolean).join('\n');
}

/** Fill missing review details; never replace an action already shown to an approver. */
export function enrichApproval(packet: Packet, item?: Item): Packet {
  const next = structuredClone(packet);
  const p = next.params!;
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

// The subset of daemon decisions that Discord can safely collect and submit.
export function approvalActions(packet: Packet): ApprovalAction[] {
  // A harness may offer Claude's own session rule suggestion as "Approve for this session".
  if (packet.method === 'harness/permission') return packet.params?.suggestions?.length ? ['accept', 'acceptForSession', 'decline'] : ['accept', 'decline'];
  // Auto-accept is a Claude mode. A plan from a harness without it offers approve and keep planning only.
  if (packet.method === 'harness/plan') return approvalDetails(packet) !== 'ready' ? ['decline'] : packet.params?.autoAccept === false ? ['accept', 'decline'] : ['accept', 'acceptEdits', 'decline'];
  if (approvalDetails(packet) !== 'ready') return [];
  const p = packet.params!;
  switch (packet.method) {
    case 'item/tool/requestUserInput':
      return p.questions?.length <= 5 && !p.questions.some((q: any) => q.isSecret) ? ['answer'] : [];
    case 'item/permissions/requestApproval':
      return ['accept', 'decline'];
    case 'item/fileChange/requestApproval':
      if (!p.discordexDiff) return [];
      // File and command approvals share the same one-time decisions.
    case 'item/commandExecution/requestApproval': {
      const available = p.availableDecisions ?? ['accept', 'decline', 'cancel'];
      return (['accept', 'decline', 'cancel'] as const).filter(action => available.includes(action));
    }
    default: return [];
  }
}

/** Both rendered controls and click handling use this eligibility rule. */
export function approvalControls(approval: Approval, delivery = approval.reviewDelivery ?? 'pending'): ApprovalAction[] {
  if (approval.state !== 'pending') return [];
  const packet: Packet = JSON.parse(approval.packet);
  return delivery === 'ready' || packet.method === 'harness/permission' || packet.method === 'harness/plan' ? approvalActions(packet) : [];
}

/** Losing a required review file is an explicit delivery outcome, not a formatting choice. */
export function unavailableReview(delivery: Delivery): Delivery {
  const privateReview = delivery.buttons?.find(b => b.id.startsWith('dx:review:'));
  return { ...delivery, buttons: privateReview ? [privateReview] : undefined,
    approvalReview: delivery.approvalReview && { ...delivery.approvalReview, state: 'unavailable' } };
}
