import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { alice, bob, forum, other, owner } from './fixtures/forum.js';
import { git, reviewFixture } from './fixtures/forum-review.js';

type Fixture = ReturnType<typeof reviewFixture>;

async function submit(d: Fixture, post: string, text: string) {
  await d.run(alice, 'claim', post);
  const first = await d.checkout(alice, post);
  const patch = d.patch(first.cwd, 'receipt.txt', text);
  return d.submit(post, patch);
}

async function approved(d: Fixture) {
  const post = await d.code();
  const submitted = await submit(d, post, 'approved\n');
  const messages = d.posts.get(post)!.messages;
  const attachment = messages.at(-1)!.attachments[0]!;
  await d.accept(post, submitted.revision);
  return { post, messages, attachment };
}

function duringVerification(d: Fixture, post: string, change: () => void) {
  let reads = 0;
  d.beforeRead.set(post, () => {
    if (++reads === 2) change();
  });
}

test('a dependent checks the exact reviewed order on a shared prefix and a reordered sibling branch', async () => {
  const d = reviewFixture();
  try {
    const change = async (name: string, ...parents: string[]) => {
      const post = await d.code(...parents);
      await d.run(alice, 'claim', post);
      const { cwd } = await d.checkout(alice, post);
      const sent = await d.submit(post, d.patch(cwd, name, name + '\n'));
      await d.accept(post, sent.revision);
      return post;
    };
    const a = await change('a.txt'); const b = await change('b.txt');
    const c = await change('c.txt', b, a);
    const linear = await d.code(c); const branched = await d.code(a, c);
    const direct = await d.checkout(bob, linear); const sibling = await d.checkout(bob, branched);
    expect(direct.prerequisites.map(p => p.task)).toEqual([b, a, c]);
    expect(sibling.prerequisites.map(p => p.task)).toEqual([a, b, c]);
    expect(git(direct.cwd, 'rev-parse', 'HEAD^{tree}')).toEqual(git(sibling.cwd, 'rev-parse', 'HEAD^{tree}'));
    expect(direct.base).not.toBe(sibling.base);

    const alternate = await d.checkout(bob, await d.code(a, b));
    const submission = d.posts.get(c)!.messages.find(m => m.content.startsWith('!submit '))!;
    const reviewed = submission.content;
    submission.content = reviewed.replace(/ [0-9a-f]{40} /, ' ' + alternate.base + ' ');
    expect(submission.content).not.toBe(reviewed);
    const before = readdirSync(d.output);
    for (const task of [linear, branched]) {
      await expect(d.checkout(bob, task)).rejects.toThrow('reviewed on a different base');
      expect(readdirSync(d.output)).toEqual(before);
    }
    submission.content = reviewed;
    expect((await d.checkout(alice, linear)).base).toBe(direct.base);
  } finally { d.cleanup(); }
}, 30_000);

test.each(['withdrawn', 'hidden'])('an unclaimed checkout discards the directory when a parent is %s during verification', async event => {
  const d = reviewFixture();
  try {
    const { post, messages } = await approved(d);
    const child = await d.code(post);
    const before = readdirSync(d.output);
    duringVerification(d, post, () => {
      if (event === 'withdrawn') messages.pop();
      else throw Object.assign(new Error('Denied'), { status: 403 });
    });
    await expect(d.checkout(bob, child)).rejects.toThrow(/changed|not ready/);
    expect(readdirSync(d.output)).toEqual(before);
    expect(d.posts.get(child)!.messages).toHaveLength(1);
  } finally { d.cleanup(); }
});

test('a replaced Discord attachment invalidates a transitive checkout across a non-code gate', async () => {
  const d = reviewFixture();
  try {
    const { post, attachment } = await approved(d);
    const gate = d.create('Manual check', '!task after <#' + post + '>');
    d.send(gate, owner, '!claim');
    d.send(gate, owner, '!done');
    const child = await d.code(gate);
    const before = readdirSync(d.output);
    const url = attachment.url;
    duringVerification(d, post, () => { attachment.url = url.replace(post, child); });
    await expect(d.checkout(bob, child)).rejects.toThrow('changed');
    expect(readdirSync(d.output)).toEqual(before);
    attachment.url = url;
    duringVerification(d, post, () => {
      attachment.url = url + '?hm=rotated';
      d.send(post, owner, 'Unrelated comment after approval');
    });
    const result = await d.checkout(bob, child);
    expect(readFileSync(join(result.cwd, 'receipt.txt'), 'utf8')).toBe('approved\n');
  } finally { d.cleanup(); }
});

function replaceAttachment(d: Fixture, file: { id: string; url: string }) {
  d.files.set(other, d.files.get(file.id)!);
  file.url = file.url.replace(file.id, other);
  file.id = other;
}

