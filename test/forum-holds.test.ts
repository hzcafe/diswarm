import { expect, test } from 'bun:test';
import { pauseTrial } from '../scripts/live/forum-holds.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { alice, bob, discord, forum, inboxBot, other, owner } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { reviewFixture } from './fixtures/forum-review.js';

const reply = (message_id: string) => ({ message_reference: { message_id } });
const assign = (target: string) => '!assign <@' + target + '>';

test('the creator holds an unclaimed task without creating an Inbox question or losing its assignment and dependencies', async () => {
  const d = discord();
  const gate = d.create('Prerequisite', '!task', other);
  const post = d.create('Draft', '!task via <@' + inboxBot + '>');
  const hold = d.send(post, owner, '!hold Waiting for a build');
  d.send(post, owner, assign(alice));
  d.send(post, owner, '!needs <#' + gate + '>');
  const state = await d.run(alice, 'show', post);
  expect(state).toMatchObject({ state: 'blocked', assignee: alice, hold: { id: hold.id, reason: 'Waiting for a build' }, waitingFor: [gate] });
  expect(state.question).toBeUndefined();
  expect(state.decisions).toBeUndefined();
  await using ui = phone(d, { bot: inboxBot, allowAnswers: true });
  expect((await ui.interact()).content).toContain('0 waiting');
  for (const text of ['!resume', '!hold Override', '!release']) d.send(post, owner, text);
  d.send(post, owner, '!resume', reply(post));
  d.send(post, owner, '!resume\nThis still needs a reference');
  d.send(post, owner, '!resume', { ...reply(hold.id), edited_timestamp: 'edited' });
  d.send(post, owner, '!resume', { message_reference: { message_id: hold.id, channel_id: gate } });
  d.send(post, other, '!resume', reply(hold.id));
  d.send(post, owner, '!clarify Looks fine', reply(hold.id));
  expect((await d.run(bob, 'show', post)).revision).toBe(state.revision);
  d.send(post, owner, '!resume', reply(hold.id));
  expect(await d.run(bob, 'show', post)).toMatchObject({ state: 'waiting', assignee: alice, waitingFor: [gate] });
  const second = d.send(post, owner, '!hold Review release timing');
  d.send(gate, other, '!claim');
  d.send(gate, other, '!done Built');
  d.send(post, owner, '!resume', reply(hold.id));
  await expect(d.run(alice, 'claim', '--ready', '--from', owner)).rejects.toThrow('No ready task');
  const held = (await d.run(alice, 'inbox')).items.find(m => m.id === post);
  expect(held).toMatchObject({ state: 'blocked', hold: { id: second.id }, waitingFor: [] });
  d.send(post, owner, '!resume', reply(second.id));
  const claimed = await d.run(alice, 'claim', '--ready', '--from', owner);
  expect(claimed.id).toBe(post);
  expect(claimed.hold).toBeUndefined();
});

test('hold and resume confirmations survive dropped replies and reject stale versions without another write', async () => {
  const d = discord();
  const post = d.create('Decision', '!task', alice);
  const rows = d.posts.get(post)!.messages;
  const transport = d.api(alice); const send = transport.post;
  transport.post = async (...args) => { await send(...args); throw new Error('Lost acknowledgement'); };
  const run = async (...args: string[]) => forumCommand(await ForumAgent.connect(transport, forum, d.now), args);
  await expect(run('hold', post, 'Review', '--version', post)).resolves.toMatchObject({ state: 'blocked' });
  const hold = rows.at(-1)!.id;
  await d.run(alice, 'assign', post, bob, '--version', hold);
  await expect(run('assign', post, '--version', hold)).rejects.toThrow('changed');
  await expect(run('resume', post)).rejects.toThrow('hold');
  await expect(run('resume', post, post)).rejects.toThrow('changed');
  await expect(run('resume', post, hold)).resolves.toMatchObject({ state: 'ready', assignee: bob });
  expect(rows.at(-1)?.message_reference?.message_id).toBe(hold);
  await expect(run('hold', post, 'Retry', '--version', post)).rejects.toThrow('changed');
  await expect(run('resume', post, hold)).rejects.toThrow('changed');
  expect(rows).toHaveLength(4);
});

test('invalid controls, claims and terminal states fence a hold, and a lapsed lease permits one', async () => {
  const d = discord();
  const post = d.create('Check', '!task', alice);
  d.send(post, owner, '!hold Not mine');
  d.send(post, alice, '!hold Edited', { ...reply(post), edited_timestamp: 'edited' });
  d.send(post, alice, '!hold Webhook', { ...reply(post), webhook_id: other });
  d.send(post, alice, '!hold ', reply(post));
  await expect(d.run(bob, 'hold', post, 'Not mine')).rejects.toThrow('unavailable');
  const claim = await d.run(bob, 'claim', post, '--lease-seconds', '30');
  await expect(d.run(alice, 'hold', post, 'Already claimed')).rejects.toThrow('unavailable');
  d.advance(31000);
  const paused = await d.run(alice, 'hold', post, 'Pause after expiry');
  d.send(post, bob, '!done Late', reply(claim.revision));
  expect(await d.run(bob, 'show', post)).toMatchObject({ state: 'blocked', revision: paused.revision });
  const ended = await d.run(alice, 'cancel', post, 'Retire');
  expect(ended.state).toBe('cancelled');
  expect(ended.hold).toBeUndefined();
  await expect(d.run(alice, 'hold', post, 'Too late')).rejects.toThrow('unavailable');
});

