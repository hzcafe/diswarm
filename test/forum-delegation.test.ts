import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readConfig } from '../src/config.js';
import { taskBrief } from '../src/forum-brief.js';
import { forumCommand } from '../src/forum-cli.js';
import { temporaryDirectory } from '../src/temporary-directory.js';
import { alice, bob, discord, forum, guild, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';

const opts = { bot: inboxBot, allowAnswers: true, forumQuestionOwners: { [publisher]: owner } };
const args = ['--inbox', owner, '--via', inboxBot];
const suffix = ' via <@' + inboxBot + '> ask <@' + owner + '>';
const credit = '!clarify <@' + owner + '> via Inbox\n';
const question = 'Which preview?';

async function blocked(d: ReturnType<typeof discord>) {
  const task = await d.run(publisher, 'create', 'Review preview', 'Compare the options.', '--request', 'choose', '--for', alice, ...args);
  await d.run(alice, 'claim', task.id);
  const { revision } = await d.run(alice, 'block', task.id, question, '--option', 'Still', '--option', 'GIF');
  return { id: task.id, revision, messages: d.posts.get(task.id)!.messages };
}

async function review(f: ReturnType<typeof phone>) {
  const inbox = await f.interact();
  expect(inbox.content).toContain(question);
  expect(inbox.content).toContain('<@' + publisher + '>');
  const choice = await f.interact(inbox.press('Answer 1'));
  const card = await f.interact(...choice.select('Still'));
  expect(card.content).toContain('<@' + owner + '>');
  expect(card.content).toContain('<@' + publisher + '>');
  return card;
}

async function preview(f: ReturnType<typeof phone>) {
  return (await review(f)).press('Post answer');
}

test('a bot-created question reaches one configured member, survives a restart and credits the actual answerer once', async () => {
  const d = discord();
  const { id, revision, messages } = await blocked(d);
  await using dir = await temporaryDirectory(join(tmpdir(), 'question-scope-'));
  const options = { ...opts, path: join(dir.path, 'registry.db') };
  let button: string;
  {
    await using f = phone(d, options);
    expect((await f.interact('forum', other)).content).not.toContain(question);
    expect((await f.interact('tasks')).content).not.toContain('Review preview');
    button = await preview(f);
    expect(messages).toHaveLength(4);
  }
  await using f = phone(d, options);
  const send = f.rest.post;
  f.rest.post = async (...input) => { await send(...input); throw new Error('Lost response'); };
  const posted = await f.interact(button);
  expect(posted.content).toContain('Answer posted');
  expect((await f.interact(button)).content).toContain('Answer posted');
  expect(messages).toHaveLength(5);
  const answer = messages.at(-1)!;
  expect(answer).toMatchObject({ author: { id: inboxBot }, content: credit + 'Still', message_reference: { message_id: revision } });
  expect((await f.interact()).content).not.toContain(question);
  const task = await d.run(bob, 'show', id);
  expect(task).toMatchObject({ owner: publisher, state: 'claimed', holder: alice, inboxFor: owner,
    decisions: [{ answer: { creator: publisher, member: owner, author: inboxBot, text: 'Still' } }] });
  const brief = await taskBrief(await (await d.open(bob)).snapshot()(id));
  expect(brief.history.at(-1)).toMatchObject({ id: answer.id, author: inboxBot,
    memberClarification: { member: owner, creator: publisher, authorizedInboxBot: inboxBot, question: revision } });
  expect(brief.history.at(-1)).not.toHaveProperty('creatorClarification');
});

test('a receipt cannot restore lost Inbox access and a keyed retry cannot redirect the question', async () => {
  const d = discord();
  const { id, messages } = await blocked(d);
  const create = (...flags: string[]) => d.run(publisher, 'create', 'Review preview', 'Compare the options.', '--request', 'choose', '--for', alice, ...flags);
  expect((await create(...args)).id).toBe(id);
  await expect(create('--via', inboxBot, '--inbox', other)).rejects.toThrow();
  await expect(create('--via', bob, '--inbox', owner)).rejects.toThrow();
  await using dir = await temporaryDirectory(join(tmpdir(), 'question-receipt-'));
  const path = join(dir.path, 'registry.db');
  let button: string;
  {
    await using f = phone(d, { ...opts, path });
    button = await preview(f);
    expect((await f.interact(button)).content).toContain('Answer posted');
  }
  d.reads.clear();
  await using revoked = phone(d, { bot: inboxBot, path });
  expect((await revoked.interact(button)).content).toContain('unavailable');
  expect(d.reads.size).toBe(0);
  expect(d.posts.size).toBe(1);
  expect(messages).toHaveLength(5);
});

test('a bot mention alone grants no Inbox access, and a mapping alone cannot opt in a task', async () => {
  const d = discord();
  const { id } = await blocked(d);
  const unrelated = d.create('A different publisher', '!task <@' + alice + '>' + suffix, bob);
  for (const settings of [{}, { [publisher]: other }, { [other]: owner }]) {
    d.reads.clear();
    await using f = phone(d, { ...opts, forumQuestionOwners: settings });
    expect((await f.interact()).content).not.toContain(question);
    expect(d.reads.has(id)).toBe(false);
  }
  const plain = await d.run(publisher, 'create', 'Private to bot', 'No Inbox.');
  await d.run(alice, 'claim', plain.id);
  await d.run(alice, 'block', plain.id, 'Unrelated blocker');
  d.reads.clear();
  await using f = phone(d, opts);
  const inbox = await f.interact();
  expect(inbox.content).toContain('1 waiting');
  expect(inbox.content).not.toContain('Unrelated blocker');
  expect(d.reads.has(unrelated)).toBe(false);
  await using wrong = phone(d, { ...opts, bot: bob });
  expect((await wrong.interact()).content).not.toContain(question);
});

test('removing or transferring a mapping invalidates the preview and cannot expose old questions to the new member', async () => {
  const d = discord();
  const { messages } = await blocked(d);
  await using dir = await temporaryDirectory(join(tmpdir(), 'question-transfer-'));
  const path = join(dir.path, 'registry.db');
  let button: string; let edit: string;
  {
    await using f = phone(d, { ...opts, path });
    const card = await review(f);
    button = card.press('Post answer');
    edit = card.press('Edit');
  }
  for (const forumQuestionOwners of [{}, { [publisher]: other }]) {
    await using f = phone(d, { ...opts, path, forumQuestionOwners });
    expect((await f.interact(edit)).content).toContain('unavailable');
    expect((await f.interact(button)).content).toContain('unavailable');
    expect((await f.interact('forum', other)).content).not.toContain(question);
  }
  expect(messages).toHaveLength(4);
});

test('delegation grants no task control and only the named bridge can attribute the answer to the intended member', async () => {
  const d = discord();
  const { id, revision } = await blocked(d);
  const ref = { message_reference: { message_id: revision } };
  for (const actor of [other, alice, owner, publisher, bob]) d.send(id, actor, credit + 'Forged', ref);
  for (const message of ['!clarify Forged', credit.replace(owner, other) + 'Forged', '!cancel', '!resume'])
    {d.send(id, inboxBot, message, ref);}
  d.send(id, inboxBot, credit + 'Forged', { ...ref, webhook_id: other });
  d.send(id, inboxBot, credit + 'Forged', { ...ref, edited_timestamp: 'edited' });
  d.send(id, inboxBot, credit + 'Forged', { message_reference: { message_id: id } });
  d.send(id, owner, '!cancel');
  expect((await d.run(bob, 'show', id)).revision).toBe(revision);
  const brief = await taskBrief(await (await d.open(bob)).snapshot()(id));
  expect(JSON.stringify(brief)).not.toContain('Forged');
  await using f = phone(d, opts);
  const button = await preview(f);
  f.access.locked = true;
  expect((await f.interact(button)).content).toContain('unavailable');
  expect((await d.run(bob, 'show', id)).state).toBe('blocked');
});

test('plans and bot adoption bind the member and answering bridge at creation', async () => {
  await using dir = await temporaryDirectory(join(process.cwd(),'delegate-'));
  const path = join(dir.path, 'plan.json');
  await Bun.write(path, JSON.stringify([{ key:'one', text:'Step one' },{ text:'Next', needs:['one'] }]));
  const d = discord(); const agent = await d.open(publisher);
  const flags = ['plan','--file',path,'--request','one'];
  await forumCommand(agent, [...flags,...args]);
  const [gate, first, second] = d.posts.keys();
  expect((await agent.inspect(gate!)).inboxFor).toBeUndefined();
  for (const id of [first!, second!]) expect(await agent.inspect(id)).toMatchObject({ inboxFor: owner, inboxBot });
  await expect(forumCommand(agent, flags)).rejects.toThrow();
  await expect(forumCommand(agent, [...flags,'--via',inboxBot,'--inbox',other])).rejects.toThrow();
  expect(d.posts.size).toBe(3);
  const post = d.create('Existing','Use this brief.',publisher);
  const draft = await agent.inspect(post);
  await d.run(publisher,'adopt',post,'--version',draft.starterVersion!,...args);
  expect(await agent.inspect(post)).toMatchObject({ inboxFor: owner, inboxBot });
});

test('missing counterparts, same identity and human-authored delegation cannot open a task', async () => {
  const d = discord();
  for (const flags of [['--inbox',owner],['--via',inboxBot],['--inbox',owner,'--via',owner],
    ['--inbox',publisher,'--via',inboxBot],['--inbox',owner,'--via',publisher],['--inbox','bad','--via',inboxBot]]) {
    await expect(d.run(publisher,'create','Test','Text',...flags)).rejects.toThrow();
  }
  expect(d.posts.size).toBe(0);
  const post = d.create('Human','!task' + suffix, other);
  expect((await d.run(alice,'show',post)).state).toBe('discussion');
});

test('only allowed contributors can receive questions and only on an enabled forum', async () => {
  await using dir = await temporaryDirectory(join(tmpdir(),'question-config-'));
  const path = join(dir.path,'config.json');
  const base = { guildId: guild, channelId: alice, sessionForumId: bob, allowedUserIds: [owner], approverUserIds: [owner] };
  const config = { ...base, boardForumId: forum };
  const invalid = [{ [publisher]: other }, { [owner]: owner }, { bad: owner }, { [publisher]: 'bad' }, [owner]];
  for (const value of [{ ...base, forumQuestionOwners: opts.forumQuestionOwners },
    ...invalid.map(forumQuestionOwners => ({ ...config, forumQuestionOwners }))]) {
    await Bun.write(path, JSON.stringify(value));
    await expect(readConfig(path)).rejects.toThrow('forumQuestionOwners');
  }
  await Bun.write(path, JSON.stringify({ ...config, forumQuestionOwners: opts.forumQuestionOwners }));
  expect((await readConfig(path)).forumQuestionOwners).toEqual(opts.forumQuestionOwners);
});
