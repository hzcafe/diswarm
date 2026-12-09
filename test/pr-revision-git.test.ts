import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PilotForge } from '../scripts/swarm-forge-fixture.js';
import { PipelineGitHub } from '../src/github-pipeline.js';
import { PublicationDenied, type GitHubPull } from '../src/github-app.js';
import { inspectPull } from '../src/github-pr-check.js';
import { openRevisionSource, revisionCommit } from '../src/pr-revision-git.js';

test('a revision reads only its original PR and an intervening push wins the Git reference race', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'diswarm-revision-')),
    seed = join(dir, 'seed');
  try {
    mkdirSync(seed);
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', seed, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q', '--template=');
    writeFileSync(join(seed, 'item'), 'original\n');
    git('add', 'item');
    git('-c', 'user.name=fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'base');
    const forge = new PilotForge(dir, seed),
      head = git('rev-parse', 'HEAD');
    const branch = 'diswarm/r/t/work',
      base = 'pilot',
      marker = '<!-- fixture revision -->';
    forge.git('update-ref', 'refs/heads/' + branch, head);
    const github = await PipelineGitHub.connect(forge.config, forge);
    const pr = await github.open('Fixture', marker, branch, base);
    const origin = { number: pr.number, pullId: pr.id, head, branch, base, marker };
    const guard = async () => {};
    const response = (pull: GitHubPull) => ({
      remote: forge.remote,
      request: (url: string, init: RequestInit) => url.endsWith('/pulls/' + pr.number)
        ? Promise.resolve(Response.json({ ...pull, draft: true, merged: false }))
        : forge.request(url, init)
    });
    const deletedHead = { ...pr, head: { ...pr.head, repo: null } };
    const observe = (pull: GitHubPull) => inspectPull(forge.config, pr.number, pr.id, guard, response(pull));
    await expect(observe(deletedHead)).rejects.toThrow(PublicationDenied);
    expect((await observe({ ...deletedHead, state: 'closed' })).state).toBe('closed');
    await expect(observe({ ...deletedHead, state: 'unknown' })).rejects.toThrow(PublicationDenied);
    const missingAuthor = openRevisionSource(forge.config, origin, guard, response({ ...pr, user: null }));
    await expect(missingAuthor).rejects.toThrow('author');
    await expect(missingAuthor).rejects.not.toBeInstanceOf(PublicationDenied);
    for (const change of [
      { pullId: pr.id + 1 },
      { branch: 'lookalike' },
      { base: 'other' },
      { marker: 'different' }
    ])
      await expect(openRevisionSource(forge.config, { ...origin, ...change }, guard, forge)).rejects.toThrow(
        'changed'
      );
    const pin = join(dir, 'private', 'pinned.git');
    const fetch = await openRevisionSource(forge.config, origin, guard, forge);
    await fetch(pin);
    await fetch(pin);
    expect(execFileSync('git', ['-C', pin, 'remote'], { encoding: 'utf8' })).toBe('');
    writeFileSync(join(seed, 'item'), 'fixed\n');
    const patch = Buffer.from(git('diff') + '\n');
    await revisionCommit(pin, head, patch, marker, async (cwd, next) => {
      let competitor = '';
      await expect(
        github.updateReviewedHead(cwd, branch, head, next, async () => {
          competitor = forge.advancePull(pr.number);
        })
      ).rejects.toThrow('Git could not complete push');
      expect(competitor).not.toBe(head);
      expect(forge.git('rev-parse', branch)).toBe(competitor);
      await expect(github.updateReviewedHead(cwd, branch, head, next, guard)).rejects.toThrow('moved');
      await expect(openRevisionSource(forge.config, origin, guard, forge)).rejects.toThrow('changed');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
