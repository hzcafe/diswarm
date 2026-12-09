import { createSign } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { PullRequestConfig } from './config.js';

export type GitHubAppTarget = Omit<PullRequestConfig, 'baseBranch'>;
export type GitHubHTTP = { request: (url: string, init: RequestInit) => Promise<Response> };
export type RepoIdentity = { id: number; full_name: string };
type PullRef = { ref: string; sha: string; repo: RepoIdentity | null };
export type GitHubPull = {
  id: number;
  number: number;
  state: string;
  body: string | null;
  user: { id: number } | null;
  head: PullRef;
  base: PullRef;
};
export type PullIdentity = { number: number; pullId: number };
export function matchesRepository(target: Pick<GitHubAppTarget, 'repository' | 'repositoryId'>, repo: RepoIdentity | null | undefined) {
  return repo?.id === target.repositoryId && repo.full_name.toLowerCase() === target.repository.toLowerCase();
}
export function matchesPublishedPull(target: GitHubAppTarget, p: GitHubPull, expected: PullIdentity) {
  return p.id === expected.pullId && p.number === expected.number && p.user?.id === target.botUserId &&
    matchesRepository(target, p.base.repo) &&
    (p.state === 'closed' || (p.state === 'open' && matchesRepository(target, p.head.repo)));
}
export const positiveId = (id: number) => Number.isSafeInteger(id) && id > 0;
export class PublicationDenied extends Error {}
export class PublicationThrottled extends Error {
  constructor(readonly retryAt: number) {
    super('GitHub rate-limited publication.');
  }
}
export class GitHubRejection extends PublicationDenied {
  constructor(readonly status: number) {
    super('GitHub declined the request (HTTP ' + status + ').');
  }
}
function githubAPI<T>(io: GitHubHTTP, token: string, path: string, body?: unknown): Promise<T>;
function githubAPI<T>(io: GitHubHTTP, token: string, path: string, body: undefined, mode: 'optional'): Promise<T | null>;
function githubAPI(io: GitHubHTTP, token: string, path: string, body: unknown, mode: 'empty'): Promise<void>;
async function githubAPI<T>(
  io: GitHubHTTP,
  token: string,
  path: string,
  body?: unknown,
  responseMode: 'json' | 'optional' | 'empty' = 'json'
): Promise<T | null | void> {
  const response = await io.request('https://api.github.com' + path, {
    method: body === undefined ? 'GET' : 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: 'Bearer ' + token,
      'User-Agent': 'Diswarm',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  if (responseMode === 'optional' && response.status === 404) return null;
  if (!response.ok) {
    if (
      response.status === 429 ||
      (response.status === 403 &&
        (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')))
    ) {
      const now = Date.now();
      const delay = Number(response.headers.get('retry-after'));
      const reset = Number(response.headers.get('x-ratelimit-reset'));
      throw new PublicationThrottled(
        Math.max(
          now + 60000,
          Number.isFinite(delay) ? now + delay * 1000 : 0,
          Number.isFinite(reset) && response.headers.get('x-ratelimit-remaining') === '0' ? reset * 1000 : 0
        )
      );
    }
    if (response.status >= 400 && response.status < 500) throw new GitHubRejection(response.status);
    throw new Error('GitHub is temporarily unavailable for publication (HTTP ' + response.status + ').');
  }
  if (responseMode === 'empty') {
    await response.arrayBuffer();
    return;
  }
  return (await response.json()) as T;
}
export async function connectGitHubApp(
  c: GitHubAppTarget,
  permissions: Record<string, 'read' | 'write'>,
  io: GitHubHTTP = { request: (url, init) => fetch(url, init) }
) {
  const now = Math.floor(Date.now() / 1000),
    part = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const claims =
    part({ alg: 'RS256', typ: 'JWT' }) + '.' + part({ iat: now - 60, exp: now + 540, iss: String(c.appId) });
  let signature: string, keyIdentity: string;
  try {
    if ((await realpath(c.privateKeyFile)) !== resolve(c.privateKeyFile)) throw new Error();
    const file = await open(
      c.privateKeyFile,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile() || stat.size > 65536n) throw Error();
      keyIdentity = [stat.dev, stat.ino, stat.ctimeNs].join('/');
      signature = createSign('RSA-SHA256')
        .update(claims)
        .sign(await file.readFile(), 'base64url');
    } finally {
      await file.close();
    }
  } catch {
    throw new PublicationDenied('The registered GitHub App signing key is unavailable.');
  }
  const jwt = claims + '.' + signature;
  const app = await githubAPI<{ id: number; slug: string }>(io, jwt, '/app');
  if (app.id !== c.appId || !app.slug)
    throw new PublicationDenied('The signing key belongs to a different GitHub App.');
  const result = await githubAPI<{ token: string; permissions: Record<string, string> }>(
    io,
    jwt,
    '/app/installations/' + c.installationId + '/access_tokens',
    {
      repository_ids: [c.repositoryId],
      permissions
    }
  );
  if (
    !result.token ||
    Object.entries(permissions).some(([k, v]) => result.permissions?.[k] !== v) ||
    Object.entries(result.permissions).some(
      ([k, v]) => !Object.hasOwn(permissions, k) && !(k === 'metadata' && v === 'read')
    )
  )
    throw new PublicationDenied('The installation did not grant the requested repository permissions.');
  const scope = await githubAPI<{ total_count: number; repositories: RepoIdentity[] }>(
    io,
    result.token,
    '/installation/repositories?per_page=2'
  );
  if (
    scope.total_count !== 1 ||
    scope.repositories.length !== 1 ||
    !matchesRepository(c, scope.repositories[0])
  )
    throw new PublicationDenied('The installation token does not match the single registered repository.');
  const login = app.slug + '[bot]';
  const bot = await githubAPI<{ id: number; login: string; type: string }>(
    io,
    result.token,
    '/users/' + encodeURIComponent(login)
  );
  if (bot.id !== c.botUserId || bot.type !== 'Bot' || bot.login.toLowerCase() !== login.toLowerCase())
    throw new PublicationDenied('The GitHub App bot does not match the registered publication identity.');
  const checkGrant = async () => {
    let identity: string;
    try {
      const file = c.privateKeyFile;
      if ((await realpath(file)) !== resolve(file)) throw new Error();
      const current = await lstat(file, { bigint: true });
      if (!current.isFile()) throw new Error();
      identity = [current.dev, current.ino, current.ctimeNs].join('/');
    } catch {
      throw new PublicationDenied('The GitHub App signing key is unavailable during publication.');
    }
    if (identity !== keyIdentity)
      throw new Error('The GitHub App signing key rotated. Reauthenticating publication.');
  };
  const root = '/repos/' + c.repository, token = result.token;
  return {
    token, checkGrant,
    api: <T>(path: string, body?: unknown) => githubAPI<T>(io, token, root + path, body),
    optional: <T>(path: string) => githubAPI<T>(io, token, root + path, undefined, 'optional'),
    submit: (path: string, body: unknown) => githubAPI(io, token, root + path, body, 'empty'),
    url: (path: string) => 'https://api.github.com' + root + path
  };
}
