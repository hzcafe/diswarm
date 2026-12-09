import { z } from 'zod';
import { sha256Json } from './digest.js';
import { isAbsolute } from 'node:path';

// Match canonical GitHub names and the common HTTPS and SSH forms accepted by the Factory launcher.
export function factoryRepoName(input: unknown) {
  if (typeof input !== 'string') return;
  const name = input
    .trim()
    .replace(/^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/|git@github\.com:)/i, '')
    .replace(/\/$/, '')
    .replace(/\.git$/i, '')
    .toLowerCase();
  if (/^[a-z\d][a-z\d-]{0,38}\/[a-z\d._-]{1,100}$/.test(name) && !/\/\.{1,2}$/.test(name)) return name;
}
const positiveId = z.int().positive();
const absoluteFile = z.string().refine(path => isAbsolute(path) && !path.includes('\0'));
const repository = z.object({
  repository: z.preprocess(factoryRepoName, z.string()),
  repositoryId: positiveId,
  installationId: positiveId,
  webhookSecretFile: absoluteFile,
  triageCheckout: z.object({ repository: absoluteFile, revision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/) }).optional(),
  replyApp: z.object({ appId: positiveId, botUserId: positiveId, privateKeyFile: absoluteFile }).optional()
}).refine(repo => repo.replyApp?.privateKeyFile !== repo.webhookSecretFile, { path: ['replyApp'] });
const registration = z.object({ port: z.int().min(0).max(65535), repositories: z.array(z.unknown()) });
export type FactoryRepo = z.output<typeof repository>;
export type FactoryConfig = { port: number; repositories: FactoryRepo[] };

export function factoryConfig(input: unknown, forum?: string, operators?: string[]): FactoryConfig | undefined {
  if (input === undefined) return;
  const parsed = registration.safeParse(input);
  if (!forum || !operators?.length || !parsed.success)
    throw Error('Factory requires a task forum, Board operators, a loopback port and registered repositories.');
  const names = new Set<string>(), ids = new Set<number>();
  const invalidRepo = 'Configure unique Factory repository names and IDs, positive installation IDs and absolute webhook secret paths.';
  const repositories = parsed.data.repositories.map(value => {
    const repo = repository.safeParse(value);
    if (!repo.success) {
      switch (repo.error.issues[0]?.path[0]) {
        case 'triageCheckout': throw Error('Factory issue triage requires an absolute checkout path and a full Git commit ID.');
        case 'replyApp': throw Error('Factory replies need numeric GitHub App and bot IDs and a separate absolute signing key path.');
        default: throw Error(invalidRepo);
      }
    }
    const { repository: name, repositoryId: id } = repo.data;
    if (names.has(name) || ids.has(id)) throw Error(invalidRepo);
    names.add(name);
    ids.add(id);
    return repo.data;
  });
  return { port: parsed.data.port, repositories };
}
export function factoryRegistration(repo: FactoryRepo) {
  return sha256Json([repo.repository, repo.repositoryId, repo.installationId, repo.webhookSecretFile]);
}
