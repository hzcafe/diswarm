import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PilotForge } from '../scripts/swarm-forge-fixture.js';
import { PipelineGitHub, PublicationDenied, PublicationThrottled } from '../src/github-pipeline.js';

test('publication rejects broader installation grants and a signing key replaced during a request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dx-installation-'));
  try {
    const repo = join(dir, 'seed');
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'user.name=fixture',
      '-c',
      'user.email=fixture@localhost',
      '-c',
      'commit.gpgSign=false',
      'commit',
      '--allow-empty',
      '-qm',
      'seed'
    ]);
    const fixture = new PilotForge(dir, repo);
    const { config } = fixture,
      request = fixture.request;
    const changes = [
      { path: '/app', body: { id: 999, slug: 'different-app' } },
      { path: '/users/fixture-publisher%5Bbot%5D', body: { id: 999, login: 'fixture-publisher[bot]', type: 'Bot' } },
      {
        path: '/access_tokens',
        body: { token: 'wide', permissions: { contents: 'write', pull_requests: 'write', actions: 'write' } }
      },
      {
        path: '/installation/repositories',
        body: {
          total_count: 2,
          repositories: [
            { id: 391, full_name: config.repository },
            { id: 392, full_name: 'extra/repo' }
          ]
        }
      },
      {
        path: '/installation/repositories',
        body: { total_count: 1, repositories: [{ id: 392, full_name: config.repository }] }
      },
      {
        path: '/installation/repositories',
        body: { total_count: 1, repositories: [{ id: 391, full_name: 'moved/repo' }] }
      }
    ];
    for (const change of changes) {
      fixture.request = (url, init) =>
        new URL(url).pathname.endsWith(change.path) ? Promise.resolve(Response.json(change.body)) : request(url, init);
      await expect(PipelineGitHub.connect(config, fixture)).rejects.toThrow(PublicationDenied);
    }
    fixture.request = request;
    const issuer = await PipelineGitHub.connect(config, fixture);
    await issuer.checkGrant();
    await issuer.requireRef(config.baseBranch, fixture.git('rev-parse', 'HEAD'));
    const marker = '<!-- fixture verdict -->',
      body = marker + '\nReviewed.';
    fixture.request = async () =>
      Response.json([
        { id: 101, user: null, body },
        { id: 102, user: { id: config.botUserId + 1 }, body },
        { id: 103, user: { id: config.botUserId }, body }
      ]);
    expect(await issuer.findComment(1, marker, body, async () => {})).toBe(103);
    fixture.request = async () =>
      Response.json([{ id: 103, user: { id: config.botUserId }, body: marker + '\nChanged.' }]);
    await expect(issuer.findComment(1, marker, body, async () => {})).rejects.toThrow(PublicationDenied);
    fixture.request = request;
    const alias = join(dir, 'alias.pem');
    symlinkSync(config.privateKeyFile, alias);
    await expect(PipelineGitHub.connect({ ...config, privateKeyFile: alias }, fixture)).rejects.toThrow(
      PublicationDenied
    );
    rmSync(config.privateKeyFile);
    await expect(issuer.checkGrant()).rejects.toThrow(PublicationDenied);
    writeFileSync(config.privateKeyFile, 'new, invalid signing key', { mode: 0o600 });
    await expect(issuer.checkGrant()).rejects.toThrow('Reauthenticating');
    await expect(PipelineGitHub.connect(config, fixture)).rejects.toThrow(PublicationDenied);
    // A definite rate-limit rejection has a safe retry deadline distinct from an ambiguous POST.
    fixture.request = async () => new Response(null, { status: 429, headers: { 'Retry-After': '180' } });
    const start = Date.now();
    try {
      await issuer.ref('pilot');
      throw new Error('Expected the rate limit');
    } catch (error) {
      expect(error).toBeInstanceOf(PublicationThrottled);
      expect((error as PublicationThrottled).retryAt).toBeGreaterThanOrEqual(start + 180000);
    }
    expect(fixture.snapshot()).toEqual({ pulls: [], comments: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
