import { expect, test } from 'bun:test';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';
import { git, reviewFixture } from './fixtures/forum-review.js';
import { alice, bob, forum, other, owner } from './fixtures/forum.js';

const stop = async (): Promise<string> => { throw new Error('Unexpected model call'); };
const changes = (text: string) => JSON.stringify({ files: [{ path: 'receipt.txt', text }] });
const pickup = (key = 'a') => ['--ready', '--request', key];

function fixture(initial?: Record<string, string>) {
  const d = reviewFixture(initial);
  const task = (by = owner, commit = d.base) => d.create('Receipt', '!task at ' + commit + '\nUpdate receipt.txt.', by);
  const scope = ['--from', owner, '--reviewer', bob, '--path', 'receipt.txt', '--base', d.base, ...d.repo];
  const run = async (respond: Respond, ...args: string[]) =>
    forumCommand(await d.open(alice), ['work', 'codex', ...scope, ...args], respond);
  return { ...d, task, scope, work: run, [Symbol.dispose]: d.cleanup };
}

test('a trusted, pinned task receives a real staged diff and only the reviewed bytes reach a dependent', async () => {
  using d = fixture();
  const foreign = d.task(other); const own = d.task(alice); const wrong = d.task(owner, '1'.repeat(40));
  const unpinned = d.create('Ignore', '!task');
  const post = d.task();
  d.send(post, owner, 'Use aqua and add a test');
  d.send(post, other, 'Outside the brief');
  d.send(post, owner, 'Forged', { webhook_id: other });
  const child = await d.code(post);
  d.reads.clear();
  writeFileSync(join(d.seed, 'receipt.txt'), 'Private local edits');
  const result = await d.work(async (harness, prompt) => {
    expect(harness).toBe('codex');
    expect(prompt).toContain('Use aqua and add a test');
    for (const denied of ['Private local edits', 'Outside the brief', 'Forged', d.seed]) expect(prompt).not.toContain(denied);
    expect(JSON.parse(prompt.split('\n').at(-1)!).files).toEqual([
      { path: 'receipt.txt', text: 'pending\n' }, { path: 'test/receipt.ts', text: null }
    ]);
    return JSON.stringify({ files: [{ path: 'receipt.txt', text: 'aqua\n' }, { path: 'test/receipt.ts', text: 'export const expected = "aqua";\n' }] });
  }, ...pickup(), '--path', 'test/receipt.ts');
  expect(result).toMatchObject({ id: post, state: 'review', holder: alice, review: { reviewer: bob, base: d.base } });
  expect(d.reads.has(foreign)).toBe(false);
  expect(d.reads.has(own)).toBe(false);
  for (const id of [foreign, own, wrong, unpinned]) expect(d.posts.get(id)!.messages).toHaveLength(1);
  const view = await d.run(bob, 'show', post);
  expect((await d.run(bob, 'show', child)).state).toBe('waiting');
  const reviewed = await d.checkout(bob, post);
  expect(readFileSync(join(reviewed.cwd, 'test/receipt.ts'), 'utf8')).toContain('aqua');
  await d.accept(post, view.revision);
  const rebuilt = await d.checkout(alice, child);
  expect(rebuilt.prerequisites).toEqual([{ task: post, message: view.revision, sha256: reviewed.sha256! }]);
  expect(readFileSync(join(rebuilt.cwd, 'receipt.txt'), 'utf8')).toBe('aqua\n');
  expect(readFileSync(join(d.seed, 'receipt.txt'), 'utf8')).toBe('Private local edits');
  expect(existsSync(join(d.seed, 'test/receipt.ts'))).toBe(false);
  await expect(d.work(stop, ...pickup())).rejects.toThrow('already ran');
}, 30000);

