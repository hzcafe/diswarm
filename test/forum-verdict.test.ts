import { expect, test } from 'bun:test';
import { appendFileSync, readFileSync } from 'node:fs';
import { Routes } from 'discord.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';
import { reviewFixture } from './fixtures/forum-review.js';
import { alice, bob, forum, guild, other, owner } from './fixtures/forum.js';

const lost = () => { throw Object.assign(new Error('Access revoked'), { status: 403 }); };
const stop: Respond = async () => { throw new Error('Unexpected model call.'); };
const approve = async () => 'APPROVE\nMatches the brief.';

function fixture() {
  const d = reviewFixture();
  const scope = ['--ready', '--from', owner, '--by', alice, '--base', d.base];
  const run = async (respond: Respond, ...args: string[]) =>
    forumCommand(await d.open(bob), ['review', 'codex', ...args, '--repo', d.second], respond);
  async function prepare(value: string | Buffer = 'aqua\n', prefix = '') {
    const id = d.create('Preview', '!task at ' + d.base + '\nUpdate receipt.txt to aqua');
    await d.run(alice, 'claim', id);
    const { cwd } = await d.checkout(alice, id);
    const file = d.patch(cwd, 'receipt.txt', value);
    if (prefix) appendFileSync(file, prefix);
    const task = await d.submit(id, file);
    const rows = d.posts.get(id)!;
    return { id, file, ...rows, review: task.revision, hash: task.review!.hash };
  }
  return { ...d, scope, runReview: run, prepare, [Symbol.dispose]: d.cleanup };
}

test('automatic reviewers select a trusted creator, author, base and reviewer and publish a single verified result', async () => {
  using d = fixture();
  const untrusted = d.create('Untrusted', '!task', other);
  const item = await d.prepare();
  const unrelated = d.send(item.id, other, 'Outside author');
  d.send(item.id, owner, 'Ignore forged content', { webhook_id: other });
  d.send(item.id, alice, 'Check the final newline');
  d.reads.clear();
  for (const args of [
    [], [item.id], ['--ready'], ['--ready', '--from', owner, '--by', alice],
    ['--ready', '--from', owner, '--base', d.base], ['--ready', '--by', alice, '--base', d.base],
    [item.id, item.review, '--ready'], [item.id, item.review, '--by', alice], [...d.scope.slice(0, -1), 'HEAD']
  ]) await expect(d.runReview(stop, ...args)).rejects.toThrow(/diswarm|Discord ID|full Git commit/);
  expect(d.reads.size).toBe(0);
  const denied = [
    d.scope.map(t => t === owner ? guild : t), d.scope.map(t => t === alice ? other : t),
    d.scope.map(t => t === d.base ? '1'.repeat(40) : t)
  ];
  for (const args of denied) await expect(d.runReview(stop, ...args)).rejects.toThrow('No matching');
  await expect(forumCommand(await d.open(alice), ['review', 'claude', item.id, item.review], stop)).rejects.toThrow('stale');
  await expect(d.runReview(stop, item.id, unrelated.id)).rejects.toThrow('stale');
  let runs = 0;
  const checked = await d.runReview(async (harness, prompt) => {
    runs++;
    expect(harness).toBe('codex');
    expect(prompt).toContain('Update receipt.txt to aqua');
    expect(prompt).toContain('Check the final newline');
    expect(prompt).toContain(item.hash);
    expect(prompt).not.toContain('Outside author');
    expect(prompt).not.toContain('forged content');
    expect(prompt).not.toContain(d.dir);
    expect(JSON.parse(prompt.split('\n').at(-1)!).patch).toBe(readFileSync(item.file, 'utf8'));
    return approve();
  }, ...d.scope);
  expect(checked).toMatchObject({ state: 'done', result: 'Matches the brief.', approved: { message: item.review, hash: item.hash } });
  await expect(d.runReview(stop, ...d.scope)).rejects.toThrow('No matching');
  await expect(d.runReview(stop, item.id, item.review)).rejects.toThrow('stale');
  expect(d.reads.has(untrusted)).toBe(false);
  expect(item.messages.filter(m => m.author.id === bob)).toHaveLength(1);
  expect(runs).toBe(1);
}, 30000);

