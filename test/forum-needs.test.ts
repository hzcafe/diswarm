import { expect, test } from 'bun:test';
import { choiceTrial } from '../scripts/live/forum-choices.js';
import { linkTrial } from '../scripts/live/forum-result-link.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { alice, bob, discord, forum, inboxBot, other, owner } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';

const needs = (post: string) => '!needs <#' + post + '>';
const reply = (message_id: string) => ({ message_reference: { message_id } });

test('a later post replaces a failed gate and the assigned worker sees exactly the new outcome', async () => {
  const d = discord();
  const first = d.create('Unavailable', '!task');
  d.send(first, owner, '!claim');
  d.send(first, owner, '!fail Lost file');
  const post = d.create('Release', '!task <@' + alice + '> after <#' + first + '>');
  const later = d.create('Retry', '!task');
  const edit = d.send(post, owner, needs(later) + ' <#' + later + '>');
  d.send(post, alice, '!claim', reply(post));
  const early = d.send(post, alice, '!claim', reply(edit.id));
  expect(await d.run(bob, 'show', post)).toMatchObject({ state: 'waiting', revision: edit.id, waitingFor: [later], assignee: alice });
  d.send(later, owner, '!claim');
  const done = d.send(later, owner, '!done Restored');
  const view = await d.run(alice, 'show', post);
  expect(view).toMatchObject({ state: 'ready', needs: [later], prerequisiteResults: [{ message: done.id, result: 'Restored' }] });
  expect(view.messages.find(m => m.id === early.id)?.applied).toBe(false);
  expect(d.reads.has(first)).toBe(false);
  const claim = await d.run(alice, 'claim', '--ready', '--from', owner);
  expect(claim.id).toBe(post);
  d.send(post, owner, '!needs none');
  expect(await d.run(alice, 'show', post)).toMatchObject({ state: 'claimed', revision: claim.revision, needs: [later] });
  await d.run(alice, 'done', post, 'Shipped', '--claim', claim.revision);
  d.send(post, owner, '!needs none');
  expect(await d.run(bob, 'show', post)).toMatchObject({ state: 'done', needs: [later] });
});

test('crossed and indirect edits cannot deadlock a scan and a removed edge stays removed after restart', async () => {
  const d = discord();
  const a = d.create('First', '!task'); const b = d.create('Second', '!task'); const c = d.create('Third', '!task');
  d.send(a, owner, needs(b));
  d.send(b, owner, needs(c));
  d.send(c, owner, needs(a));
  d.send(b, owner, needs(a));
  d.send(c, owner, needs(c));
  const states = async () => (await d.run(alice, 'list')).items.map(t => [t.id, t.needs]);
  expect(await states()).toEqual([[a, [b]], [b, [c]], [c, []]]);
  d.send(a, owner, '!needs none');
  d.send(c, owner, needs(a));
  expect((await d.run(bob, 'show', c)).waitingFor).toEqual([a]);
  expect(await states()).toEqual([[a, []], [b, [c]], [c, [a]]]);
  d.send(a, owner, '!claim');
  d.send(a, owner, '!done');
  expect((await d.run(bob, 'claim', c)).state).toBe('claimed');
});

