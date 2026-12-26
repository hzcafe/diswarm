import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { alice, bob, discord } from './forum.js';

export const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
  cwd, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
});

export function reviewFixture(initial: Record<string, string> = { 'receipt.txt': 'pending\n' }) {
  const d = discord();
  const dir = mkdtempSync(resolve('.review-'));
  const seed = join(dir, 'seed'); const output = join(dir, 'worker');
  mkdirSync(seed);
  mkdirSync(output);
  git(seed, 'init', '--quiet', '--template=');
  for (const [name, text] of Object.entries(initial)) writeFileSync(join(seed, name), text);
  git(seed, 'add', '.');
  git(seed, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'Seed');
  const base = git(seed, 'rev-parse', 'HEAD').toString().trim();
  const repo = ['--repo', seed];
  const second = join(dir, 'second');
  git(dir, 'clone', '-q', '--no-local', '--', seed, second);
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | Request | URL, init?: RequestInit) => {
    const remote = new URL(input instanceof Request ? input.url : input);
    if (remote.origin !== 'https://cdn.discordapp.com') return original(input, init);
    assert.equal(init?.headers, undefined);
    const bytes = d.files.get(remote.pathname.split('/')[3] ?? '');
    return bytes ? new Response(Uint8Array.from(bytes)) : new Response('', { status: 404 });
  }, original);
  const checkout = (actor: string, post: string) => d.run(actor, 'checkout', post, '--output', output, '--repo', actor === alice ? seed : second);
  const create = async (...parents: string[]) => {
    const x = await d.run(alice, 'create', 'Build', 'Update the receipt', '--base', base,
      ...parents.flatMap(id => ['--needs', id]));
    return x.id;
  };
  const patch = (cwd: string, file: string, data: string | Buffer) => {
    writeFileSync(join(cwd, file), data);
    git(cwd, 'add', '--', file);
    const bytes = git(cwd, 'diff', '--cached', '--binary', 'HEAD');
    const path = join(cwd, 'change.patch');
    writeFileSync(path, bytes);
    return path;
  };
  const submit = (id: string, file: string) => d.run(alice, 'submit', id, bob, '--file', file, ...repo);
  const accept = (id: string, entry: string) => d.run(bob, 'accept', id, entry, 'Checked the bytes', '--repo', second);
  const cleanup = () => {
    globalThis.fetch = original;
    rmSync(dir, { recursive: true, force: true });
  };
  return { ...d, dir, seed, second, base, output, repo, checkout, code: create, patch, submit, accept, cleanup };
}