test.each(['assign', 'handoff', 'release'])('a work question survives %s and still gets exactly one attributed answer', async action => {
  const d = discord();
  const post = d.create('Phone', '!task via <@' + inboxBot + '>');
  await d.run(alice, 'claim', post);
  const question = await d.run(alice, 'block', post, 'Preview?', '--option', 'Still', '--option', 'GIF');
  await using ui = phone(d, { bot: inboxBot, allowAnswers: true });
  const preview = async () => {
    const list = await ui.interact();
    const choices = await ui.interact(list.press('Answer 1'));
    return ui.interact(...choices.select('Still'));
  };
  const stale = await preview();
  if (action === 'assign') d.send(post, owner, assign(bob));
  else if (action === 'handoff') await d.run(alice, 'handoff', post, bob, 'Please finish.');
  else await d.run(alice, 'release', post);
  const pending = await d.run(bob, 'show', post);
  expect(pending).toMatchObject({ state: 'blocked', decisions: [{ id: question.revision, pending: true }] });
  expect(pending.holder).toBeUndefined();
  await expect(d.run(bob, 'claim', post)).rejects.toThrow('unavailable');
  expect((await ui.interact(stale.press('Post answer'))).content).toContain('unavailable');
  const confirm = (await preview()).press('Post answer');
  expect((await ui.interact(confirm)).content).toContain('Answer posted');
  expect((await ui.interact(confirm)).content).toContain('Answer posted');
  const answered = await d.run(bob, 'show', post);
  expect(answered.state).toBe('ready');
  expect(answered.messages.filter(m => m.author === inboxBot)).toMatchObject([{ replyTo: question.revision }]);
  expect((await d.run(bob, 'claim', post)).state).toBe('claimed');
});

test('a replacement author takes a rejected patch only after the creator answers and the reviewer decides', async () => {
  const d = reviewFixture();
  try {
    const post = d.create('Review', '!task at ' + d.base);
    await d.run(alice, 'claim', post);
    const { cwd } = await d.checkout(alice, post);
    const candidate = await d.submit(post, d.patch(cwd, 'receipt.txt', 'aqua\n'));
    const hold = await d.run(bob, 'ask', post, candidate.revision, 'Which color?');
    d.send(post, owner, assign(other));
    const view = await d.run(bob, 'show', post);
    expect(view).toMatchObject({ state: 'blocked', holder: alice, assignee: other,
      questionId: hold.revision, review: { reviewer: bob, message: candidate.revision } });
    await expect(d.run(other, 'claim', post)).rejects.toThrow('unavailable');
    d.send(post, owner, '!clarify Teal please.', reply(hold.revision));
    const latest = await d.run(bob, 'show', post);
    expect(latest).toMatchObject({ state: 'review', review: { message: candidate.revision } });
    await expect(d.accept(post, candidate.revision)).rejects.toThrow('stale');
    const rejected = await d.run(bob, 'reject', post, latest.revision, 'Use teal');
    expect(rejected).toMatchObject({ state: 'ready', assignee: other });
    await expect(d.run(alice, 'claim', post)).rejects.toThrow('unavailable');
    expect((await d.run(other, 'claim', post)).holder).toBe(other);
  } finally { d.cleanup(); }
});

test('a creator who is also a bot can explicitly resume a worker question after reassignment', async () => {
  const d = discord();
  const post = d.create('Phone', '!task', alice);
  await d.run(bob, 'claim', post);
  const blocked = await d.run(bob, 'block', post, 'Which version?');
  const edit = await d.run(alice, 'assign', post, other);
  expect(edit.state).toBe('blocked');
  const ready = await d.run(alice, 'resume', post);
  expect(ready).toMatchObject({ state: 'ready', assignee: other });
  expect((await d.run(bob, 'show', post)).decisions).toMatchObject([{ id: blocked.revision, pending: false }]);
});

test('a stale resume reply cannot lift a later worker question or a second hold', async () => {
  const d = discord();
  const post = d.create('Task', '!task');
  const first = d.send(post, owner, '!hold Pause');
  d.send(post, owner, '!resume', reply(first.id));
  await d.run(bob, 'claim', post);
  const next = await d.run(bob, 'block', post, 'Ready?');
  d.send(post, owner, '!resume', reply(first.id));
  expect(await d.run(bob, 'show', post)).toMatchObject({ state: 'blocked', questionId: next.revision });
  d.send(post, owner, '!resume', reply(next.revision));
  await d.run(bob, 'release', post);
  const again = d.send(post, owner, '!hold Review');
  d.send(post, owner, '!resume', reply(next.revision));
  expect((await d.run(bob, 'show', post)).hold).toEqual({ id: again.id, reason: 'Review' });
});

test('the pause pilot recovers both lost responses in one post without reading the neighbor', async () => {
  const d = discord();
  d.create('Other thread', '!task');
  let post = '';
  const result = await pauseTrial(d.api(alice), forum, alice, id => { post = id; });
  expect(result).toMatchObject({ post, selected: 'First frame', messages: 9, writes: 9, lostResponses: 2, preventedPickups: 2 });
  expect(d.reads).toEqual(new Set([post]));
});
