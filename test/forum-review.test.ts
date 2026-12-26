import { expect, test } from 'bun:test';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { sha256Hex } from '../src/digest.js';
import { alice, bob, forum, other, owner } from './fixtures/forum.js';
import { git, reviewFixture as setup } from './fixtures/forum-review.js';

test('independent review pins a binary patch and a second computer rebuilds a diamond and incremental change from Discord alone', async () => {
  const d = setup();
  try {
    const a = await d.code();
    const gate = d.create('Checks', '!task after <#' + a + '>');
    const b = await d.code(a, gate);
    await d.run(alice, 'claim', a);
    const implementer = await d.checkout(alice, a);
    const binary = Buffer.from([0, 223, 11, 2, 0, 12, 244]);
    const patch = d.patch(implementer.cwd, 'proof.bin', binary);
    const submitted = await d.submit(a, patch);
    const hash = sha256Hex(readFileSync(patch));
    expect(submitted).toMatchObject({ state: 'review', holder: alice, review: { reviewer: bob, base: d.base, hash } });
    expect((await d.run(bob, 'inbox')).items.map(t => t.id)).toContain(a);
    expect((await d.run(alice, 'show', b)).state).toBe('waiting');
    await expect(d.checkout(alice, b)).rejects.toThrow('not ready');
    rmSync(implementer.cwd, { recursive: true });
    const reviewer = await d.checkout(bob, a);
    expect(reviewer).toMatchObject({ base: d.base, submission: submitted.revision, sha256: hash });
    expect(readFileSync(join(reviewer.cwd, 'proof.bin'))).toEqual(binary);
    expect(await d.accept(a, reviewer.submission!)).toMatchObject({ state: 'done', result: 'Checked the bytes',
      approved: { message: submitted.revision, reviewer: bob, hash, base: d.base } });
    d.posts.get(a)!.thread.thread_metadata.archived = true;
    await d.run(alice, 'claim', gate);
    await d.run(alice, 'done', gate);
    await d.run(alice, 'claim', b);
    const dependent = await d.checkout(alice, b);
    expect(dependent.prerequisites).toEqual([{ task: a, message: submitted.revision, sha256: hash }]);
    expect(dependent.base).not.toBe(d.base);
    expect(git(dependent.cwd, 'status', '--porcelain').length).toBe(0);
    expect(readFileSync(join(dependent.cwd, 'proof.bin'))).toEqual(binary);
    const incremental = d.patch(dependent.cwd, 'receipt.txt', hash + '\n');
    const next = await d.submit(b, incremental);
    const check = await d.checkout(bob, b);
    expect(check.base).toBe(dependent.base);
    expect(readFileSync(join(check.cwd, 'receipt.txt'), 'utf8')).toBe(hash + '\n');
    await d.accept(b, next.revision);
    const c = await d.code(b);
    const fresh = await d.checkout(alice, c);
    expect(fresh.prerequisites.map(p => p.task)).toEqual([a, b]);
    expect(readFileSync(join(fresh.cwd, 'receipt.txt'), 'utf8')).toBe(hash + '\n');
    expect(readFileSync(join(fresh.cwd, 'proof.bin'))).toEqual(binary);
    expect(git(d.seed, 'status', '--porcelain').length).toBe(0);
  } finally { d.cleanup(); }
}, 30_000);

