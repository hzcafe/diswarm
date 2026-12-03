import { createSign } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PullRequestConfig } from './config.js';

export class PublicationDenied extends Error {}
export class UnconfirmedPublication extends Error {}
export class PublicationThrottled extends Error {
  constructor(readonly retryAt: number) {
    super('GitHub rate-limited Pipeline publication.');
  }
}
export type PublicationGuard = () => Promise<void>;
export type ForgeTransport = {
  request: (url: string, init: RequestInit) => Promise<Response>;
  remote: (target: PullRequestConfig) => string;
};
const realTransport: ForgeTransport = {
  request: (url, init) => fetch(url, init),
  remote: (target) => 'https://github.com/' + target.repository + '.git'
};
const execute = promisify(execFile);
export async function publicationGit(cwd: string, args: string[], auth?: { remote: string; token: string }) {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z'
  };
  if (auth?.remote.startsWith('https://')) {
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.' + auth.remote + '.extraheader';
    env.GIT_CONFIG_VALUE_0 = 'Authorization: Basic ' + Buffer.from('x-access-token:' + auth.token).toString('base64');
  }
  try {
    const { stdout } = await execute(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'http.followRedirects=false',
        '-c',
        'protocol.allow=never',
        '-c',
        'protocol.' + (auth?.remote.startsWith('https://') ? 'https' : 'file') + '.allow=always',
        ...args
      ],
      { cwd, env, timeout: 35000 }
    );
    return stdout.trim();
  } catch {
    throw new Error('Git could not complete ' + args[0] + ' for the registered publication.');
  }
}