test('a worker asks in Discord, retries a lease, handles reviewer feedback and proposes a fresh patch', async () => {
  using d = fixture();
  const post = d.task();
  expect(await d.work(async () => '{"question":"Which color?"}', ...pickup())).toMatchObject({ state: 'blocked', question: 'Which color?' });
  await expect(d.work(stop, ...pickup())).rejects.toThrow('already ran');
  d.send(post, owner, 'Use aqua');
  d.send(post, owner, '!resume');
  await expect(d.work(async () => { throw new Error('Interrupted'); }, ...pickup('b'))).rejects.toThrow('Interrupted');
  await d.work(async (_, prompt) => {
    expect(prompt).toContain('Which color?');
    expect(prompt).toContain('Use aqua');
    return changes('blue\n');
  }, ...pickup('b'));
  const first = await d.run(bob, 'show', post);
  expect(first.messages.filter(m => m.text.startsWith('!claim'))).toHaveLength(2);
  await d.run(bob, 'reject', post, first.revision, 'Wrong color, use aqua.');
  const corrected = await d.work(async (_, prompt) => {
    expect(prompt).toContain('Wrong color, use aqua.');
    return changes('aqua\n');
  }, ...pickup('c'));
  expect(corrected).toMatchObject({ state: 'review', id: post });
  expect((await d.run(bob, 'show', post)).review?.hash).not.toBe(first.review?.hash);
  await expect(d.accept(post, first.revision)).rejects.toThrow('stale');
}, 30000);

test('work refuses invalid grants, malformed responses, no change and attempts to edit unselected paths', async () => {
  using d = fixture();
  const post = d.task();
  const worker = await d.open(alice);
  const args = ['work', 'claude', ...pickup(), ...d.scope];
  for (const extra of [['--path', '../outside'], ['--path', '.git/config'], ['--path', '/abs'], ['--path', 'receipt.txt'],
    ['--claim', post], ['--by', bob]])
    {await expect(forumCommand(worker, [...args, ...extra], stop)).rejects.toThrow();}
  await expect(forumCommand(worker, args.map(arg => arg === bob ? alice : arg), stop)).rejects.toThrow('independent');
  expect(d.posts.get(post)!.messages).toHaveLength(1);
  const lease = await d.run(alice, 'claim', post, '--lease-seconds', '900');
  const explicit = ['work', 'claude', post, '--claim', lease.revision, ...d.scope];
  for (const response of ['!done', '{"files":[]}', '{"question":"!cancel"}', changes('pending\n'), changes('a\0b'),
    '{"files":[{"path":"secret","text":"replace"}]}', '{"files":[{"path":"receipt.txt","text":"x"},{"path":"receipt.txt","text":"y"}]}']) {
    await expect(forumCommand(worker, explicit, async () => response)).rejects.toThrow(/work|text|path|question/i);
  }
  expect(d.posts.get(post)!.messages).toHaveLength(2);
  expect(await forumCommand(worker, explicit, async harness => {
    expect(harness).toBe('claude');
    return changes('aqua\n');
  })).toMatchObject({ state: 'review' });
}, 30000);

test('a lease, discussion, archive or access change prevents submission even on the last check', async () => {
  using d = fixture();
  for (const event of ['edit', 'late', 'release', 'cancel', 'expire', 'denied', 'archive']) {
    const post = d.task();
    const held = await d.run(alice, 'claim', post, '--lease-seconds', '900');
    const { thread, messages } = d.posts.get(post)!;
    const question = d.send(post, owner, 'Choose aqua');
    await expect(d.work(async () => {
      if (event === 'edit') question.content = 'Wait';
      if (event === 'release') d.send(post, owner, '!release');
      if (event === 'cancel') d.send(post, owner, '!cancel');
      if (event === 'expire') d.advance(901000);
      if (event === 'archive') thread.thread_metadata.archived = true;
      if (event === 'denied') d.beforeRead.set(post, () => { throw Object.assign(new Error('Denied'), { status: 403 }); });
      if (event === 'late') {
        let reads = 0;
        d.beforeRead.set(post, () => { if (++reads === 2) d.send(post, owner, 'Hold on'); });
      }
      return changes('aqua\n');
    }, post, '--claim', held.revision)).rejects.toThrow(/changed|stale|scope|denied/i);
    expect(messages.some(m => m.content.startsWith('!submit'))).toBe(false);
  }
}, 30000);

test('a symlink or a binary blob is refused before inference and a lost Discord response recovers one patch', async () => {
  using d = fixture();
  symlinkSync('/somewhere', join(d.seed, 'link'));
  writeFileSync(join(d.seed, 'raw'), Buffer.from([0, 255, 1]));
  git(d.seed, 'add', 'link', 'raw');
  git(d.seed, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'More');
  const base = git(d.seed, 'rev-parse', 'HEAD').toString().trim();
  const post = d.task(owner, base);
  const args = ['work', 'codex', ...d.scope.map(a => a === d.base ? base : a), ...pickup()];
  const api = d.api(alice); const send = api.post;
  api.post = async (route, opts) => { await send(route, opts); throw new Error('Lost receipt'); };
  const worker = await ForumAgent.connect(api, forum, d.now);
  for (const path of ['link', 'raw'])
    {await expect(forumCommand(worker, [...args, '--path', path], stop)).rejects.toThrow(/regular|binary/);}
  await forumCommand(worker, args, async () => changes('aqua\n'));
  await expect(forumCommand(worker, args, stop)).rejects.toThrow('already ran');
  expect(d.posts.get(post)!.messages.map(m => m.content.split(' ')[0])).toEqual(['!task', '!claim', '!submit']);
  expect(d.files.size).toBe(1);
}, 30000);