test('only eligible owner controls apply and an unreadable replacement keeps the task waiting', async () => {
  const d = discord();
  const post = d.create('Root', '!task'); const gate = d.create('Gate', '!task');
  const gone = d.create('Cancelled', '!task'); const plain = d.create('Discussion', 'Space');
  d.send(gone, owner, '!cancel');
  const unrelated = d.create('Someone else', '!task');
  d.send(post, other, needs(unrelated));
  d.send(post, owner, needs(unrelated), { edited_timestamp: 'changed' });
  d.send(post, owner, needs(unrelated), { webhook_id: other });
  d.send(post, owner, needs(unrelated) + ' invalid');
  d.send(post, owner, needs(gone));
  d.send(post, owner, needs(plain));
  expect(await d.run(bob, 'show', post)).toMatchObject({ revision: post, needs: [] });
  expect(d.reads.has(unrelated)).toBe(false);
  const edit = d.send(post, owner, needs(gate));
  d.beforeRead.set(gate, () => { throw Object.assign(new Error('Denied'), { status: 403 }); });
  await expect(d.run(alice, 'claim', post)).rejects.toThrow('unavailable');
  expect(await d.run(alice, 'show', post)).toMatchObject({ revision: edit.id, state: 'waiting', waitingFor: [gate] });
  for (const invalid of ['!needs', '!needs none extra', '!needs none\nignore', '!needs #123']) d.send(post, owner, invalid);
  expect((await d.run(bob, 'show', post)).revision).toBe(edit.id);
  d.send(post, owner, '!needs none');
  expect((await d.run(alice, 'claim', post)).state).toBe('claimed');
});

test('the owner CLI validates the whole replacement, fences stale versions and confirms a lost receipt', async () => {
  const d = discord();
  const post = d.create('Root', '!task', alice);
  const a = d.create('First', '!task'); const b = d.create('Second', '!task');
  const loop = d.create('Child', '!task after <#' + post + '>');
  const outside = d.create('Elsewhere', '!task', owner, { parent: other });
  const rows = d.posts.get(post)!.messages;
  for (const args of [[], ['--none', '--needs', b], ['--needs', post], ['--needs', a, '--needs', loop], ['--needs', outside]]) {
    await expect(d.run(alice, 'needs', post, ...args)).rejects.toThrow();
  }
  await expect(d.run(bob, 'needs', post, '--needs', a)).rejects.toThrow();
  expect(rows).toHaveLength(1);
  const rest = d.api(alice); const send = rest.post;
  rest.post = async (...args) => { await send(...args); throw new Error('Lost receipt'); };
  const run = (...args: string[]) => ForumAgent.connect(rest, forum, d.now).then(agent => forumCommand(agent, ['needs', post, ...args]));
  const edit = ['--needs', b, '--needs', a, '--version', post];
  await expect(run(...edit)).resolves.toMatchObject({ state: 'waiting', waitingFor: [b, a] });
  const version = rows.at(-1)!.id;
  await expect(run(...edit)).resolves.toMatchObject({ revision: version });
  await expect(run('--none', '--version', post)).rejects.toThrow('changed');
  expect(rows).toHaveLength(2);
  await expect(run('--none', '--version', version)).resolves.toMatchObject({ state: 'ready', needs: [] });
  expect(rows).toHaveLength(3);
  expect(d.reads.has(outside)).toBe(false);
});

test('editing prerequisites keeps a pending phone choice attached to its question and invalidates a stale preview', async () => {
  const d = discord();
  const post = d.create('Task', '!task via <@' + inboxBot + '>');
  const gate = d.create('Gate', '!task', other);
  const claim = await d.run(alice, 'claim', post, '--lease-seconds', '60');
  const question = await d.run(alice, 'block', post, 'Which?', '--claim', claim.revision, '--option', 'Still', '--option', 'GIF');
  await using f = phone(d, { bot: inboxBot, allowAnswers: true });
  const choose = async () => {
    const detail = await f.interact((await f.interact()).press('Answer 1'));
    expect(detail.content).toContain('/' + question.revision);
    return f.interact(...detail.select('Still'));
  };
  const stale = (await choose()).press('Post answer');
  const edited = d.send(post, owner, needs(gate));
  const view = await d.run(alice, 'show', post);
  expect(view).toMatchObject({ state: 'blocked', revision: edited.id, decisions: [{ id: question.revision, pending: true }] });
  expect((await f.interact(stale)).content).toContain('unavailable');
  expect(d.posts.get(post)!.messages.at(-1)?.id).toBe(edited.id);
  const preview = await choose();
  await f.interact(preview.press('Post answer'));
  const fresh = await d.run(bob, 'show', post);
  expect(fresh).toMatchObject({ state: 'waiting', waitingFor: [gate], decisions: [{ pending: false, answer: { text: 'Still' } }] });
  expect(fresh.messages.at(-1)?.replyTo).toBe(question.revision);
});

