import { z } from 'zod';

export const harnessId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const owner = z.string().regex(/^\d{17,20}$/);
const extension = z.strictObject({
  id: harnessId, name: z.string().trim().min(1).max(64), ownerUserId: owner,
  images: z.boolean(), permissions: z.boolean(), usage: z.boolean().optional(),
});
const schema = z.strictObject({
  codex: z.strictObject({ enabled: z.boolean() }).optional(),
  claude: z.strictObject({ ownerUserId: owner }).optional(),
  extensions: z.array(extension).optional(),
  claudeSdk: z.strictObject({ ownerUserId: owner, executable: z.string().startsWith('/').optional(),
    permissionMode: z.enum(['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions']).optional(),
    allowBypassPermissions: z.literal(true).optional(),
    allowedTools: z.array(z.string().trim().min(1).max(256)).max(100).optional() })
    .refine(c => c.permissionMode !== 'bypassPermissions' || c.allowBypassPermissions, 'permissionMode "bypassPermissions" requires "allowBypassPermissions": true.')
    .optional(),
});
export type HarnessConfig = z.infer<typeof schema>;
export const claudeHarness = { id: 'claude', name: 'Claude Code', images: true, permissions: true, usage: true };

export function configuredHarnesses(config?: HarnessConfig) {
  return [...(config?.claude ? [{ ...claudeHarness, ...config.claude }] : []), ...config?.extensions ?? []];
}

export function readHarnessConfig(value: unknown, allowed: string[], swarm: boolean): HarnessConfig | undefined {
  if (value === undefined) return;
  const config = schema.parse(value);
  const names = new Set(['codex', 'claude']);
  for (const ext of config.extensions ?? []) {
    if (names.has(ext.id)) throw Error('Each extension needs a unique, unreserved harness ID.');
    names.add(ext.id);
  }
  const configured = configuredHarnesses(config);
  if ([...configured, ...config.claudeSdk ? [config.claudeSdk] : []].some(h => !allowed.includes(h.ownerUserId)))
    throw Error('Each harness ownerUserId must be an allowed Discord user.');
  if (config.codex?.enabled === false && ((!configured.length && !config.claudeSdk) || swarm))
    throw Error('Disabling Codex requires another session harness and no Codex swarm launcher.');
  return config;
}