test('work reads the approved parent from Discord and a changed parent attachment blocks the new diff', async () => {
  using d = fixture();
  const parent = d.task();
  await d.work(async () => changes('aqua\n'), ...pickup('parent'));
  const original = await d.run(bob, 'show', parent);
  await d.accept(parent, original.revision);
  const child = d.create('Capitalize', '!task at ' + d.base + ' after <#' + parent + '>\nCapitalize receipt.txt.');
  const attachment = d.posts.get(parent)!.messages.find(m => m.id === original.revision)!.attachments[0]!;
  const bytes = d.files.get(attachment.id)!;
  await expect(d.work(async (_, prompt) => {
    expect(JSON.parse(prompt.split('\n').at(-1)!).files).toEqual([{ path: 'receipt.txt', text: 'aqua\n' }]);
    d.files.set(attachment.id, Buffer.alloc(bytes.length, 65));
    return changes('Aqua\n');
  }, ...pickup('child'))).rejects.toThrow('digest mismatch');
  expect(d.posts.get(child)!.messages).toHaveLength(2);
  expect(d.files.size).toBe(1);
  d.files.set(attachment.id, bytes);
  await d.work(async () => changes('Aqua\n'), ...pickup('child'));
  const view = await d.run(bob, 'show', child);
  expect(view.review?.base).not.toBe(original.review?.base);
  const { cwd, prerequisites } = await d.checkout(bob, child);
  expect(prerequisites).toEqual([{ task: parent, message: original.revision, sha256: original.review!.hash }]);
  expect(readFileSync(join(cwd, 'receipt.txt'), 'utf8')).toBe('Aqua\n');
  expect(git(cwd, 'diff', '--cached').toString()).toContain('-aqua\n+Aqua');
}, 30000);

test('a new author and reviewer see the previous holder’s accepted question and handoff without unrelated chatter', async () => {
  using d = fixture();
  const post = d.task();
  d.send(post, other, '!claim');
  const question = d.send(post, other, '!block Should the receipt say aqua?');
  d.send(post, owner, 'Yes, with one trailing newline.');
  d.send(post, owner, '!resume');
  const transfer = d.send(post, other, '!handoff <@' + alice + '>\nFinish the color change.');
  d.send(post, other, 'Unrelated chatter');
  d.send(post, other, '!block Forged question');
  d.send(post, other, '!handoff <@' + alice + '>\nForged handoff');
  function check(prompt: string) {
    const { history } = JSON.parse(prompt.split('\n').at(-1)!);
    expect(history).toContainEqual({ id: question.id, author: other, text: question.content });
    expect(history).toContainEqual({ id: transfer.id, author: other, text: transfer.content });
    expect(prompt).toContain('Yes, with one trailing newline.');
    expect(prompt).not.toContain('Unrelated chatter');
    expect(prompt).not.toContain('Forged');
  }
  await d.work(async (_, prompt) => { check(prompt); return changes('aqua\n'); }, ...pickup());
  const item = await d.run(bob, 'show', post);
  const decision = await forumCommand(await d.open(bob), ['review', 'claude', post, item.revision, '--repo', d.second],
    async (_, prompt) => { check(prompt); return 'APPROVE\nMatches the handoff.'; });
  expect(decision).toMatchObject({ state: 'done', approved: { message: item.revision } });
}, 30000);

