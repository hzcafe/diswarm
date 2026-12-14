import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Events, type ClientEvents } from 'discord.js';
import { Bridge } from '../../src/bridge.js';
import { CodexClient } from '../../src/codex.js';
import { defaultSocket, type Config } from '../../src/config.js';
import { withDeadline } from '../../src/deadline.js';
import { DiscordAdapter } from '../../src/discord.js';
import { Store } from '../../src/store.js';
import type { Thread } from '../../src/types.js';

const owner = '111111111111111111', post = '200000000000000001', forum = '100000000000000002';
const model = 'claude-haiku-5-5';
type Harness = 'codex' | 'claude';

export async function until<T>(read: () => T, what: string) {
  const end = Date.now() + 90_000;
  while (Date.now() < end) {
    const value = read();
    if (value) return value;
    await Bun.sleep(100);
  }
  throw Error('Timed out waiting for ' + what);
}

function gateway(adapter: DiscordAdapter) {
  const cards = new Map<string, string>();
  let next = 300000000000000000n, edits = 0, starters = 0;
  function write(id: string, payload: { components: unknown[] }) {
    if (cards.has(id)) edits++;
    cards.set(id, JSON.stringify(payload.components));
    return { id, attachments: new Map(), components: [] };
  }
  const channel = {
    id: post, guildId: 'guild', parentId: forum, archived: false, isThread: () => true,
    send: async (payload: { components: unknown[] }) => write(String(++next), payload),
    messages: { fetch: async () => new Map(), edit: async (id: string, payload: { components: unknown[] }) => write(id, payload) }
  };
  const create = async ({ message }: { message: unknown }) => {
    assert(JSON.stringify(message).includes('Local session'));
    assert.equal(++starters, 1);
    return channel;
  };
  Object.assign(adapter, { sessionForum: { id: forum, threads: { create } } });
  adapter.client.channels.fetch = (async (id: string) => {
    assert.equal(id, post);
    return channel;
  }) as unknown as typeof adapter.client.channels.fetch;
  return {
    completed: () => [...cards].filter(([, body]) => body.includes(' · Complete')),
    edits: () => edits,
    say(content: string) {
      const id = String(++next);
      const message = { id, channelId: post, channel, guildId: 'guild', author: { id: owner, bot: false, username: 'Tester' },
        content, attachments: new Map(), webhookId: null, react: async () => {}, reply: async () => {} };
      for (let i = 0; i < 2; i++) adapter.client.emit(Events.MessageCreate, message as unknown as ClientEvents[Events.MessageCreate][0]);
      return id;
    }
  };
}

export async function openClaude(cwd: string) {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), 90_000);
  try {
    for await (const m of query({ prompt: 'Reply only with ready.', options: { cwd, model, tools: [], settingSources: [], maxTurns: 1, abortController } }))
      if (m.type === 'result' && m.subtype === 'success') return 'claude-sdk/' + m.session_id;
    throw Error('Claude session unavailable');
  } finally { clearTimeout(timer); }
}

async function openCodex(client: CodexClient, cwd: string, created: (id: string) => void) {
  const ready = once(client, 'ready');
  client.start();
  await withDeadline(ready, 15_000, 'Codex daemon unavailable');
  const { thread } = await client.request<{ thread: Thread }>('thread/start', {
    cwd, ephemeral: false, approvalPolicy: 'never', sandbox: 'read-only'
  });
  assert.equal(thread.cwd, cwd);
  created(thread.id);
  const completed = Promise.withResolvers<string>();
  client.on('notification', n => {
    if (n.method === 'turn/completed' && n.params?.threadId === thread.id) completed.resolve(n.params.turn.status);
  });
  await client.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Reply only with ready.', text_elements: [] }] });
  assert.equal(await withDeadline(completed.promise, 90_000, 'Initial turn timed out'), 'completed');
  return thread.id;
}

async function run(harness: Harness) {
  const dir = await mkdtemp(join(tmpdir(), 'forum-gateway-')), work = join(dir, 'work');
  await mkdir(work);
  const config: Config = {
    stateDir: dir, guildId: 'guild', channelId: 'parent', projectRoots: [work], allowedUserIds: [owner], approverUserIds: [owner],
    sessionForumId: forum, autoDiscover: false, socketPath: defaultSocket(),
    harnesses: harness === 'claude' ? { codex: { enabled: false }, claudeSdk: { ownerUserId: owner } } : undefined
  };
  const codex = new CodexClient(config.socketPath);
  const store = new Store(join(dir, 'store.sqlite')), adapter = new DiscordAdapter(config, store);
  const bridge = new Bridge(config, codex, store, adapter);
  const chat = gateway(adapter);
  let created: string | undefined;
  try {
    adapter.connect(bridge);
    bridge.start();
    const key = harness === 'codex' ? await openCodex(codex, work, id => { created = id; }) : await openClaude(work);
    const binding = await bridge.linkSession(key, owner);
    assert.equal(binding.channelId, post);
    if (harness === 'claude') store.saveBinding({ ...binding, model });
    const token = 'aqua-' + randomBytes(4).toString('hex');
    const answers = new Set<string>();
    for (const content of ['Please remember ' + token + ' and reply with only that exact text.',
      'Which color code did I ask you to remember? Reply with only the code.']) {
      const id = chat.say(content);
      await until(() => store.input(id)?.state === 'delivered', 'confirmed input');
      const answer = await until(() => chat.completed().find(([mid]) => !answers.has(mid)), 'visible final answer');
      assert(answer[1].includes(token), 'Unexpected answer in the rendered card');
      answers.add(answer[0]);
    }
    await Bun.sleep(1300);
    assert.equal(chat.completed().length, 2);
    assert.equal(store.bindings().length, 1);
    console.log(JSON.stringify({ harness, scriptedGateway: true, discord: 'fake', turns: answers.size, edits: chat.edits(), context: true }));
  } finally {
    try {
      await adapter.close();
      await bridge.stop();
      if (created) await codex.request('thread/archive', { threadId: created });
    } finally {
      codex.stop();
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  }
}

if (import.meta.main) {
  await run('codex');
  await run('claude');
}