test('a pinned task rejects self-review, stale decisions, missing evidence and a plain completion', async () => {
  const d = setup();
  try {
    await expect(d.run(alice, 'create', 'Build', 'x', '--base', 'main')).rejects.toThrow('full Git commit');
    expect(d.posts.size).toBe(0);
    const id = await d.code();
    await d.run(alice, 'claim', id);
    await expect(d.run(alice, 'done', id, 'skip review')).rejects.toThrow('unavailable');
    const { cwd } = await d.checkout(alice, id);
    const patch = d.patch(cwd, 'receipt.txt', 'first\n');
    await expect(d.run(alice, 'submit', id, alice, '--file', patch, ...d.repo)).rejects.toThrow('independent');
    const first = await d.submit(id, patch);
    await expect(d.run(alice, 'accept', id, first.revision, ...d.repo)).rejects.toThrow('unavailable');
    await expect(d.run(other, 'reject', id, first.revision, 'no')).rejects.toThrow('unavailable');
    d.send(id, owner, '!accept ' + first.revision + ' ' + first.review!.hash);
    expect((await d.run(bob, 'show', id)).state).toBe('review');
    await d.run(bob, 'reject', id, first.revision, 'Use the new receipt');
    const second = await d.submit(id, d.patch(cwd, 'receipt.txt', 'second\n'));
    await expect(d.accept(id, first.revision)).rejects.toThrow('stale');
    await expect(d.run(bob, 'reject', id, first.revision, 'no')).rejects.toThrow('unavailable');
    const item = d.posts.get(id)!.messages.at(-1)!;
    const attachment = item.attachments[0]!.id;
    const saved = d.files.get(attachment)!;
    d.files.set(attachment, Buffer.alloc(saved.length));
    const original = readdirSync(d.output);
    await expect(d.checkout(bob, id)).rejects.toThrow('digest mismatch');
    await expect(d.accept(id, second.revision)).rejects.toThrow('digest mismatch');
    expect(readdirSync(d.output)).toEqual(original);
    d.files.set(attachment, saved);
    await d.accept(id, second.revision);
    const dependent = await d.code(id);
    d.files.set(attachment, Buffer.alloc(saved.length));
    await expect(d.checkout(alice, dependent)).rejects.toThrow('digest mismatch');
    item.attachments = [];
    expect((await d.run(alice, 'show', id)).state).toBe('claimed');
    expect((await d.run(alice, 'show', dependent)).state).toBe('waiting');
    expect(readdirSync(d.output)).toEqual(original);
  } finally { d.cleanup(); }
}, 30_000);

test('lost Discord responses recover only the exact accepted controls, including the attached candidate', async () => {
  const d = setup();
  const lost = async (actor: string, args: string[]) => {
    const api = d.api(actor); const send = api.post;
    api.post = async (path, options) => {
      await send(path, options);
      throw new Error('Lost acknowledgement');
    };
    return forumCommand(await ForumAgent.connect(api, forum), args);
  };
  try {
    const id = await d.code();
    await lost(alice, ['claim', id]);
    const { cwd } = await d.checkout(alice, id);
    const patch = d.patch(cwd, 'receipt.txt', 'confirmed\n');
    await lost(alice, ['submit', id, bob, '--file', patch, ...d.repo]);
    const current = await d.run(bob, 'show', id);
    expect(current.review?.hash).toBe(sha256Hex(readFileSync(patch)));
    await lost(bob, ['accept', id, current.revision, ...d.repo]);
    const fresh = await d.run(alice, 'show', id);
    expect(fresh.approved?.message).toBe(current.revision);
    expect(fresh.messages.map(m => m.applied)).toEqual([true, true, true, true]);
    expect(d.files.size).toBe(1);

    const next = await d.code();
    const api = d.api(alice);
    api.post = async () => {
      d.send(next, bob, '!claim', { message_reference: { message_id: next } });
      throw new Error('Failed to send');
    };
    await expect(forumCommand(await ForumAgent.connect(api, forum), ['claim', next])).rejects.toThrow('Failed to send');
    expect((await d.run(alice, 'show', next)).holder).toBe(bob);
  } finally { d.cleanup(); }
}, 30_000);

