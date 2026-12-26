import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelType, Events, type ClientEvents } from 'discord.js';
import { Bridge } from '../../src/bridge.js';
import { CodexClient } from '../../src/codex.js';
import { defaultSocket, type Config } from '../../src/config.js';
import { DiscordAdapter } from '../../src/discord.js';
import { ForumAgent } from '../../src/forum-agent.js';
import { forumCommand } from '../../src/forum-cli.js';
import { nativeReply } from '../../src/forum-native.js';
import { Store } from '../../src/store.js';
import { temporaryDirectory } from '../../src/temporary-directory.js';
import { alice, bob, discord, forum, guild, owner, publisher } from '../../test/fixtures/forum.js';
import { openClaude, until } from './forum-bridge.js';

const chat = { id: '700000000000000001', name: 'Diswarm chat' };
const question = (code: string) => 'Remember ' + code + ' and reply with only that code.';
type Payload = { components: unknown[] };

function gateway(adapter: DiscordAdapter, d: ReturnType<typeof discord>) {
  const server = { members: { fetch: async () => ({ isCommunicationDisabled: () => false }) }, roles: { fetch: async () => {} } };
  const parent = {
    id: forum, guildId: guild, type: ChannelType.GuildForum, availableTags: d.tags,
    permissionsFor: () => ({ has: () => true }),
    threads: { create: async ({ message, name }: { message: Payload; name: string }) => {
      const post = d.create(name, '', bob);
      write(post, message, post);
      return channel(post);
    } }
  };
  function write(post: string, payload: Payload, id?: string) {
    const msg = id ? d.posts.get(post)?.messages.find(m => m.id === id) : d.send(post, bob, '');
    assert(msg && msg.author.id === bob);
    msg.components = JSON.parse(JSON.stringify(payload.components));
    return { id: msg.id, attachments: new Map(), components: [] };
  }
  function channel(id: string) {
    const entry = d.posts.get(id);
    assert(entry);
    return {
      id, guildId: guild, parentId: forum, parent, guild: server, name: entry.thread.name,
      type: ChannelType.PublicThread, isThread: () => true, archived: false, appliedTags: entry.thread.applied_tags ?? [],
      send: async (payload: Payload) => write(id, payload),
      messages: { fetch: async () => new Map(), edit: async (mid: string, payload: Payload) => write(id, payload, mid) }
    };
  }
  Object.assign(adapter, { sessionForum: parent });
  const api = d.api(bob, undefined, new Set());
  adapter.client.rest.get = api.get;
  Object.defineProperty(adapter.client, 'user', { value: { id: bob }, writable: true });
  adapter.client.channels.fetch = (async (id: string) => id === forum ? parent : channel(id)) as unknown as typeof adapter.client.channels.fetch;
  return (post: string, message = post) => {
    const m = d.posts.get(post)?.messages.find(row => row.id === message);
    assert(m?.author.id === owner);
    const msg = { id: message, channelId: post, channel: channel(post), guildId: guild, author: m.author, content: m.content,
      attachments: new Map(), webhookId: null, react: async () => {}, reply: async () => {} };
    for (let i = 0; i < 2; i++) adapter.client.emit(Events.MessageCreate, msg as unknown as ClientEvents[Events.MessageCreate][0]);
  };
}

async function stopPlan(d: ReturnType<typeof discord>, emit: ReturnType<typeof gateway>) {
  await using dir = await temporaryDirectory(join(process.cwd(), 'routing-plan-'));
  const path = join(dir.path,'plan.json');
  await Bun.write(path, JSON.stringify([{text:'Independent build'}]));
  const reads = new Set<string>();
  const creator = await ForumAgent.connect(d.api(publisher,undefined,reads),forum,d.now);
  const worker = await ForumAgent.connect(d.api(alice,undefined,reads),forum,d.now);
  const result = await creator.plan(path,{ request:'plan',operator:owner });
  assert('plan' in result);
  const { plan, release, tasks } = result;
  const post = tasks[0]!.id;
  await forumCommand(worker,['claim',post,'--lease-seconds','300']);
  const reply = d.send(plan,owner,'!stop-plan',{message_reference:{message_id:release,channel_id:plan}});
  emit(plan, reply.id);
  assert.equal((await worker.inspect(post)).state,'cancelled');
  assert.deepEqual(reads,new Set([post,plan]));
  return { plan, post, reply:reply.id };
}

