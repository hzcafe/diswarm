import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PullRequestConfig } from './config.js';

import { githubAPI as api, connectGitHubApp, PublicationDenied } from './github-app.js';
export { PublicationDenied, PublicationThrottled } from './github-app.js';
export class UnconfirmedPublication extends Error {}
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
  id: number;
  number: number;
  state: string;
  body: string | null;
  user: { id: number } | null;
  head: { ref: string; sha: string; repo: RepoIdentity | null };
  base: { ref: string; sha: string; repo: RepoIdentity | null };
};
type Comment = { id: number; body: string; user: { id: number } | null };
export class PipelineGitHub {
  private get repo() {
    return '/repos/' + this.target.repository;
  }
  private constructor(
    private target: PullRequestConfig,
    private token: string,
    private io: ForgeTransport,
    readonly checkGrant: () => Promise<void>
  ) {}
  static async connect(c: PullRequestConfig, io: ForgeTransport = realTransport, readIssue = false) {
    const session=await connectGitHubApp(c,{contents:'write',pull_requests:'write', ...(readIssue && {issues:'read'})},io);
    return new PipelineGitHub({...c},session.token,io,session.checkGrant);
  }
  async requireIssue({number, externalId, title, body}: { number: number; externalId: number; title: string; body: string }) {
    const path = this.repo + '/issues/' + number;
    const issue = await api<{ id: number; number: number; state: string; url: string; title: string; body: string | null; pull_request?: unknown }>(
      this.io, this.token, path
    );
    if (issue.id !== externalId || issue.number !== number || issue.state !== 'open' || issue.pull_request ||
        issue.url?.toLowerCase() !== 'https://api.github.com' + path.toLowerCase())
      throw new PublicationDenied('GitHub could not confirm the original open issue in the registered repository.');
    if (issue.title !== title || (issue.body === null ? '' : issue.body) !== body)
      throw new PublicationDenied('The issue on GitHub differs from the report that received independent review.');
  }
  async ref(branch: string) {
    const ref = await api<{ ref: string; object: { type: string; sha: string } } | null>(
      this.io,
      this.token,
      this.repo + '/git/ref/heads/' + branch.split('/').map(encodeURIComponent).join('/'),
      undefined,
      'optional'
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
  async updateReviewedHead(cwd: string, branch: string, expected: string, next: string, guard: PublicationGuard) {
    if (await publicationGit(cwd,['rev-parse',next+'^']) !== expected)
      throw new PublicationDenied('The reviewed update is not a direct child of the approved commit.');
    const prior=await this.ref(branch);
    if (prior===next) return;
    if (prior!==expected) throw new PublicationDenied('The PR branch moved after the change was reviewed.');
    const ref='refs/heads/'+branch, remote=this.io.remote(this.target);
    await guard();
    await publicationGit(cwd,['push','--no-verify','--no-follow-tags','--force-with-lease='+ref+':'+expected,'--',remote,next+':'+ref],{remote,token:this.token});
    await this.requireRef(branch,next);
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
      !Number.isSafeInteger(p.id) || p.id < 1 || !Number.isSafeInteger(p.number) ||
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
