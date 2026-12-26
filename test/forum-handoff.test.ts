import { expect, test } from 'bun:test';
import { handoffTrial } from '../scripts/live/forum-handoff.js';
import { ForumAgent } from '../src/forum-agent.js';
import type { ForumMessage } from '../src/forum-api.js';
import { forumCommand } from '../src/forum-cli.js';
import { alice, bob, forum, owner } from './fixtures/forum.js';
import { reviewFixture } from './fixtures/forum-review.js';

type After = (message: ForumMessage) => Promise<void> | void;

function team() {
  const d = reviewFixture();
  const post = d.create('Receipt', '!task at ' + d.base + '\nSet receipt.txt to the chosen color.');
  const messages = d.posts.get(post)!.messages;
  const args = ['--ready', '--from', owner, '--base', d.base, '--post', post];
  const work = ['work', 'codex', ...args, '--request', 'color', '--path', 'receipt.txt', '--reviewer', bob, ...d.repo];
  const review = ['review', 'claude', ...args, '--by', alice, '--repo', d.second];
  const worker = (id: string, after: After, lost = false) => {
    const api = d.api(id); const send = api.post;
    api.post = async (route, options) => {
      const sent = await send(route, options);
      const message = messages.at(-1)!;
      await after(message);
      if (lost) throw new Error('Lost response');
      return sent;
    };
    return ForumAgent.connect(api, forum, d.now);
  };
  const clarify = (id: string) => d.send(post, owner, '!clarify Aqua', { message_reference: { channel_id: post, message_id: id } });
  return { ...d, post, messages, worker, work, review, clarify, [Symbol.dispose]: d.cleanup };
}

const aqua = JSON.stringify({ files: [{ path: 'receipt.txt', text: 'aqua\n' }] });

test('the handoff pilot checks the separate worker before creating a task', async () => {
  using d = team();
  const agent = await d.open(bob);
  const options = { dir: d.dir, worker: alice, harness: 'codex' as const, created() { throw new Error('Unexpected task'); },
    run: async () => d.run(bob, 'whoami') };
  await expect(handoffTrial(agent, options)).rejects.toThrow('Wrong worker');
  await expect(handoffTrial(agent, { ...options, worker: bob })).rejects.toThrow('distinct responder');
  expect([...d.posts.keys()]).toEqual([d.post]);
  expect(d.reads.size).toBe(0);
});

test.each(['success', 'corrupt', 'wrong content', 'withdrawn', 'wrong receipt', 'duplicate'])(
  'the handoff pilot checks actual Discord evidence and both replays with %s', async scenario => {
    using d = team();
    if (scenario === 'success') d.tags.push({ name: 'Diswarm chat', id: '700000000000000001' });
    const agent = await d.open(bob);
    let post = ''; let turns = 0; let reviews = 0; let calls = 0;
    const run = async (args: string[]) => {
      const result = await forumCommand(await d.open(alice), args, async () => {
        turns++;
        return scenario === 'wrong content' ? aqua.replace('aqua', 'blue') : aqua;
      });
      if (args[0] === 'whoami') return result;
      const messages = d.posts.get(post)!.messages;
      if (++calls === 1) {
        const submission = messages.at(-1)!;
        const id = submission.attachments[0]!.id;
        if (scenario === 'corrupt') d.files.set(id, Buffer.alloc(d.files.get(id)!.length));
        if (scenario === 'withdrawn') messages.pop();
        if (scenario === 'wrong receipt') return { receipts: [], used: 1, reason: 'limit' };
      } else if (scenario === 'duplicate') d.send(post, alice, 'Duplicate submission');
      return result;
    };
    const trial = handoffTrial(agent, { dir: d.dir, worker: alice, harness: 'codex', run, created: id => { post = id; },
      respond: async (harness, prompt) => {
        expect(harness).toBe('claude');
        expect(prompt).toContain('+aqua');
        reviews++;
        return 'APPROVE\nThe receipt is correct.';
      } });
    if (scenario === 'success') {
      const result = await trial;
      expect(result).toMatchObject({ post, worker: alice, reviewer: bob, state: 'done', replayWrites: 0 });
      expect(d.posts.get(post)!.messages).toHaveLength(4);
      expect(calls).toBe(2);
    } else await expect(trial).rejects.toThrow();
    expect(turns).toBe(1);
    expect(reviews).toBe(['success', 'duplicate'].includes(scenario) ? 1 : 0);
    expect(d.reads).toEqual(new Set([post]));
    expect(d.files.size).toBe(1);
  }, 20000);

test.each(['returned', 'lost'])('fast phone reply and verdict confirm the exact writes when the response is %s', async response => {
  using d = team();
  const author = await d.worker(alice, async m => {
    if (m.content.startsWith('!block ')) d.clarify(m.id);
    if (m.content.startsWith('!submit ')) await d.accept(d.post, m.id);
  }, response === 'lost');
  const prompts: string[] = [];
  const result = await forumCommand(author, [...d.work, '--limit', '3'], async (_, prompt) => {
    prompts.push(prompt);
    return prompts.length === 1 ? JSON.stringify({ question: 'Which color?' }) : aqua;
  });
  expect(prompts[1]).toContain('!clarify Aqua');
  expect(result).toMatchObject({ used: 2, reason: 'closed', receipts: [
    { state: 'blocked', revision: d.messages[2]!.id }, { state: 'review', revision: d.messages[5]!.id }
  ] });
  expect(d.messages).toHaveLength(7);
  expect(d.files.size).toBe(1);
  expect((await d.run(alice, 'show', d.post)).approved?.message).toBe(d.messages[5]!.id);
}, 20000);

