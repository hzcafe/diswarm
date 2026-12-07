import { mkdir, mkdtemp, rename, rm, lstat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { PullRequestConfig } from './config.js';
import { connectGitHubApp, githubAPI, PublicationDenied } from './github-app.js';
import { publicationGit, type ForgeTransport } from './github-pipeline.js';

import { prepareWorkerCheckout } from './swarm-provider.js';

type Ref = { repo: { id: number; full_name: string } | null; ref: string; sha: string };
type Pull = {
  id: number;
  number: number;
  state: string;
  user: { id: number };
  head: Ref;
  base: Ref;
  body: string | null;
};
export type RevisionOrigin = {
  number: number;
  pullId: number;
  branch: string;
  base: string;
  head: string;
  marker: string;
};
const transport: ForgeTransport = {
  request: (url, init) => fetch(url, init),
  remote: (target) => 'https://github.com/' + target.repository + '.git'
};

export async function openRevisionSource(
  target: PullRequestConfig,
  origin: RevisionOrigin,
  guard: () => Promise<void>,
  io = transport,
  publishedHead?: string
) {
  await guard();
  const session = await connectGitHubApp(target, { contents: 'read', pull_requests: 'read' }, io);
  const remote = io.remote(target);
  const check = async () => {
    await guard();
    await session.checkGrant();
    const p = await githubAPI<Pull>(io, session.token, '/repos/' + target.repository + '/pulls/' + origin.number);
    const matches = (r: Ref) =>
      r.repo?.id === target.repositoryId && r.repo.full_name.toLowerCase() === target.repository.toLowerCase();
    if (
      p.id !== origin.pullId ||
      p.number !== origin.number ||
      p.state !== 'open' ||
      p.user.id !== target.botUserId ||
      !matches(p.base) ||
      p.base.ref !== origin.base ||
      !matches(p.head) ||
      p.head.ref !== origin.branch ||
      (p.head.sha !== origin.head && p.head.sha !== publishedHead) ||
      !p.body?.split('\n').includes(origin.marker)
    )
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
    const file = join(cwd, '.git', 'reviewed.patch');
    await writeFile(file, patch, { mode: 0o600, flag: 'wx' });
    await publicationGit(cwd, ['apply', '--cached', '--binary', '--whitespace=nowarn', '--', file]);
    const tree = await publicationGit(cwd, ['write-tree']);
    const head = await publicationGit(cwd, [
      '-c',
      'user.name=Diswarm',
      '-c',
      'user.email=board@localhost',
      'commit-tree',
      tree,
      '-p',
      parent,
      '-m',
      marker
    ]);
    await use(cwd, head);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