type RepoIdentity = { id: number; full_name: string };
type Pull = {
  number: number;
  state: string;
  body: string | null;
  user: { id: number } | null;
  head: { ref: string; sha: string; repo: RepoIdentity | null };
  base: { ref: string; sha: string; repo: RepoIdentity | null };
};
type Comment = { id: number; body: string; user: { id: number } | null };
async function api<T>(io: ForgeTransport, token: string, path: string, body?: unknown, missing = false): Promise<T> {
  const response = await io.request('https://api.github.com' + path, {
    method: body === undefined ? 'GET' : 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: 'Bearer ' + token,
      'User-Agent': 'Diswarm-Pipeline',
      'Content-Type': 'application/json'
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  if (missing && response.status === 404) return null as T;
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
    if (response.status >= 400 && response.status < 500)
      throw new PublicationDenied('GitHub declined the Pipeline request (HTTP ' + response.status + ').');
    throw new Error('GitHub is temporarily unavailable for Pipeline publication (HTTP ' + response.status + ').');
  }
  return (await response.json()) as T;
}
export class PipelineGitHub {
  private get repo() {
    return '/repos/' + this.target.repository;
  }
  private constructor(
    private target: PullRequestConfig,
    private token: string,
    private io: ForgeTransport,
    private keyIdentity: string
  ) {}
  async checkGrant() {
    let identity: string;
    try {
      const file = this.target.privateKeyFile;
      if ((await realpath(file)) !== resolve(file)) throw new Error();
      const current = await lstat(file, { bigint: true });
      if (!current.isFile()) throw new Error();
      identity = [current.dev, current.ino, current.ctimeNs].join('/');
    } catch {
      throw new PublicationDenied('The GitHub App signing key is unavailable during publication.');
    }
    if (identity !== this.keyIdentity)
      throw new Error('The GitHub App signing key rotated. Reauthenticating publication.');
  }
  static async connect(c: PullRequestConfig, io: ForgeTransport = realTransport) {
    const now = Math.floor(Date.now() / 1000),
      part = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    const claims =
      part({ alg: 'RS256', typ: 'JWT' }) + '.' + part({ iat: now - 60, exp: now + 540, iss: String(c.appId) });
    let signature: string, keyIdentity: string;
    try {
      if ((await realpath(c.privateKeyFile)) !== resolve(c.privateKeyFile)) throw new Error();
      const file = await open(c.privateKeyFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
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
    const app = await api<{ id: number; slug: string }>(io, jwt, '/app');
    if (app.id !== c.appId || !app.slug)
      throw new PublicationDenied('The signing key belongs to a different GitHub App.');
    const result = await api<{ token: string; permissions: Record<string, string> }>(
      io,
      jwt,
      '/app/installations/' + c.installationId + '/access_tokens',
      {
        repository_ids: [c.repositoryId],
        permissions: { contents: 'write', pull_requests: 'write' }
      }
    );
    if (
      !result.token ||
      result.permissions?.contents !== 'write' ||
      result.permissions.pull_requests !== 'write' ||
      Object.entries(result.permissions).some(
        ([k, v]) => !['contents', 'pull_requests'].includes(k) && !(k === 'metadata' && v === 'read')
      )
    )
      throw new PublicationDenied('The installation did not grant the requested Pipeline permissions.');
    const scope = await api<{ total_count: number; repositories: RepoIdentity[] }>(
      io,
      result.token,
      '/installation/repositories?per_page=2'
    );
    if (
      scope.total_count !== 1 ||
      scope.repositories.length !== 1 ||
      scope.repositories[0]?.id !== c.repositoryId ||
      scope.repositories[0].full_name.toLowerCase() !== c.repository.toLowerCase()
    )
      throw new PublicationDenied('The installation token does not match the single registered repository.');
    const login = app.slug + '[bot]';
    const bot = await api<{ id: number; login: string; type: string }>(
      io,
      result.token,
      '/users/' + encodeURIComponent(login)
    );
    if (bot.id !== c.botUserId || bot.type !== 'Bot' || bot.login.toLowerCase() !== login.toLowerCase())
      throw new PublicationDenied('The GitHub App bot does not match the registered publication identity.');
    return new PipelineGitHub({ ...c }, result.token, io, keyIdentity);
  }
  async ref(branch: string) {
    const ref = await api<{ ref: string; object: { type: string; sha: string } } | null>(
      this.io,
      this.token,
      this.repo + '/git/ref/heads/' + branch.split('/').map(encodeURIComponent).join('/'),
      undefined,
      true
    );
    if (!ref) return null;
    if (ref.ref !== 'refs/heads/' + branch || ref.object.type !== 'commit')
      throw new PublicationDenied('The remote reference is not the registered branch.');
    return ref.object.sha;
  }
  async requireRef(branch: string, sha: string) {
    if ((await this.ref(branch)) !== sha)
      throw new PublicationDenied('GitHub branch ' + branch + ' differs from the expected commit.');
  }
  async ensureRef(cwd: string, branch: string, sha: string, guard: PublicationGuard) {
    const prior = await this.ref(branch);
    if (prior !== null) {
      if (prior !== sha) throw new PublicationDenied('A Pipeline branch already points to another commit.');
      return;
    }
    const ref = 'refs/heads/' + branch,
      remote = this.io.remote(this.target);
    await guard();
    await publicationGit(
      cwd,
      ['push', '--no-verify', '--no-follow-tags', '--force-with-lease=' + ref + ':', '--', remote, sha + ':' + ref],
      { remote, token: this.token }
    );
    await this.requireRef(branch, sha);
  }
  async findPull(head: string, base: string) {
    const q = new URLSearchParams({
      state: 'all',
      head: this.target.repository.split('/')[0] + ':' + head,
      base,
      per_page: '100'
    });
    const rows = await api<Pull[]>(this.io, this.token, this.repo + '/pulls?' + q);
    if (rows.length > 1) throw new PublicationDenied('Multiple pull requests match this run branch.');
    return rows[0];
  }
  pull(number: number) {
    return api<Pull>(this.io, this.token, this.repo + '/pulls/' + number);
  }
  open(title: string, body: string, head: string, base: string) {
    return api<Pull>(this.io, this.token, this.repo + '/pulls', { title, body, head, base, draft: true });
  }
  verifyPull(p: Pull, head: string, sha: string, base: string, baseSha: string, marker: string) {
    if (
      !Number.isSafeInteger(p.number) ||
      p.number < 1 ||
      p.user?.id !== this.target.botUserId ||
      p.head.repo?.id !== this.target.repositoryId ||
      p.base.repo?.id !== this.target.repositoryId ||
      p.state !== 'open' ||
      p.head.ref !== head ||
      p.head.sha !== sha ||
      p.base.ref !== base ||
      p.base.sha !== baseSha ||
      !p.body?.split('\n').includes(marker)
    )
      throw new PublicationDenied(
        'The pull request no longer matches its original repository, branches, head, author or task.'
      );
  }
  async findComment(number: number, marker: string, body: string, guard: PublicationGuard) {
    let match: number | undefined;
    for (let page = 1; ; page++) {
      await guard();
      const rows = await api<Comment[]>(
        this.io,
        this.token,
        this.repo + '/issues/' + number + '/comments?per_page=100&page=' + page
      );
      for (const c of rows)
        if (c.user?.id === this.target.botUserId && c.body.split('\n').includes(marker)) {
          if (match || c.body !== body || !Number.isSafeInteger(c.id) || c.id < 1)
            throw new PublicationDenied('The published reviewer comment is ambiguous or has changed.');
          match = c.id;
        }
      if (rows.length < 100) return match;
    }
  }
  async comment(number: number, body: string) {
    const c = await api<Comment>(this.io, this.token, this.repo + '/issues/' + number + '/comments', { body });
    if (c.body !== body || c.user?.id !== this.target.botUserId || !Number.isSafeInteger(c.id) || c.id < 1)
      throw new PublicationDenied('GitHub did not return the original reviewer comment.');
    return c.id;
  }
}