test('a reviewer survives an answer and a corrected submission arriving before its receipts', async () => {
  using d = team();
  await forumCommand(await d.open(alice), d.work, async () => aqua.replace('aqua', 'blue'));
  const reviewer = await d.worker(bob, async m => {
    if (m.content.startsWith('!ask ')) d.clarify(m.id);
    if (m.content.startsWith('!reject ')) await forumCommand(await d.open(alice), [...d.work, '--limit', '2'], async () => aqua);
  }, true);
  const replies = ['QUESTION\nWhich color?', 'CHANGES\nUse aqua', 'APPROVE\nCorrect color'];
  const result = await forumCommand(reviewer, [...d.review, '--limit', '4'], async () => replies.shift()!);
  expect(result).toMatchObject({ reason: 'closed', receipts: [
    { state: 'blocked', revision: d.messages[3]!.id }, { state: 'ready', revision: d.messages[5]!.id },
    { state: 'done', revision: d.messages[8]!.id }
  ] });
  expect(d.messages).toHaveLength(9);
  expect(d.files.size).toBe(2);
  expect((await d.run(alice, 'show', d.post)).approved?.message).toBe(d.messages[7]!.id);
}, 20000);

test.each(['claim', 'renew'])('a released %s cannot give an old worker authority', async action => {
  using d = team();
  const actor = await d.worker(alice, m => {
    if (m.content.startsWith('!' + action)) d.send(d.post, owner, '!release');
  });
  const args = action === 'renew'
    ? ['renew', d.post, '--claim', (await d.run(alice, 'claim', d.post, '--lease-seconds', '30')).revision]
    : ['claim', d.post, '--lease-seconds', '30'];
  await expect(forumCommand(actor, args)).rejects.toThrow('unconfirmed');
  const next = await d.run(bob, 'claim', d.post, '--lease-seconds', '30');
  expect(next.holder).toBe(bob);
});

test('a busy worker skips a competing claim that already handed off before the losing write returned', async () => {
  using d = team();
  const next = d.create('Next', '!task');
  const api = d.api(alice); const send = api.post;
  let race = true;
  api.post = async (route, options) => {
    if (!race) return send(route, options);
    race = false;
    const held = await d.run(bob, 'claim', d.post, '--lease-seconds', '30');
    const result = await send(route, options);
    await d.run(bob, 'block', d.post, 'Which color?', '--claim', held.revision);
    return result;
  };
  const worker = await ForumAgent.connect(api, forum, d.now);
  const args = ['claim', '--ready', '--from', owner, '--request', 'victory'];
  const result = await forumCommand(worker, args);
  expect(result).toMatchObject({ id: next, holder: alice });
  expect(await forumCommand(worker, args)).toEqual(result);
  expect((await d.run(alice, 'show', d.post)).state).toBe('blocked');
  expect(d.posts.get(next)!.messages).toHaveLength(2);
});

test.each(['deleted', 'edited', 'wrong parent', 'wrong author', 'wrong receipt'])('question receipt fails validation after a change to the control (%s)', async event => {
  using d = team();
  const held = await d.run(alice, 'claim', d.post);
  const api = d.api(alice); const send = api.post;
  api.post = async (route, options) => {
    const result = await send(route, options);
    const question = d.messages.at(-1)!;
    const answer = d.clarify(question.id);
    if (event === 'deleted') d.messages.splice(-2, 1);
    if (event === 'edited') question.edited_timestamp = new Date().toISOString();
    if (event === 'wrong parent') question.message_reference = { message_id: d.post };
    if (event === 'wrong author') question.author.id = bob;
    return event === 'wrong receipt' ? answer : result;
  };
  const worker = await ForumAgent.connect(api, forum, d.now);
  expect(d.messages.at(-1)).toMatchObject({ id: held.revision });
  await expect(forumCommand(worker, ['block', d.post, 'Color?'])).rejects.toThrow(/unconfirmed|different command/);
});

test.each(['withdrawn', 'replaced', 'corrupt', 'rotated'])('submitted patch read-back after a fast rejection checks %s evidence', async event => {
  using d = team();
  const worker = await d.worker(alice, async m => {
    if (!m.content.startsWith('!submit ')) return;
    const file = m.attachments[0]!;
    await d.run(bob, 'reject', d.post, m.id, 'More tests');
    let reads = 0;
    d.beforeRead.set(d.post, () => {
      if (++reads !== 2) return;
      if (event === 'withdrawn') d.messages.splice(-2, 1);
      if (event === 'corrupt') d.files.set(file.id, Buffer.alloc(file.size));
      if (event === 'replaced') {
        d.files.set(owner, d.files.get(file.id)!);
        file.url = file.url.replace(file.id, owner);
        file.id = owner;
      }
      if (event === 'rotated') file.url += '?hm=renewed';
    });
  });
  const result = forumCommand(worker, d.work, async () => aqua);
  if (event !== 'rotated') await expect(result).rejects.toThrow(/evidence|digest/);
  else expect(await result).toMatchObject({ state: 'ready', revision: d.messages.at(-1)!.id, receipt: { state: 'review', revision: d.messages.at(-2)!.id } });
}, 20000);

test('a verdict before the attachment read-back changes the current state while preserving the author’s receipt', async () => {
  using d = team();
  const writer = await d.worker(alice, m => {
    if (!m.content.startsWith('!submit ')) return;
    let reads = 0;
    d.beforeRead.set(d.post, () => {
      if (++reads === 2) {d.send(d.post, bob, '!reject ' + m.id + ' Add tests', {
        message_reference: { channel_id: d.post, message_id: m.id }
      });}
    });
  });
  const result = await forumCommand(writer, d.work, async () => aqua);
  expect(result).toMatchObject({ state: 'ready', revision: d.messages[3]!.id, receipt: { state: 'review', revision: d.messages[2]!.id } });
  expect(d.files.size).toBe(1);
});