test('file-only Discord cards can be downloaded once by receipt and a foreign post URL is rejected', async () => {
  const d = setup();
  try {
    const id = d.create('Patch', 'Receipt');
    const attachment = '300000000000000001'; const bytes = Buffer.from('patch content');
    d.files.set(attachment, bytes);
    const file = { attachment_id: attachment, url: 'https://cdn.discordapp.com/attachments/' + id + '/' + attachment + '/fix.patch' };
    const card = { type: 13, file, name: 'fix.patch', size: bytes.length };
    const reply = d.send(id, bob, '', { components: [{ type: 17, components: [card] }] });
    const history = await d.run(alice, 'show', id);
    expect(history.messages.at(-1)!.files).toMatchObject([{ name: 'fix.patch', id: attachment }]);
    const output = join(d.output, 'saved');
    const result = await d.run(alice, 'file', id, reply.id, attachment, '--output', output);
    expect(result.sha256).toBe(sha256Hex(bytes));
    expect(readFileSync(output)).toEqual(bytes);
    reply.attachments.push({ id: attachment, url: file.url, size: bytes.length, filename: card.name });
    expect((await d.run(alice, 'show', id)).messages.at(-1)!.files).toHaveLength(1);
    reply.attachments.length = 0;
    file.url = file.url.replace(id, other);
    await expect(d.run(bob, 'file', id, reply.id, attachment, '--output', join(d.output, 'foreign'))).rejects.toThrow('policy');
    expect(readdirSync(d.output)).toEqual(['saved']);
  } finally { d.cleanup(); }
});

test('a wrong commit or conflicting prerequisite fails without exposing a partial checkout or changing the seed', async () => {
  const d = setup();
  try {
    const ids: string[] = [];
    for (const text of ['red', 'blue']) {
      const id = await d.code();
      ids.push(id);
      await d.run(alice, 'claim', id);
      const { cwd } = await d.checkout(alice, id);
      const submission = await d.submit(id, d.patch(cwd, 'receipt.txt', text + '\n'));
      await d.accept(id, submission.revision);
    }
    const original = readdirSync(d.output);
    const wrong = d.create('Wrong', '!task at ' + '1'.repeat(40) + ' after <#' + ids[0] + '>');
    await expect(d.checkout(alice, wrong)).rejects.toThrow('different Git commits');
    const combined = await d.code(...ids);
    await expect(d.checkout(alice, combined)).rejects.toThrow();
    expect(readdirSync(d.output)).toEqual(original);
    expect(git(d.seed, 'status', '--porcelain').length).toBe(0);
  } finally { d.cleanup(); }
}, 30_000);

test('a leased patch survives an offline author and only the reviewed revision reaches a dependent', async () => {
  const d = setup();
  try {
    const post = await d.code(); const child = await d.code(post);
    const claim = () => d.run(alice, 'claim', '--ready', '--lease-seconds', '30');
    const checkout = (id: string) => d.run(alice, 'checkout', post, '--output', d.output, ...d.repo, '--claim', id);
    const submit = (id: string, file: string) => d.run(alice, 'submit', post, bob, '--file', file, ...d.repo, '--claim', id);
    const first = await claim();
    await expect(d.checkout(alice, post)).rejects.toThrow('--claim');
    const { cwd } = await checkout(first.revision);
    const file = d.patch(cwd, 'receipt.txt', 'draft\n');
    await expect(d.submit(post, file)).rejects.toThrow('--claim');
    const draft = await submit(first.revision, file);
    expect(draft.lease).toBeUndefined();
    d.advance(60000);
    expect((await d.checkout(bob, post)).submission).toBe(draft.revision);
    await expect(claim()).rejects.toThrow('No ready');
    expect((await d.run(bob, 'reject', post, draft.revision, 'Finish it')).state).toBe('ready');
    const next = await claim();
    await expect(checkout(first.revision)).rejects.toThrow('stale');
    await expect(submit(first.revision, file)).rejects.toThrow('stale');
    const final = await submit(next.revision, d.patch(cwd, 'receipt.txt', 'final\n'));
    await expect(d.accept(post, draft.revision)).rejects.toThrow('stale');
    await d.accept(post, final.revision);
    const dependent = await d.checkout(alice, child);
    expect(dependent.prerequisites).toEqual([{ task: post, message: final.revision, sha256: final.review!.hash }]);
    expect(readFileSync(join(dependent.cwd, 'receipt.txt'), 'utf8')).toBe('final\n');
    expect(d.files.size).toBe(2);
  } finally { d.cleanup(); }
}, 30000);

