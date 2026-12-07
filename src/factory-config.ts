import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';

export interface FactoryRepo {
  repository: string;
  repositoryId: number;
  installationId: number;
  webhookSecretFile: string;
  triageCheckout?: { repository: string; revision: string };
  replyApp?: { appId: number; botUserId: number; privateKeyFile: string };
}
export interface FactoryConfig {
  port: number;
  repositories: FactoryRepo[];
}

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
export function factoryConfig(
  input: FactoryConfig | undefined,
  forum?: string,
  operators?: string[]
): FactoryConfig | undefined {
  if (input === undefined) return;
  if (
    !input ||
    !forum ||
    !operators?.length ||
    !Number.isInteger(input.port) ||
    input.port < 0 ||
    input.port > 65535 ||
    !Array.isArray(input.repositories)
  )
    throw Error('Factory requires a task forum, Board operators, a loopback port and registered repositories.');
  const names = new Set<string>(),
    ids = new Set<number>();
  const repositories = input.repositories.map((r) => {
    const name = factoryRepoName(r?.repository);
    if (
      !name ||
      !Number.isSafeInteger(r.repositoryId) ||
      r.repositoryId <= 0 ||
      !Number.isSafeInteger(r.installationId) ||
      r.installationId <= 0 ||
      typeof r.webhookSecretFile !== 'string' ||
      !isAbsolute(r.webhookSecretFile) ||
      r.webhookSecretFile.includes('\0') ||
      ids.has(r.repositoryId) ||
      names.has(name)
    )
      throw Error(
        'Configure unique Factory repository names and IDs, positive installation IDs and absolute webhook secret paths.'
      );
    names.add(name);
    ids.add(r.repositoryId);
    const app = r.replyApp;
    const checkout = r.triageCheckout;
    if (checkout !== undefined && (!checkout || typeof checkout.repository !== 'string' ||
        !isAbsolute(checkout.repository) || checkout.repository.includes('\0') ||
        typeof checkout.revision !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(checkout.revision)))
      throw Error('Factory issue triage requires an absolute checkout path and a full Git commit ID.');
    if (app !== undefined && (!app || !Number.isSafeInteger(app.appId) || app.appId < 1 ||
        !Number.isSafeInteger(app.botUserId) || app.botUserId < 1 ||
        typeof app.privateKeyFile !== 'string' || !isAbsolute(app.privateKeyFile) ||
        app.privateKeyFile.includes('\0') || app.privateKeyFile === r.webhookSecretFile))
      throw Error('Factory replies need numeric GitHub App and bot IDs and a separate absolute signing key path.');
    return {
      repository: name,
      repositoryId: r.repositoryId,
      installationId: r.installationId,
      webhookSecretFile: r.webhookSecretFile,
      ...(checkout && { triageCheckout: { repository: checkout.repository, revision: checkout.revision } }),
      ...(app && { replyApp: { appId: app.appId, botUserId: app.botUserId, privateKeyFile: app.privateKeyFile } })
    };
  });
  return { port: input.port, repositories };
}
export function factoryRegistration(repo: FactoryRepo) {
  return createHash('sha256')
    .update(JSON.stringify([repo.repository, repo.repositoryId, repo.installationId, repo.webhookSecretFile]))
    .digest('hex');
}