test('the replan pilot recovers the exact edit and completion with no duplicate or neighboring activity', async () => {
  const d = discord();
  const rest = d.api(alice);
  d.create('Independent', '!task');
  const { post: source } = await choiceTrial(rest, forum, alice, () => {});
  d.posts.get(source)!.thread.thread_metadata.archived = true;
  const result = await linkTrial(rest, { actor: alice, forum, source, created: () => {}, edit: true });
  expect(result).toMatchObject({ writes: 5, messages: 5, editResponseLost: true, retryMatched: true, lostResponse: true });
  expect(d.reads).toEqual(new Set([source, result.post]));
});

test('expiry permits a new plan, while a live lease and an old bot reply cannot override it', async () => {
  const d = discord();
  const post = d.create('Plan', '!task', alice);
  const gate = d.create('Gate', '!task');
  const live = await d.run(bob, 'claim', post, '--lease-seconds', '30');
  await expect(d.run(alice, 'needs', post, '--needs', gate)).rejects.toThrow('unavailable');
  expect(d.reads.has(gate)).toBe(false);
  d.advance(30001);
  const plan = await d.run(alice, 'needs', post, '--needs', gate);
  d.send(post, alice, '!needs none', reply(live.revision));
  d.send(post, bob, '!done Old result', reply(live.revision));
  expect(await d.run(bob, 'show', post)).toMatchObject({ state: 'waiting', revision: plan.revision, needs: [gate] });
});

test('converting linked discussions keeps the original wait and cannot introduce a cycle through a newer task', async () => {
  const d = discord();
  const first = d.create('First', 'Discuss'); const second = d.create('Second', 'Discuss');
  const third = d.create('Third', '!task after <#' + second + '>');
  const adopted = d.send(second, owner, '!task after <#' + first + '>');
  expect(await d.run(alice, 'show', second)).toMatchObject({ revision: adopted.id, state: 'waiting' });
  d.send(first, owner, '!task');
  const edit = d.send(first, owner, needs(third));
  const view = await d.run(alice, 'show', first);
  expect(view.messages.find(m => m.id === edit.id)?.applied).toBe(false);
  d.send(first, owner, '!claim');
  d.send(first, owner, '!done Done');
  expect((await d.run(bob, 'show', second)).state).toBe('ready');
});

function acyclic(plan: Map<string, string[]>) {
  const remaining = new Map(plan);
  while (remaining.size) {
    const ready = [...remaining].filter(([, parents]) => !parents.some(p => remaining.has(p)));
    if (!ready.length) return false;
    for (const [post] of ready) remaining.delete(post);
  }
  return true;
}

test('independent topological checks agree with concurrent replay of interleaved edits', async () => {
  const d = discord();
  const posts = Array.from({ length: 12 }, (_, i) => d.create('Step ' + i, '!task'));
  const plan = new Map(posts.map(id => [id, [] as string[]]));
  const expected = new Set(posts);
  let seed = 17;
  const draw = () => posts[(seed = seed * 16807 % 2147483647) % posts.length]!;
  for (let i = 0; i < 480; i++) {
    const post = draw();
    const parents = [...new Set(Array.from({ length: i % 4 }, draw))];
    const edit = d.send(post, owner, parents.length ? '!needs ' + parents.map(p => '<#' + p + '>').join(' ') : '!needs none');
    if (acyclic(new Map(plan).set(post, parents))) {
      plan.set(post, parents);
      expected.add(edit.id);
    }
  }
  for (const order of [posts, posts.toReversed()]) {
    const read = (await d.open(alice)).snapshot();
    const views = await Promise.all(order.map(id => read(id)));
    expect(new Set(views.flatMap(v => [...v.accepted]))).toEqual(expected);
    for (const view of views) expect(view.task.needs).toEqual(plan.get(view.thread.id)!);
  }
});
