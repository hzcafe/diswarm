import { z } from 'zod';
import { reviewJson } from './approvals.js';

export interface CodexPermissions {
  approvalPolicy?: unknown;
  approvalsReviewer?: unknown;
  collaborationMode?: { mode?: unknown } | null;
  sandbox?: unknown;
  activePermissionProfile?: { id?: string } | null;
}

const granular = z.object({
  sandbox_approval: z.boolean(), rules: z.boolean(), skill_approval: z.boolean(),
  request_permissions: z.boolean(), mcp_elicitations: z.boolean()
});
const sandbox = z.object({
  type: z.enum(['dangerFullAccess', 'readOnly', 'workspaceWrite', 'externalSandbox']),
  networkAccess: z.union([z.boolean(), z.enum(['enabled', 'restricted'])]).optional()
});

function label(value: unknown, names: string[]) {
  return typeof value === 'string' && names.includes(value) ? '`' + value + '`' : 'unreported';
}

function policy(value: unknown) {
  const detail = z.object({ granular }).safeParse(value).data;
  if (!detail) return label(value, ['untrusted', 'on-request', 'never']);
  return '`granular`\n' + Object.entries(detail.granular).map(([key, enabled]) =>
    '• ' + key.replaceAll('_', ' ') + ' · ' + (enabled ? 'enabled' : 'disabled')).join('\n');
}

export function codexPermissions(settings: CodexPermissions) {
  const box = sandbox.safeParse(settings.sandbox).data;
  const network = box?.networkAccess;
  const profile = settings.activePermissionProfile?.id;
  return [
    '**Codex**',
    'Policy · ' + policy(settings.approvalPolicy),
    'Reviewer · ' + label(settings.approvalsReviewer, ['user', 'auto_review', 'guardian_subagent']),
    'Sandbox · ' + (box ? '`' + box.type + '`' : 'unreported'),
    network !== undefined && 'Network · ' + (typeof network === 'boolean' ? network ? 'enabled' : 'disabled' : network),
    profile && 'Profile · `' + reviewJson(profile) + '`',
    'Collaboration · ' + label(settings.collaborationMode?.mode, ['default', 'plan'])
  ].filter(Boolean).join('\n');
}

export function grantNotice(host: string[], session: string[]) {
  const rules = [...host, ...session];
  if (rules.some(rule => ['Bash', 'Bash(*)', 'Bash(:*)'].includes(rule)))
    {return '**All Bash commands** are on the allowlist and may run without a prompt.';}
  return rules.length ? 'Preapproved tools may run without a prompt.' : '';
}

function ruleList(title: string, values: string[]) {
  return title + ' · ' + (values.length ? values.map(value => '`' + reviewJson(value) + '`').join(' ') : 'none');
}

export function claudePermissions(mode: string, running: boolean, host: string[], grants: { tools: string[]; directories: string[] }) {
  return [
    '**Claude Code** · ' + (running ? 'Last known mode' : 'Next start') + ' · ' + mode,
    grantNotice(host, grants.tools),
    ruleList('Host rules', host),
    ruleList('Session rules', grants.tools),
    'Extra directories · ' + grants.directories.length,
    '-# Diswarm settings only. Claude user, project and local settings also apply.'
  ].filter(Boolean).join('\n');
}
