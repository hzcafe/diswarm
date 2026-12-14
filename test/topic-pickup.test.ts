import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/board-service.js';
import { Bridge } from '../src/bridge.js';
import { ClaudeSdkSessions, messageUuid } from '../src/claude-sdk.js';
import type { Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { TopicPickup, topicPrincipal } from '../src/topic-pickup.js';
import type { ChatPort, CodexPort } from '../src/types.js';
import { fakeSdk, until } from './claude-sdk-fixture.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).toReversed()) await close(); });
const sid = '0b4f3c2a-9d1e-4f6a-8b7c-5d4e3f2a1b0c', forum = 'forum';

async function host() {
  const dir = await mkdtemp(join(tmpdir(), 'diswarm-pickup-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const config: Config = { stateDir: dir, guildId: 'guild', channelId: 'commands', sessionForumId: forum, boardForumId: forum, projectRoots: [dir],
    allowedUserIds: ['owner', 'member'], approverUserIds: ['owner'], autoDiscover: false, socketPath: '/unused', harnesses: { codex: { enabled: false } } };
  const chat: ChatPort = { createThread: async t => 'post-' + t.id.slice(-4), checkThread: async () => {}, hasUserInputAfter: async () => false,
    send: async () => ({ id: crypto.randomUUID() }), edit: async () => ({}) };
  const codex = Object.assign(new EventEmitter(), { epoch: 'codex', connected: false,
    request: async () => { throw Error('Codex was contacted.'); }, respond: async () => { throw Error('Codex was contacted.'); } }) as CodexPort;
  const store = new Store(join(dir, 'state.sqlite'));
  const bridge = new Bridge(config, codex, store, chat, () => {});
  const sdk = fakeSdk();
  const harness = new ClaudeSdkSessions(bridge, sdk.port, { ownerUserId: 'owner' }, () => {});
  bridge.runtimes.register(harness);
  const board = new BoardService(store, forum, () => {}, config, async () => true);
  board.listen(join(dir, 'board'));
  bridge.start();
  cleanup.push(() => bridge.stop().then(() => board.close()).finally(() => store.close()));
  sdk.sessions.push({ sessionId: sid, summary: 'Diswarm', lastModified: 1, cwd: dir });
  const linked = await bridge.linkSession('claude-sdk/' + sid, 'owner');
  store.saveBinding({ ...linked, model: 'claude-haiku-5-5', reasoningEffort: 'low' });
  const base = store.binding(linked.threadId)!;
  let now = 1_000_000;
  const pickup = new TopicPickup(bridge, board, { base: () => store.binding(base.threadId), fork: (b, post, title) => harness.forkInto(b, post, title) }, () => now);
  return { dir, store, sdk, board, base, pickup, tick: (ms: number) => { now += ms; } };
}

test('a member without access to the pickup session and a blank starter leave no claim or fork', async () => {
  const h = await host();
  const topic = { post: 'other', message: 'other', author: 'member', name: 'Member', text: 'Please check this.' };
  expect(await h.pickup.pick(topic)).toBe(false);
  expect(await h.pickup.pick({ ...topic, author: 'owner', text: ' ' })).toBe(false);
  expect(h.board.inThread(topic.post)).toBeFalsy();
  expect(h.store.byChannel(topic.post)).toBeFalsy();
  expect(h.store.db.query('SELECT 1 FROM topic_pickups').get()).toBeNull();
  expect(h.sdk.forks).toEqual([]);
});

test('a new topic is claimed on the board, answered by a fork of the pickup session in its post, and completed with the answer', async () => {
  const h = await host();
  const topic = { post: 'topic-1', message: 'topic-1', author: 'owner', name: 'Owner', text: 'Which file defines the session forum?\nPlease cite it.' };
  expect(await h.pickup.pick(topic)).toBe(true);

  // The topic is a board task, claimed under the topic's own identity.
  const task = h.board.inThread('topic-1')!;
  expect(task).toMatchObject({ state: 'claimed', holder: topicPrincipal('topic-1'), text: topic.text });

  // A fork of the pickup session, not the session itself, is bound to the topic's post and gets the text as written.
  expect(h.sdk.forks).toEqual([{ from: sid, cwd: h.dir, title: 'Which file defines the session forum?' }]);
  const fork = h.store.byChannel('topic-1')!;
  expect(fork.threadId).not.toBe(h.base.threadId);
  expect(fork).toMatchObject({ model: 'claude-haiku-5-5', reasoningEffort: 'low' });
  expect(fork.harness?.nativeId).toBe(h.sdk.forks.length ? h.sdk.sessions.at(-1)!.sessionId : '');
  const q = h.sdk.queries.at(-1)!;
  expect(q.options.resume).toBe(fork.harness!.nativeId);
  await until(() => q.received.length === 1);
  expect(JSON.stringify(q.received[0]!.message.content)).toContain('Which file defines the session forum?\\nPlease cite it.');

  expect(await h.pickup.pick(topic)).toBe(false);
  expect(await h.pickup.pick({ ...topic, post: h.base.channelId, message: h.base.channelId })).toBe(false);

  // While the agent works, the claim is renewed; when its turn ends, the task completes with the agent's own answer.
  const until1 = h.board.inThread('topic-1')!.until!;
  h.tick(6 * 60_000);
  await h.pickup.settle();
  expect(h.board.inThread('topic-1')!.until!).toBeGreaterThanOrEqual(until1);
  q.emit({ type: 'system', subtype: 'init', model: 'claude-haiku-5-5', session_id: fork.harness!.nativeId });
  q.emit({ type: 'result', subtype: 'success', is_error: false, result: 'src/config.ts defines sessionForumId.', user_message_uuid: messageUuid('topic-1'),
    usage: { input_tokens: 1, output_tokens: 1 } } as never);
  await until(() => !!h.store.db.query("SELECT 1 FROM response_receipts WHERE responseKey='harness-reply:topic-1' AND status='complete'").get());
  await h.pickup.settle();
  expect(h.board.inThread('topic-1')).toMatchObject({ state: 'completed', result: 'src/config.ts defines sessionForumId.' });
  expect(h.store.db.query('SELECT 1 FROM topic_pickups').get()).toBeNull();
});