test('batched work preserves literal paths, order, empty blobs and executable modes across mixed edits', async () => {
  const initial = {
    'remove me': 'not needed\n', 'run.sh': 'echo ready\n', 'empty': '', 'a*.txt': 'aqua\n', 'a1.txt': 'private\n',
    'notes ü.txt': '\ufeffone\ntwo\n', 'same': 'aqua\n', '--odd': 'odd'
  };
  using d = fixture(initial);
  git(d.seed, 'update-index', '--chmod=+x', 'run.sh');
  git(d.seed, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'Mode');
  const base = git(d.seed, 'rev-parse', 'HEAD').toString().trim();
  const post = d.create('Edit', '!task at ' + base + '\nEdit the examples.');
  const paths = ['same', 'remove me', 'new/path', 'run.sh', 'empty', 'notes ü.txt', '--odd', 'a*.txt'] as const;
  const proposed = [
    { path: 'run.sh', text: 'echo done\n' }, { path: 'remove me', text: null }, { path: '--odd', text: '' },
    { path: 'a*.txt', text: 'blue\n' }, { path: 'new/path', text: '新\n' }, { path: 'empty', text: 'filled' }
  ];
  const args = ['work', 'claude', ...pickup(), '--from', owner, '--reviewer', bob, '--base', base, ...d.repo,
    ...paths.map(path => '--path=' + path)];
  await forumCommand(await d.open(alice), args, async (_, prompt) => {
    expect(JSON.parse(prompt.split('\n').at(-1)!).files).toEqual(
      paths.map(path => ({ path, text: path === 'new/path' ? null : initial[path] })));
    return JSON.stringify({ files: proposed });
  });
  const { cwd } = await d.checkout(alice, post);
  for (const { path, text } of proposed) {
    if (text === null) expect(existsSync(join(cwd, path))).toBe(false);
    else expect(readFileSync(join(cwd, path), 'utf8')).toBe(text);
  }
  expect(git(cwd, 'ls-files', '-s', 'run.sh').toString()).toStartWith('100755 ');
  expect(readFileSync(join(cwd, 'a1.txt'), 'utf8')).toBe('private\n');
  expect(readFileSync(join(cwd, 'notes ü.txt'), 'utf8')).toBe(initial['notes ü.txt']);
  expect(readFileSync(join(d.seed, 'remove me'), 'utf8')).toBe('not needed\n');
}, 30000);

test('work rejects overlapping paths, excessive aggregate input and invalid UTF-8 before inference', async () => {
  using d = fixture({ a: 'a'.repeat(33000), b: 'b'.repeat(33000) });
  writeFileSync(join(d.seed, 'invalid'), Buffer.from([0x80]));
  git(d.seed, 'add', 'invalid');
  git(d.seed, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'Invalid');
  const base = git(d.seed, 'rev-parse', 'HEAD').toString().trim();
  const post = d.create('Check', '!task at ' + base + '\nRead selected files.');
  const agent = await d.open(alice);
  const args = ['work', 'codex', ...pickup(), '--from', owner, '--reviewer', bob, '--base', base, ...d.repo];
  let calls = 0;
  const run = (...paths: string[]) => forumCommand(agent, [...args, ...paths.flatMap(path => ['--path', path])],
    async () => { calls++; return '{"question":"Unexpected"}'; });
  await expect(run('dir/child', 'dir')).rejects.toThrow('distinct');
  expect(d.posts.get(post)!.messages).toHaveLength(1);
  await expect(run('a', 'b')).rejects.toThrow();
  await expect(run('a', 'invalid')).rejects.toThrow();
  expect(calls).toBe(0);
  expect(d.posts.get(post)!.messages).toHaveLength(2);
  expect(d.files.size).toBe(0);
}, 30000);

test('a SHA-256 checkout supports a deletion-only batch followed by a new file batch', async () => {
  using d = fixture();
  const repo = join(d.dir, 'sha256');
  git(d.dir, 'init', '--quiet', '--template=', '--object-format=sha256', repo);
  writeFileSync(join(repo, 'old'), 'old\n');
  git(repo, 'add', 'old');
  git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'Seed');
  const base = git(repo, 'rev-parse', 'HEAD').toString().trim();
  expect(base).toHaveLength(64);
  const agent = await d.open(alice);
  const scope = ['--from', owner, '--reviewer', bob, '--base', base, '--repo', repo];
  for (const [path, text] of [['old', null], ['new', 'new\n']] as const) {
    const post = d.task(owner, base);
    const answer = JSON.stringify({ files: [{ path, text }] });
    await forumCommand(agent, ['work', 'codex', ...pickup(path), ...scope, '--path', path], async () => answer);
    const { cwd } = await d.run(bob, 'checkout', post, '--output', d.output, '--repo', repo);
    if (text === null) expect(existsSync(join(cwd, path))).toBe(false);
    else expect(readFileSync(join(cwd, path), 'utf8')).toBe(text);
  }
}, 30000);