test('expiry during local verification leaves no checkout or uploaded patch', async () => {
  const d = setup();
  try {
    const post = await d.code();
    const expire = () => {
      let reads = 0;
      d.beforeRead.set(post, () => { if (++reads === 2) d.advance(30000); });
    };
    const claim = () => d.run(alice, 'claim', post, '--lease-seconds', '30');
    const first = await claim();
    expire();
    await expect(d.run(alice, 'checkout', post, '--output', d.output, ...d.repo, '--claim', first.revision)).rejects.toThrow('stale');
    expect(readdirSync(d.output)).toEqual([]);
    const next = await claim();
    const { cwd } = await d.run(alice, 'checkout', post, '--output', d.output, ...d.repo, '--claim', next.revision);
    const file = d.patch(cwd, 'receipt.txt', 'draft\n');
    expire();
    await expect(d.run(alice, 'submit', post, bob, '--file', file, ...d.repo, '--claim', next.revision)).rejects.toThrow('stale');
    expect(d.files.size).toBe(0);
    expect((await d.run(bob, 'show', post)).state).toBe('ready');
  } finally { d.cleanup(); }
}, 30000);

test('a creator answers the reviewer from Discord and a fresh checkout retains the original submission across two holds', async () => {
  const d = setup();
  try {
    const post = d.create('Receipt', '!task at ' + d.base + '\nWrite a receipt');
    const child = await d.code(post);
    const first = await d.run(alice, 'claim', post, '--lease-seconds', '30');
    const { cwd } = await d.run(alice, 'checkout', post, '--output', d.output, ...d.repo, '--claim', first.revision);
    const file = d.patch(cwd, 'receipt.txt', 'aqua\n');
    const candidate = await d.run(alice, 'submit', post, bob, '--file', file, ...d.repo, '--claim', first.revision);
    const hash = sha256Hex(readFileSync(file));
    rmSync(cwd, { recursive: true });
    await expect(d.run(alice, 'ask', post, candidate.revision, 'Wait')).rejects.toThrow('unavailable');
    const hold = await d.run(bob, 'ask', post, candidate.revision, 'Which color?');
    expect(hold).toMatchObject({ state: 'blocked', question: 'Which color?',
      review: { reviewer: bob, message: candidate.revision, hash, base: d.base } });
    d.advance(900000);
    expect((await d.run(owner, 'inbox')).items[0]).toMatchObject({ id: post, question: 'Which color?' });
    await expect(d.run(alice, 'resume', post)).rejects.toThrow('unavailable');
    await expect(d.run(alice, 'handoff', post, other)).rejects.toThrow('unavailable');
    await expect(d.accept(post, hold.revision)).rejects.toThrow('stale');
    const reply = { message_reference: { message_id: hold.revision, channel_id: post } };
    d.send(post, owner, 'Use aqua');
    d.send(post, owner, '!resume');
    d.send(post, other, '!clarify Wrong owner', reply);
    d.send(post, owner, '!clarify Wrong post', { message_reference: { message_id: hold.revision, channel_id: other } });
    d.send(post, owner, '!clarify Wrong question', { message_reference: { message_id: candidate.revision } });
    d.send(post, owner, '!clarify Webhook', { ...reply, webhook_id: other });
    d.send(post, owner, '!clarify Edited', { ...reply, edited_timestamp: 'now' });
    d.send(post, owner, '!clarify No reference');
    expect((await d.run(bob, 'show', post)).state).toBe('blocked');
    expect((await d.run(bob, 'show', child)).state).toBe('waiting');
    const answer = d.send(post, owner, '!clarify Use aqua', reply);
    d.send(post, owner, '!clarify No, blue', reply);
    const reviewed = await d.checkout(bob, post);
    expect(reviewed).toMatchObject({ reviewId: answer.id, submission: candidate.revision, sha256: hash });
    expect(readFileSync(join(reviewed.cwd, 'receipt.txt'), 'utf8')).toBe('aqua\n');
    expect(reviewed.discussion.map(m => [m.id, m.author, m.text])).toEqual([
      [hold.revision, bob, '!ask Which color?'], [answer.id, owner, '!clarify Use aqua']
    ]);
    await expect(d.accept(post, candidate.revision)).rejects.toThrow('stale');
    await expect(d.run(bob, 'reject', post, candidate.revision, 'Stale')).rejects.toThrow('unavailable');
    const second = await d.run(bob, 'ask', post, answer.id, 'Lowercase?');
    d.send(post, owner, '!clarify Late', reply);
    expect((await d.checkout(bob, post)).reviewId).toBeUndefined();
    const yes = d.send(post, owner, '!clarify Yes', { message_reference: { message_id: second.revision } });
    const restarted = await d.checkout(bob, post);
    expect(restarted.discussion).toHaveLength(4);
    expect(restarted.reviewId).toBe(yes.id);
    await expect(d.accept(post, answer.id)).rejects.toThrow('stale');
    expect(await d.accept(post, yes.id)).toMatchObject({ state: 'done', approved: { message: candidate.revision, hash } });
    const rebuilt = await d.checkout(alice, child);
    expect(rebuilt.prerequisites).toEqual([{ task: post, message: candidate.revision, sha256: hash }]);
    expect(readFileSync(join(rebuilt.cwd, 'receipt.txt'), 'utf8')).toBe('aqua\n');
  } finally { d.cleanup(); }
}, 30000);