test('the holder cannot publish against a parent replaced between local Git verification and the write', async () => {
  const d = reviewFixture();
  try {
    const { post, attachment } = await approved(d);
    const child = await d.code(post);
    await d.run(alice, 'claim', child);
    const { cwd } = await d.checkout(alice, child);
    const patch = d.patch(cwd, 'receipt.txt', 'child\n');
    duringVerification(d, post, () => replaceAttachment(d, attachment));
    await expect(d.submit(child, patch)).rejects.toThrow('changed');
    expect(d.posts.get(child)!.messages).toHaveLength(2);
    const retry = await d.submit(child, patch);
    expect(retry.state).toBe('review');
    expect(d.posts.get(child)!.messages).toHaveLength(3);
  } finally { d.cleanup(); }
});

test.each(['candidate', 'parent'])('explicit acceptance checks the %s up to the last read before a verdict', async change => {
  const d = reviewFixture();
  try {
    const { post, attachment } = await approved(d);
    const child = await d.code(post);
    const pending = await submit(d, child, 'child\n');
    const messages = d.posts.get(child)!.messages;
    const candidate = messages.at(-1)!.attachments[0]!;
    const target = change === 'candidate' ? candidate : attachment;
    duringVerification(d, child, () => replaceAttachment(d, target));
    await expect(d.accept(child, pending.revision)).rejects.toThrow('changed');
    expect(messages).toHaveLength(3);
    expect((await d.run(bob, 'show', child)).state).toBe('review');
    await d.accept(child, pending.revision);
    expect(messages).toHaveLength(4);
  } finally { d.cleanup(); }
});

test('a worker rechecks inherited evidence after inference, then the same pickup recovers across a restart', async () => {
  const d = reviewFixture();
  try {
    const { post, attachment } = await approved(d);
    const child = d.create('Follow-up', '!task at ' + d.base + ' after <#' + post + '>\nUpdate receipt.txt');
    const args = ['work', 'codex', '--ready', '--request', 'child', '--from', owner, '--base', d.base,
      '--path', 'receipt.txt', '--reviewer', bob, ...d.repo];
    const change = JSON.stringify({ files: [{ path: 'receipt.txt', text: 'child\n' }] });
    await expect(forumCommand(await d.open(alice), args, async () => {
      replaceAttachment(d, attachment);
      return change;
    })).rejects.toThrow('changed');
    const messages = d.posts.get(child)!.messages;
    expect(messages).toHaveLength(2);
    await forumCommand(await d.open(alice), args, async () => change);
    expect(messages).toHaveLength(3);
    expect(messages.filter(m => m.content.startsWith('!claim '))).toHaveLength(1);
    const reply = messages.at(-1)!;
    const review = ['review', 'claude', child, reply.id, '--repo', d.second];
    const verdict = 'APPROVE\nVerified';
    const old = reply.attachments[0]!;
    const url = old.url;
    await expect(forumCommand(await d.open(bob), review, async () => {
      old.url = url.replace('candidate.patch', 'replaced.patch');
      return verdict;
    })).rejects.toThrow('changed');
    expect(messages).toHaveLength(3);
    old.url = url + '?hm=fresh';
    await forumCommand(await d.open(bob), review, async () => verdict);
    expect(messages).toHaveLength(4);
    const fresh = await d.checkout(bob, await d.code(child));
    expect(readFileSync(join(fresh.cwd, 'receipt.txt'), 'utf8')).toBe('child\n');
  } finally { d.cleanup(); }
}, 30000);

test('a lost approval response with changed evidence is reported as uncertain without repeating the Discord write', async () => {
  const d = reviewFixture();
  try {
    const post = await d.code();
    const candidate = await submit(d, post, 'new\n');
    const messages = d.posts.get(post)!.messages;
    const file = messages.at(-1)!.attachments[0]!;
    const api = d.api(bob); const postMessage = api.post;
    let writes = 0;
    api.post = async (path, options) => {
      writes++;
      await postMessage(path, options);
      replaceAttachment(d, file);
      throw new Error('Lost receipt');
    };
    const reviewer = await ForumAgent.connect(api, forum, d.now);
    const command = ['accept', post, candidate.revision, 'Verified', '--repo', d.second];
    await expect(forumCommand(reviewer, command)).rejects.toThrow('changed');
    expect(messages.at(-1)!.content).toStartWith('!accept ');
    await expect(forumCommand(await d.open(bob), command)).rejects.toThrow('stale');
    expect(writes).toBe(1);
    expect(messages.filter(m => m.content.startsWith('!accept '))).toHaveLength(1);
    const bytes = d.files.get(file.id)!;
    d.files.set(file.id, Buffer.alloc(bytes.length));
    const child = await d.code(post);
    await expect(d.checkout(bob, child)).rejects.toThrow('digest mismatch');
    d.files.set(file.id, bytes);
    const restored = await d.checkout(bob, child);
    expect(readFileSync(join(restored.cwd, 'receipt.txt'), 'utf8')).toBe('new\n');
  } finally { d.cleanup(); }
});
