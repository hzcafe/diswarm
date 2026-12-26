import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { owner, forum, guild, other as post } from '../../test/fixtures/forum.js';
import { gateway, member, privateMode } from '../../test/fixtures/forum-session.js';
import { Bridge } from '../../src/bridge.js';
import { CodexClient } from '../../src/codex.js';
import { defaultSocket, type Config } from '../../src/config.js';
import { withDeadline } from '../../src/deadline.js';
import { DiscordAdapter } from '../../src/discord.js';
import { Store } from '../../src/store.js';
import type { Thread } from '../../src/types.js';

const model = 'claude-haiku-5-5';
type Harness = 'codex' | 'claude';

export async function until<T>(read: () => T, what: string) {
  const end = Date.now() + 90_000;
  while (Date.now() < end) {
    const value = read();
    if (value) return value;
    await Bun.sleep(100);
  }
  throw new Error('Timed out waiting for ' + what);
}

export async function openClaude(cwd: string) {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), 90_000);
  try {
    for await (const m of query({ prompt: 'Reply only with ready.', options: { cwd, model, tools: [], settingSources: [], maxTurns: 1, abortController } }))
      {if (m.type === 'result' && m.subtype === 'success') return 'claude-sdk/' + m.session_id;}
    throw new Error('Claude session unavailable');
  } finally { clearTimeout(timer); }
}

async function openCodex(client: CodexClient, cwd: string, created: (id: string) => void, approvals: boolean) {
  const ready = once(client, 'ready');
  client.start();
  await withDeadline(ready, 15_000, 'Codex daemon unavailable');
  const policy = approvals ? 'on-request' : 'never';
  const started = await client.request<{ thread: Thread; sandbox: { type: string }; approvalPolicy: string; approvalsReviewer: string }>('thread/start', {
    cwd, ephemeral: false, approvalPolicy: policy, approvalsReviewer: 'user', sandbox: 'read-only'
  });
  const { thread } = started;
  created(thread.id);
  assert.equal(thread.cwd, cwd);
  assert.equal(started.approvalPolicy, policy);
  assert.equal(started.approvalsReviewer, 'user');
  assert.equal(started.sandbox.type, 'readOnly');
  const completed = Promise.withResolvers<string>();
  client.on('notification', n => {
    if (n.method === 'turn/completed' && n.params?.threadId === thread.id) completed.resolve(n.params.turn.status);
  });
  await client.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Reply only with ready.', text_elements: [] }] });
  assert.equal(await withDeadline(completed.promise, 90_000, 'Initial turn timed out'), 'completed');
  return thread.id;
}

export type Session = { harness: Harness; chat: ReturnType<typeof gateway>; adapter: DiscordAdapter; store: Store; work: string; thread: string };

export async function withSession(harness: Harness, approvals: boolean, check: (session: Session) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'forum-gateway-')); const work = join(dir, 'work');
  await mkdir(work);
  const config: Config = {
    stateDir: dir, guildId: guild, channelId: 'parent', projectRoots: [work], allowedUserIds: [owner, member], approverUserIds: [owner],
    sessionForumId: forum, autoDiscover: false, socketPath: defaultSocket(),
    harnesses: harness === 'claude' ? { codex: { enabled: false }, claudeSdk: { ownerUserId: owner, permissionMode: 'default', allowedTools: [] } } : undefined
  };
  const codex = new CodexClient(config.socketPath);
  const store = new Store(join(dir, 'store.sqlite')); const adapter = new DiscordAdapter(config, store);
  const bridge = new Bridge({ config, codex, store, chat: adapter, log: message => {
    if (message === 'Error: You are not configured as an approver') return;
    if (approvals && ['Error: This prompt is no longer active', 'Error: This prompt is no longer active.',
      'Error: This question is no longer current. Check the latest session reply.'].includes(message)) return;
    console.error(message);
  } });
  const chat = gateway(adapter);
  let created: string | undefined;
  try {
    adapter.connect(bridge);
    bridge.start();
    const key = harness === 'codex' ? await openCodex(codex, work, id => { created = id; }, approvals) : await openClaude(work);
    const binding = await bridge.linkSession(key, owner);
    assert.equal(binding.channelId, post);
    if (harness === 'claude') store.saveBinding({ ...binding, model });
    const before = [...chat.cards];
    const denied = await privateMode(adapter, member);
    assert.match(denied.body, /not configured as an approver/);
    assert.equal(denied.files.length, 0);
    const report = await privateMode(adapter, owner);
    const expected = harness === 'codex' ? [approvals ? 'on-request' : 'never', 'user', 'readOnly'] : ['Claude Code', 'Default', 'Host rules · none'];
    for (const label of expected) assert(report.body.includes(label), 'Missing permission setting ' + label);
    assert.deepEqual([...chat.cards], before);
    assert.equal(store.inputs(key).length, 0);
    console.log(JSON.stringify({ harness, discord: 'fake', privateMode: expected, deniedMember: true, inputs: 0 }));
    await check({ harness, chat, adapter, store, work, thread: key });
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

async function conversation({ harness, chat, store }: Session) {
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
}

if (import.meta.main) {
  await withSession('codex', false, conversation);
  await withSession('claude', false, conversation);
}