async function run() {
  await using scratch = await temporaryDirectory(join(tmpdir(), 'forum-routing-'));
  const work = join(scratch.path, 'work');
  await mkdir(work);
  const d = discord();
  d.tags.push(chat);
  const config: Config = {
    stateDir: scratch.path, guildId: guild, channelId: 'parent', projectRoots: [work], allowedUserIds: [owner], approverUserIds: [owner],
    sessionForumId: forum, boardForumId: forum, pickupSession: await openClaude(work), autoDiscover: false, socketPath: defaultSocket(),
    harnesses: { codex: { enabled: false }, claudeSdk: { ownerUserId: owner } }
  };
  const store = new Store(join(scratch.path, 'bridge.sqlite')); const adapter = new DiscordAdapter(config, store);
  const codex = new CodexClient(config.socketPath);
  const bridge = new Bridge({ config, codex, store, chat: adapter });
  const emit = gateway(adapter, d);
  try {
    adapter.connect(bridge);
    bridge.start();
    const base = await bridge.linkSession(config.pickupSession!, owner);
    store.saveBinding({ ...base, model: 'claude-haiku-5-5' });
    const secret = 'sky-' + randomBytes(4).toString('hex');
    const visible = 'sea-' + randomBytes(4).toString('hex');
    const personal = d.create('Phone', question(secret));
    const conversation = d.create('Shared chat', question(visible));
    d.posts.get(conversation)!.thread.applied_tags = [chat.id];
    const task = d.create('Task', '!task <@' + alice + '>\nReview the UI');
    const args = ['listen', 'codex', '--from', owner, '--after', base.channelId];
    const ask = async () => forumCommand(await d.open(alice), args, async (h, prompt, signal) => {
      assert(!prompt.includes(secret) && prompt.includes(visible));
      return nativeReply(h, prompt, signal);
    });
    const shared = d.posts.get(conversation)!.messages;
    const cards = d.posts.get(personal)!.messages;
    const completed = () => cards.filter(m => JSON.stringify(m.components).includes(' · Complete'));
    const turn = async (round: number, personalId: string, sharedId: string) => {
      emit(personal, personalId);
      emit(conversation, sharedId);
      const result = await ask();
      await until(() => completed().length === round, 'Claude response in its own topic');
      const reply = shared.at(-1)!;
      assert.deepEqual(result, { me: alice, harness: 'codex', receipts: [{ post: conversation, input: sharedId, reply: reply.id }] });
      assert(reply.content.includes(visible) && !reply.content.includes(secret));
      const text = JSON.stringify(completed().at(-1));
      assert(text.includes(secret) && !text.includes(visible));
    };
    const before = await d.open(alice);
    const idle = { me: alice, harness: 'codex', receipts: [] };
    assert.deepEqual(await forumCommand(before, [...args.slice(0, -2), '--post', personal]), idle);
    assert.equal(d.reads.size, 0);
    emit(task);
    await turn(1, personal, conversation);
    const stopped = await stopPlan(d,emit);
    const followup = 'Which code did I ask you to remember? Reply with only the code.';
    await turn(2, d.send(personal, owner, followup).id, d.send(conversation, owner, followup).id);
    assert.deepEqual(await ask(), idle);
    assert.deepEqual(d.reads, new Set([conversation]));
    assert.equal(store.bindings().length, 2);
    assert.equal(store.inputs().length, 2);
    assert.equal(store.inputs(base.threadId).length, 0);
    assert(!store.byChannel(conversation) && !store.byChannel(task));
    assert(!store.byChannel(stopped.plan) && !store.byChannel(stopped.post) && !store.inputPreparation(stopped.reply));
    assert.equal(d.posts.get(stopped.plan)?.messages.at(-1)?.id,stopped.reply);
    assert.equal(shared.length, 4);
    assert.equal(cards.filter(m => m.author.id === alice).length, 0);
    assert.equal((await d.run(alice, 'claim', '--ready', '--from', owner)).id, task);
    d.posts.get(personal)!.thread.applied_tags = [chat.id];
    await assert.rejects(d.run(alice, 'show', personal), /outside the worker board/);
    console.log(JSON.stringify({ discord: 'simulated', claudeTurns: 2, codexTurns: 2, unrelatedInputs: 0, crossReplies: 0,
      planStop:'cancelled', stopDeliveries:2, beforeConnection: 'skipped', replay: 'idle', retaggedSession: 'skipped', assignedTask: 'claimed' }));
  } finally {
    try { await adapter.close(); await bridge.stop(); }
    finally { codex.stop(); store.close(); }
  }
}
await run();