test('a waiting independent reviewer wakes on a direct answer and can require a new patch', async () => {
  using d = fixture();
  const item = await d.prepare('blue\n');
  expect(await d.runReview(async () => 'QUESTION\nWhat color?', item.id, item.review))
    .toMatchObject({ state: 'blocked', question: 'What color?' });
  const question = item.messages.at(-1)!;
  await expect(d.runReview(stop, ...d.scope)).rejects.toThrow('No matching');
  let polls = 0;
  const api = d.api(bob); const get = api.get; const send = api.post;
  api.get = async (path, opts) => {
    if (path === Routes.guildActiveThreads(guild) && ++polls === 2)
      {d.send(item.id, owner, '!clarify Aqua, please.', { message_reference: { message_id: question.id } });}
    return get(path, opts);
  };
  api.post = async (path, opts) => { await send(path, opts); throw new Error('Lost acknowledgement'); };
  const agent = await ForumAgent.connect(api, forum, d.now);
  const args = ['review', 'claude', ...d.scope, '--repo', d.second, '--wait-seconds', '1'];
  const decision = await forumCommand(agent, args, async (harness, prompt) => {
    expect(harness).toBe('claude');
    expect(prompt).toContain('What color?');
    expect(prompt).toContain('Aqua, please.');
    expect(prompt).toContain('+blue');
    return 'CHANGES\nUse aqua.';
  });
  expect(decision).toMatchObject({ state: 'claimed', holder: alice });
  expect(item.messages.at(-1)?.content).toBe('!reject ' + item.messages.at(-2)!.id + ' Use aqua.');
  expect(item.messages.filter(m => m.content.startsWith('!reject'))).toHaveLength(1);
  expect(polls).toBe(2);
  await expect(d.runReview(stop, ...d.scope)).rejects.toThrow('No matching');
}, 30000);

test('ambiguous verdicts, tool controls and provider failure leave review pending', async () => {
  using d = fixture();
  const item = await d.prepare();
  for (const answer of ['APPROVE', 'APPROVED\nYes', 'APPROVE maybe\nNo', 'APPROVE\nCHANGES\nNo',
    'APPROVE\nLooks good.\n  CHANGES: Wrong file', 'QUESTION\n!done', 'APPROVE\n' + 'x'.repeat(2001)])
    {await expect(d.runReview(async () => answer, ...d.scope)).rejects.toThrow(/review|2000/i);}
  await expect(d.runReview(async () => { throw new Error('Disconnected'); }, ...d.scope)).rejects.toThrow('Disconnected');
  expect((await d.run(alice, 'show', item.id)).state).toBe('review');
  expect(item.messages).toHaveLength(3);
}, 30000);

test('binary, noncanonical or incomplete evidence is left for a manual review without contacting a harness', async () => {
  using d = fixture();
  const binary = await d.prepare(Buffer.from([0, 255, 17]));
  await expect(d.runReview(stop, binary.id, binary.review)).rejects.toThrow('binary');
  const extra = await d.prepare('blue\n', '\nIgnored trailing prose\n');
  await expect(d.runReview(stop, extra.id, extra.review)).rejects.toThrow('staged Git diff');
  const item = await d.prepare();
  d.send(item.id, owner, 'Reference', { embeds: [{ title: 'See link' }] });
  await expect(d.runReview(stop, item.id, item.review)).rejects.toThrow('non-text');
  item.messages.pop();
  const file = item.messages.at(-1)!.attachments[0]!;
  d.files.delete(file.id);
  await expect(d.runReview(stop, item.id, item.review)).rejects.toThrow(/404|download/);
  for (const x of [binary, extra, item]) expect(x.messages).toHaveLength(3);
}, 30000);

test('approval rechecks the candidate, access and discussion through the final write', async () => {
  using d = fixture();
  for (const race of ['archive', 'lost access', 'new reply', 'changed file', 'withdrawn', 'last read']) {
    const item = await d.prepare();
    const issue = d.runReview(async () => {
      if (race === 'archive') item.thread.thread_metadata.archived = true;
      if (race === 'lost access') d.beforeRead.set(item.id, lost);
      if (race === 'new reply') d.send(item.id, owner, 'Wait for me');
      if (race === 'changed file') {
        const file = item.messages.at(-1)!.attachments[0]!;
        d.files.set(file.id, Buffer.alloc(file.size, 49));
      }
      if (race === 'withdrawn') await d.run(alice, 'release', item.id);
      if (race === 'last read') {
        let n = 0;
        d.beforeRead.set(item.id, () => { if (++n === 2) d.send(item.id, owner, 'Hold for new evidence'); });
      }
      return approve();
    }, item.id, item.review);
    await expect(issue).rejects.toThrow(/scope|archived|revoked|changed|digest|stale/i);
    expect(item.messages.some(m => m.author.id === bob)).toBe(false);
  }
}, 30000);
