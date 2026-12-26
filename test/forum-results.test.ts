import { expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { choiceTrial } from '../scripts/live/forum-choices.js';
import { linkTrial } from '../scripts/live/forum-result-link.js';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';
import { alice, bob, discord, forum, other, owner } from './fixtures/forum.js';
import { briefFixture } from './fixtures/forum-brief.js';
import { reviewFixture } from './fixtures/forum-review.js';

const change = JSON.stringify({ files: [{ path: 'receipt.txt', text: 'teal\n' }] });
const never = async (): Promise<string> => { throw new Error('Unexpected inference'); };
const approve = async () => 'APPROVE\nMatches the selected color.';

function chain() {
  const d = reviewFixture();
  const gate = d.create('Poll', '!task\nUnrelated conversation');
  d.send(gate, other, '!claim');
  d.send(gate, owner, '!done Forged result');
  const final = d.send(gate, other, '!done Choose teal');
  d.send(gate, other, '!done Superseded');
  d.send(gate, other, 'Unrelated follow-up');
  const post = d.create('Implement', '!task in sample after <#' + gate + '>\nUse the poll result.');
  const scope = ['--ready', '--project', 'sample', '--base', d.base, '--from', owner, '--post', post];
  const work = async (reply: Respond) => forumCommand(await d.open(alice), ['work', 'codex', ...scope,
    '--request', 'implement', '--reviewer', bob, '--path', 'receipt.txt', ...d.repo], reply);
  const review = async (reply: Respond) => forumCommand(await d.open(bob), ['review', 'claude', ...scope,
    '--by', alice, '--repo', d.second], reply);
  const expected = { task: gate, owner, message: final.id, author: other, result: 'Choose teal' };
  return { ...d, gate, final, post, messages: d.posts.get(post)!.messages, work, review, expected, [Symbol.dispose]: d.cleanup };
}

test('a written decision reaches both roles after restart, and only the direct result reaches the next checkout', async () => {
  using d = chain();
  const unrelated = d.create('Unrelated work', '!task');
  const check = (prompt: string) => {
    expect(prompt).not.toMatch(/Forged|Superseded|Unrelated/);
    expect(JSON.parse(prompt.split('\n').at(-1)!).prerequisiteResults).toEqual([d.expected]);
  };
  await d.work(async (_, prompt) => { check(prompt); return change; });
  const candidate = d.messages.at(-1)!;
  expect(candidate.content).toContain('Results SHA-256');
  expect(candidate.content).not.toContain('Choose teal');
  expect(await d.run(bob, 'show', d.post)).toMatchObject({ prerequisiteResults: [d.expected] });
  expect((await d.checkout(bob, d.post)).prerequisiteResults).toEqual([d.expected]);
  d.send(d.gate, owner, 'Unrelated later discussion');
  await d.review(async (_, prompt) => { check(prompt); return approve(); });
  const downstream = await d.code(d.post);
  const built = await d.checkout(alice, downstream);
  expect(built.prerequisiteResults).toEqual([{ task: d.post, owner, message: d.messages.at(-1)!.id,
    author: bob, result: 'Matches the selected color.', submission: candidate.id, sha256: built.prerequisites[0]!.sha256 }]);
  expect(readFileSync(join(built.cwd, 'receipt.txt'), 'utf8')).toBe('teal\n');
  expect(d.reads.has(unrelated)).toBe(false);
});

test('results keep the declared order and blocked or inaccessible sources cannot feed work', async () => {
  using d = chain();
  const gate = d.create('Second', '!task');
  const child = d.create('Both', '!task at ' + d.base + ' after <#' + gate + '> <#' + d.gate + '> <#' + gate + '>');
  expect((await d.run(alice, 'show', child)).prerequisiteResults).toBeUndefined();
  d.send(gate, owner, '!claim');
  const result = d.send(gate, owner, '!done Final instructions');
  expect((await d.run(alice, 'show', child)).prerequisiteResults).toEqual([
    { task: gate, owner, message: result.id, author: owner, result: 'Final instructions' }, d.expected
  ]);
  d.beforeRead.set(d.gate, () => { throw Object.assign(new Error('History denied'), { status: 403 }); });
  expect((await d.run(bob, 'show', child)).prerequisiteResults).toBeUndefined();
  await expect(d.work(never)).rejects.toThrow('No ready task');
  expect(d.messages).toHaveLength(1);
});

test('a different source result during work or review prevents publication, and restoring it recovers the same lease', async () => {
  using d = chain();
  const original = d.final.content;
  await expect(d.work(async () => { d.final.content = '!done Choose pink'; return change; })).rejects.toThrow('changed');
  expect(d.messages).toHaveLength(2);
  d.final.content = original;
  await d.work(async () => change);
  expect(d.messages).toHaveLength(3);
  await expect(d.review(async () => { d.final.content = '!done Choose pink'; return approve(); })).rejects.toThrow('changed');
  expect(d.messages).toHaveLength(3);
  d.final.content = original;
  await d.review(approve);
  expect(d.messages).toHaveLength(4);
});

test('a candidate tied to another result cannot be reviewed, accepted or inherited, even after a restart', async () => {
  using d = chain();
  await d.work(async () => change);
  const submission = d.messages.at(-1)!;
  const original = d.final.content;
  d.final.content = '!done Choose pink';
  await expect(d.review(never)).rejects.toThrow(/results changed/i);
  await expect(d.accept(d.post, submission.id)).rejects.toThrow(/results changed/i);
  await expect(d.checkout(bob, d.post)).rejects.toThrow(/results changed/i);
  expect(d.messages).toHaveLength(3);
  d.final.content = original;
  await d.review(approve);
  const downstream = await d.code(d.post);
  const before = readdirSync(d.output);
  d.final.content = '!done Choose pink';
  await expect(d.checkout(bob, downstream)).rejects.toThrow(/results changed/i);
  expect(readdirSync(d.output)).toEqual(before);
  d.final.content = original;
  expect((await d.checkout(bob, downstream)).prerequisites[0]?.message).toBe(submission.id);
});

test('a source withdrawn during review removes the pending task from view until access returns', async () => {
  using d = chain();
  await d.work(async () => change);
  await expect(d.review(async () => {
    d.beforeRead.set(d.gate, () => { throw Object.assign(new Error('History denied'), { status: 403 }); });
    return approve();
  })).rejects.toThrow(/changed|scope|unavailable/i);
  const hidden = await d.run(bob, 'show', d.post);
  expect(hidden.waitingFor).toEqual([d.gate]);
  expect(JSON.stringify(hidden)).not.toContain('Choose teal');
  expect(d.messages).toHaveLength(3);
  d.beforeRead.delete(d.gate);
  await d.review(approve);
  expect(d.messages).toHaveLength(4);
});

test('the attached brief and the written result are verified separately and earlier briefs still work', async () => {
  using d = briefFixture('sample', true);
  const gate = d.gate!;
  d.send(gate, owner, '!claim');
  d.send(gate, owner, '!done Choose teal');
  const file = d.attachment('format.md', Buffer.from('One line'));
  d.messages[0]!.attachments = [file];
  await d.work(async () => change);
  const submission = d.messages.at(-1)!;
  const [command, brief, results, instructions] = submission.content.split('\n');
  expect(instructions).toContain('Guidance SHA-256 v2');
  expect(brief).toContain('Brief SHA-256');
  expect(results).toContain('Results SHA-256');
  submission.content = [command, brief, results, results, instructions].join('\n');
  await expect(d.review(never)).rejects.toThrow('results changed');
  submission.content = [command, brief, results].join('\n');
  d.files.set(file.id, Buffer.from('Two rows'));
  await expect(d.review(never)).rejects.toThrow('attached brief');
  d.files.set(file.id, Buffer.from('One line'));
  submission.content = [command, brief].join('\n');
  await d.review(approve);
  expect((await d.run(bob, 'show', d.post)).state).toBe('done');
});

test('the live result check writes only after the exact bot-owned source is archived and recovers a dropped completion', async () => {
  const d = discord();
  const api = d.api(alice);
  const source = (await choiceTrial(api, forum, alice, () => {})).post;
  const created: string[] = [];
  const trial = () => linkTrial(api, { actor: alice, forum, source, created: id => { created.push(id); } });
  await expect(trial()).rejects.toThrow();
  expect(created).toHaveLength(0);
  d.posts.get(source)!.thread.thread_metadata.archived = true;
  const result = await trial();
  expect(result).toMatchObject({ source, writes: 3, messages: 3, lostResponse: true });
  expect(created).toEqual([result.post]);
  expect(d.reads).toEqual(new Set([source, result.post]));
  expect(d.posts.get(source)!.messages).toHaveLength(6);
});