test('worker clarification is bound to the current question and acknowledgement loss leaves one reply', async () => {
  const d = setup();
  try {
    const id = await d.code();
    await d.run(alice, 'claim', id);
    const { cwd } = await d.checkout(alice, id);
    const patch = d.patch(cwd, 'receipt.txt', 'fixed\n');
    const first = await d.submit(id, patch);
    const hold = await d.run(bob, 'ask', id, first.revision, 'Color?');
    await expect(d.run(other, 'clarify', id, hold.revision, 'Aqua')).rejects.toThrow('unavailable');
    await expect(d.run(alice, 'clarify', id, first.revision, 'Aqua')).rejects.toThrow('changed');
    const api = d.api(alice); const send = api.post;
    api.post = async (route, options) => { await send(route, options); throw new Error('Lost response'); };
    const args = ['clarify', id, hold.revision, 'Aqua'];
    expect(await forumCommand(await ForumAgent.connect(api, forum), args)).toMatchObject({ state: 'review' });
    await expect(forumCommand(await d.open(alice), args)).rejects.toThrow('changed');
    const current = await d.checkout(bob, id);
    expect(current.discussion).toHaveLength(2);
    const source = d.posts.get(id)!.messages;
    source.at(-1)!.edited_timestamp = 'later';
    await expect(d.accept(id, current.reviewId!)).rejects.toThrow('stale');
    expect((await d.run(alice, 'show', id)).state).toBe('blocked');
    const next = await d.run(alice, 'clarify', id, hold.revision, 'Blue');
    const outcome = await d.run(bob, 'reject', id, next.revision, 'The color is wrong.');
    expect(outcome.state).toBe('claimed');
    const again = await d.submit(id, d.patch(cwd, 'receipt.txt', 'blue\n'));
    const fresh = await d.checkout(bob, id);
    expect(fresh.discussion).toEqual([]);
    expect(fresh.reviewId).toBe(again.revision);
    expect(fresh.submission).toBe(again.revision);
  } finally { d.cleanup(); }
}, 30000);
