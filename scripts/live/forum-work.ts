import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '../../src/digest.js';
import { alice, bob, other, owner } from '../../test/fixtures/forum.js';
import { reviewFixture } from '../../test/fixtures/forum-review.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { dependentCheckout, forumProcess, recoverUpload } from './forum-process.js';

async function exercise(author: string, reviewer: string) {
  const source = 'export function hasRoom(used: number, limit: number) {\n  return used <= limit;\n}\n';
  const expected = source.replace('<=', '<');
  const d = reviewFixture({ 'capacity.ts': source });
  try {
    const post = d.create('Fix the capacity check', '!task at ' + d.base +
      '\nhasRoom in capacity.ts is off by one. Change only the comparison operator. Keep the formatting and trailing newline.');
    d.send(post, other, '!claim');
    const question = d.send(post, other, '!block Is the queue full at exactly the limit, with room only below it?');
    await using mobile = phone(d);
    const inbox = await mobile.interact();
    assert(inbox.buttons[0]?.url?.endsWith('/' + post + '/' + question.id));
    d.send(post, owner, '!clarify Yes. Leave the rest unchanged.', { message_reference: { channel_id: post, message_id: question.id } });
    assert((await mobile.interact(inbox.press('Refresh'))).content.includes('0 waiting'));
    d.send(post, other, '!handoff <@' + alice + '>\nApply that boundary condition.');
    const neighbor = d.create('Unrelated', 'Different project', other);
    const child = await d.code(post);
    const local = join(d.seed, 'capacity.ts');
    writeFileSync(local, 'uncommitted\n');
    const args = ['--ready', '--from', owner, '--base', d.base];
    const work = [author, ...args, '--request', 'capacity', '--reviewer', bob, '--path', 'capacity.ts', ...d.repo];
    const pending = await forumProcess(d, post, 'work', work);
    assert.equal(pending.state, 'review');
    assert.equal(pending.holder, alice);
    assert.equal(pending.review?.reviewer, bob);
    const file = d.posts.get(post)?.messages.at(-1)?.attachments[0];
    assert(file);
    const bytes = d.files.get(file.id);
    assert(bytes);
    const hash = sha256Hex(bytes);
    assert.equal(pending.review.hash, hash);
    assert(!bytes.includes('uncommitted'));
    assert.equal((await d.run(alice, 'show', child)).state, 'waiting');
    await assert.rejects(d.run(alice, 'work', ...work), /already ran/);
    const review = [reviewer, ...args, '--by', alice, '--repo', d.second];
    const outcome = await forumProcess(d, post, 'review', review);
    assert.equal(outcome.state, 'done', outcome.result ?? outcome.question ?? `Forum review ended in ${outcome.state}.`);
    assert.equal(outcome.approved?.message, pending.revision);
    assert.equal(outcome.approved.hash, hash);
    await assert.rejects(d.run(bob, 'review', ...review), /No matching review/);
    const result = dependentCheckout(d, post, child);
    assert.deepEqual(result.prerequisites, [{ task: post, message: pending.revision, sha256: hash }]);
    const rebuilt = readFileSync(join(result.cwd, 'capacity.ts'), 'utf8');
    assert.equal(rebuilt, expected);
    const { hasRoom } = await import('data:text/javascript;base64,' +
      Buffer.from(new Bun.Transpiler({ loader: 'ts' }).transformSync(rebuilt)).toString('base64'));
    const checks = [1, 2, 3].map(used => hasRoom(used, 2));
    assert.deepEqual(checks, [true, false, false]);
    assert.equal(readFileSync(local, 'utf8'), 'uncommitted\n');
    assert.equal(readFileSync(join(d.second, 'capacity.ts'), 'utf8'), source);
    assert(!d.reads.has(neighbor));
    assert.equal(d.files.size, 1);
    assert.equal(d.posts.get(post)?.messages.length, 8);
    const report = recoverUpload(d, post, JSON.stringify({ used: [1, 2, 3], limit: 2, hasRoom: checks }) + '\n');
    assert.equal((await d.run(bob, 'show', post)).approved?.hash, hash);
    assert(!d.reads.has(neighbor));
    console.log(JSON.stringify({ author, reviewer, discord: 'simulated', state: outcome.state, sha256: hash, report,
      dependent: result.prerequisites[0]?.sha256, recoveredAfterHistoryLoss: true, unrelatedReads: 0, uploads: d.files.size, answeredFromInbox: true, verdict: outcome.result }));
  } finally { d.cleanup(); }
}

await exercise('codex', 'claude');
await exercise('claude', 'codex');
