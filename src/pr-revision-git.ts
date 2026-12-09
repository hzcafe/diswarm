import { mkdir, mkdtemp, rename, rm, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { PullRequestConfig } from './config.js';
import { connectGitHubApp, matchesPublishedPull, PublicationDenied, type GitHubPull, type PullIdentity } from './github-app.js';
import { commitReviewedPatch, publicationGit, realTransport } from './github-pipeline.js';

import { prepareWorkerCheckout } from './swarm-provider.js';

export type RevisionOrigin = PullIdentity & {
  branch: string;
  base: string;
  head: string;
  marker: string;
};
export function matchesRevision(target: PullRequestConfig, p: GitHubPull, origin: RevisionOrigin, publishedHead?: string) {
  return p.state === 'open' && matchesPublishedPull(target, p, origin) &&
    p.base.ref === origin.base && p.head.ref === origin.branch &&
    (p.head.sha === origin.head || p.head.sha === publishedHead) && p.body?.split('\n').includes(origin.marker) === true;
}

export async function openRevisionSource(
  target: PullRequestConfig,
  origin: RevisionOrigin,
  guard: () => Promise<void>,
  io = realTransport,
  publishedHead?: string
) {
  await guard();
  const session = await connectGitHubApp(target, { contents: 'read', pull_requests: 'read' }, io);
  const remote = io.remote(target);
  const check = async () => {
    await guard();
    await session.checkGrant();
    const p = await session.api<GitHubPull>('/pulls/' + origin.number);
    if (!p.user && p.id === origin.pullId && p.number === origin.number && p.state === 'open')
      throw Error('GitHub did not return the open PR author.');
    if (!matchesRevision(target, p, origin, publishedHead))
      throw new PublicationDenied('The open PR, branch or approved commit changed.');
    await guard();
  };
  await check();
  return async (directory: string) => {
    const exists = await lstat(directory).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (exists && !exists.isDirectory()) throw new PublicationDenied('The pinned checkout directory changed.');
    if (!exists) {
      await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
      const stage = await mkdtemp(join(dirname(directory), '.fetch-'));
      try {
        await publicationGit(stage, [
          'init',
          '--quiet',
          '--bare',
          '--template=',
          '--object-format=' + (origin.head.length === 64 ? 'sha256' : 'sha1')
        ]);
        await check();
        await publicationGit(
          stage,
          [
            'fetch',
            '--no-tags',
            '--no-write-fetch-head',
            '--no-recurse-submodules',
            publishedHead ? '--depth=2' : '--depth=1',
            '--',
            remote,
            'refs/heads/' + origin.branch + ':refs/heads/pinned'
          ],
          { remote, token: session.token }
        );
        const fetched = await publicationGit(stage, ['rev-parse', 'refs/heads/pinned^{commit}']);
        if (fetched !== origin.head) {
          if (
            fetched !== publishedHead ||
            (await publicationGit(stage, ['rev-parse', fetched + '^'])) !== origin.head
          )
            throw new PublicationDenied('The PR head changed during checkout.');
          await publicationGit(stage, ['update-ref', 'refs/heads/pinned', origin.head, fetched]);
        }
        await check();
        await rename(stage, directory);
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
    }
    if ((await publicationGit(directory, ['rev-parse', 'refs/heads/pinned^{commit}'])) !== origin.head)
      throw new PublicationDenied('The locally retained PR commit changed.');
  };
}

export async function revisionCommit(
  repository: string,
  parent: string,
  patch: Buffer,
  marker: string,
  use: (cwd: string, head: string) => Promise<void>
) {
  const temp = await mkdtemp(join(tmpdir(), 'diswarm-revision-')),
    cwd = join(temp, 'repo');
  try {
    await prepareWorkerCheckout({ id: 'publisher', cwd, repository, revision: parent });
    const head = await commitReviewedPatch(cwd, parent, patch, marker, 'diswarm');
    await use(cwd, head);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
