import { z } from 'zod';
import { checked } from './validation.js';

export const harnessId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
export const sessionMode = z.enum(['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions']);
export type SessionMode = z.infer<typeof sessionMode>;

export function requestedMode(name: string, harness: 'codex' | 'claudeSdk', allowBypass?: boolean): SessionMode {
  const mode = checked(sessionMode, name, 'Choose default, acceptEdits, plan, dontAsk or bypassPermissions.');
  if (mode === 'bypassPermissions' && !allowBypass) throw new Error(`Bypass permissions is off. Set "allowBypassPermissions": true under harnesses.${harness} to allow it.`);
  return mode;
}

const owner = z.string().regex(/^\d{17,20}$/);
const schema = z.strictObject({
  codex: z.strictObject({ enabled: z.boolean().optional(), autoContinueAtUsageLimit: z.boolean().optional(),
    allowBypassPermissions: z.literal(true).optional() }).optional(),
  claudeSdk: z.strictObject({ ownerUserId: owner, executable: z.string().startsWith('/').optional(),
    autoContinueAtUsageLimit: z.boolean().optional(),
    autoContinueAfterRestart: z.boolean().optional(),
    host: z.boolean().optional(),
    permissionMode: sessionMode.optional(),
    allowBypassPermissions: z.literal(true).optional(),
    allowedTools: z.array(z.string().trim().min(1).max(256)).max(100).optional() })
    .refine(c => c.permissionMode !== 'bypassPermissions' || c.allowBypassPermissions, 'permissionMode "bypassPermissions" requires "allowBypassPermissions": true.')
    .optional(),
});
export type HarnessConfig = z.infer<typeof schema>;
export type ClaudeSdkConfig = NonNullable<HarnessConfig['claudeSdk']>;

const removed: Record<string, string> = {
  claude: 'harnesses.claude (Claude Code Channels) was removed. Use harnesses.claudeSdk, which runs Claude Code sessions from the bridge.',
  extensions: 'harnesses.extensions (local adapter sockets) was removed. Codex and Claude Code are the supported harnesses.',
};

function rejectRemoved(value: unknown) {
  if (!value || typeof value !== 'object') return;
  for (const [key, message] of Object.entries(removed)) if (key in value) throw new Error(message);
}

function checkCodexDisabled(config: HarnessConfig, swarmNeedsCodex: boolean) {
  if (config.codex?.enabled !== false) return;
  if (!config.claudeSdk) throw new Error('Disabling Codex requires another session harness, such as harnesses.claudeSdk.');
  if (swarmNeedsCodex)
    {throw new Error('Disabling Codex with a swarm requires swarm.implementerProvider and swarm.reviewProvider to be "claude", so that no worker runs on Codex.');}
}

/** `swarmNeedsCodex` is true when a configured swarm runs any of its workers on Codex. */
export function readHarnessConfig(value: unknown, allowed: string[], swarmNeedsCodex: boolean): HarnessConfig | undefined {
  if (value === undefined) return undefined;
  rejectRemoved(value);
  const config = schema.parse(value);
  if (config.claudeSdk && !allowed.includes(config.claudeSdk.ownerUserId))
    {throw new Error('Each harness ownerUserId must be an allowed Discord user.');}
  checkCodexDisabled(config, swarmNeedsCodex);
  return config;
}
