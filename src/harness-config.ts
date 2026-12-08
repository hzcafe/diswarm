import { z } from 'zod';

export const harnessId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const owner = z.string().regex(/^\d{17,20}$/);
const schema = z.strictObject({
  codex: z.strictObject({ enabled: z.boolean().optional(), autoContinueAtUsageLimit: z.boolean().optional(),
    allowBypassPermissions: z.literal(true).optional() }).optional(),
  claudeSdk: z.strictObject({ ownerUserId: owner, executable: z.string().startsWith('/').optional(),
    autoContinueAtUsageLimit: z.boolean().optional(),
    autoContinueAfterRestart: z.boolean().optional(),
    permissionMode: z.enum(['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions']).optional(),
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

/** `swarmNeedsCodex` is true when a configured swarm runs any of its workers on Codex. */
export function readHarnessConfig(value: unknown, allowed: string[], swarmNeedsCodex: boolean): HarnessConfig | undefined {
  if (value === undefined) return;
  if (value && typeof value === 'object') for (const key of Object.keys(removed)) if (key in value) throw Error(removed[key]);
  const config = schema.parse(value);
  if (config.claudeSdk && !allowed.includes(config.claudeSdk.ownerUserId))
    throw Error('Each harness ownerUserId must be an allowed Discord user.');
  if (config.codex?.enabled === false && !config.claudeSdk) throw Error('Disabling Codex requires another session harness, such as harnesses.claudeSdk.');
  if (config.codex?.enabled === false && swarmNeedsCodex)
    throw Error('Disabling Codex with a swarm requires swarm.implementerProvider and swarm.reviewProvider to be "claude", so that no worker runs on Codex.');
  return config;
}
