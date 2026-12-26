// Drives the real Claude Agent SDK, and with `codex` the real Codex daemon, through the bridge with Discord faked.
// Each check works in a scratch directory outside every project root, acts as a Discord user and asserts what
// the thread would show. It needs the agents' own logins, so CI does not run it.
//
//   bun run verify live            every Claude check
//   bun run verify live steer      the checks whose name contains "steer"
//   bun run verify live codex      the Codex checks
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getSessionMessages, query } from '@anthropic-ai/claude-agent-sdk';
import { BoardService } from '../../src/board-service.js';
import { Bridge } from '../../src/bridge.js';
import { ClaudeSdkSessions, claudeSdkHarness } from '../../src/claude-sdk.js';
import { TopicPickup } from '../../src/topic-pickup.js';
import { ClaudeWorkers, claudeWorkerSdk } from '../../src/claude-workers.js';
import { CodexClient } from '../../src/codex.js';
import { defaultSocket, type Config } from '../../src/config.js';
import { Store } from '../../src/store.js';
import type { ChatPort, CodexPort, Delivery } from '../../src/types.js';

const owner = '111111111111111111'; const cheap = 'claude-haiku-5-5';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function expectThat(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
async function until<T>(read: () => T | undefined | null | false | Promise<T | undefined | null | false>, what: string, seconds = 150): Promise<T> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(150)) {
    const value = await read();
    if (value) return value;
  }
  throw new Error('Timed out after ' + seconds + ' s waiting for ' + what);
}

const chat = { createThread: async (thread: { id: string }) => 'channel-' + thread.id.slice(-6), checkThread: async () => {}, hasUserInputAfter: async () => false,
  send: async () => '1', edit: async () => {} } as unknown as ChatPort;
const noCodex = Object.assign(new EventEmitter(), { epoch: 'none', connected: false, request: async () => { throw new Error('Codex is not part of this check.'); }, respond: async () => {} }) as unknown as CodexPort;

const cardStatus = (d?: Delivery) => d?.card?.footer?.split(' · ').at(-1);
const editableReply = (id: string) => ({ id, edit: async () => 'reply-' + id });

/** A scratch bridge on a real store, with the helpers a check reads the thread through. */
function scratch(config: (dir: string) => Partial<Config>, codex: CodexPort = noCodex) {
  const dir = mkdtempSync(join(tmpdir(), 'diswarm-live-'));
  mkdirSync(join(dir, 'work'));
  const work = join(dir, 'work'); const file = join(dir, 'state.sqlite');
  // A scratch bridge has no session forum, which a full Config names.
  const partial: Partial<Config> = { stateDir: dir, guildId: 'guild', channelId: 'parent', projectRoots: [work], allowedUserIds: [owner], approverUserIds: [owner],
    autoDiscover: false, socketPath: '/unused', ...config(work) };
  const settings = partial as Config;
  let store = new Store(file); let bridge = new Bridge({ config: settings, codex, store, chat, log: () => {} });
  bridge.start();
  const delivery = (key: string) => {
    const row = store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key LIKE ? ORDER BY rowid DESC LIMIT 1').get(key);
    return row ? JSON.parse(row.payload) as Delivery : undefined;
  };
  const status = cardStatus;
  return {
    dir, work, settings,
    get store() { return store; }, get bridge() { return bridge; },
    delivery, status,
    all: () => store.db.query<{ key: string; payload: string }, []>('SELECT key, payload FROM outbox ORDER BY rowid').all().map(row => ({ key: row.key, ...JSON.parse(row.payload) as Delivery })),
    /** Every distinct state a card passes through until `done` holds. */
    async watch(key: string, done: (d: Delivery) => boolean, during?: (d: Delivery, seen: string[]) => Promise<void> | void, seconds = 180) {
      const seen: string[] = [];
      await until(async () => {
        const d = delivery(key);
        if (!d) return false;
        const state = d.content + ' | ' + status(d);
        if (seen.at(-1) !== state) seen.push(state);
        await during?.(d, seen);
        return done(d);
      }, 'the card ' + key + ' (saw: ' + JSON.stringify(seen.slice(-3)) + ')', seconds);
      return seen;
    },
    /** Stop the bridge and start a new one on the same state, as a restart does. */
    async restart() {
      await bridge.stop(); store.close();
      store = new Store(file); bridge = new Bridge({ config: settings, codex, store, chat, log: () => {} }); bridge.start();
    },
    async close() {
      await bridge.stop().catch(() => {}); store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A real Claude session, saved and linked to a faked Discord thread. */
async function claudeSession(claudeSdk: Record<string, unknown> = {}) {
  const s = scratch(() => ({ harnesses: { codex: { enabled: false }, claudeSdk: { ownerUserId: owner, permissionMode: 'acceptEdits', allowedTools: ['Bash'], ...claudeSdk } } }));
  let session = '';
  for await (const message of query({ prompt: 'Reply with the single word: ok', options: { cwd: s.work, model: cheap, settingSources: [], tools: [], maxTurns: 1 } }))
    {if (message.type === 'result') session = message.session_id;}
  expectThat(session, 'Claude did not create a session. Is `claude` logged in on this machine?');
  const binding = await s.bridge.linkSession('claude-sdk/' + session, owner);
  s.store.saveBinding({ ...s.store.binding(binding.threadId)!, model: cheap });
  let next = 9000;
  return { ...s, session, binding, channel: binding.channelId, thread: binding.threadId,
    get store() { return s.store; }, get bridge() { return s.bridge; },
    /** Send a message as the Discord user. Returns the key of the card that answers it. */
    async say(text: string) {
      const id = String(++next);
      await s.bridge.serial(() => s.bridge.submit({ channelId: binding.channelId, id, userId: owner, name: 'Tester', text }));
      return { id, card: 'harness-reply:' + id };
    },
    control: (action: 'steer' | 'stop', text?: string) => s.bridge.control({ channelId: binding.channelId, action, text, userId: owner, name: 'Tester', interactionId: action + '-' + ++next, responseId: 'response-' + next }) };
}
const finished = (d: Delivery) => /· (Complete|Failed|Interrupted)$/.test(d.card?.footer ?? '');

async function checkTopic(restart: boolean) {
  const c = await claudeSession({ permissionMode: 'default', allowedTools: [] });
  const post = 'topic-' + Date.now();
  const topic = { post, message: post, author: owner, name: 'Tester', text: 'Reply with the single word: forked' };
  function connect(interrupt: boolean) {
    const sessions = c.bridge.runtimes.provider(claudeSdkHarness.id);
    expectThat(sessions instanceof ClaudeSdkSessions, 'The Claude harness is not registered.');
    const board = new BoardService({ store: c.store, forum: 'forum', flush: () => {}, config: c.settings, discordAccess: async () => true });
    board.listen(join(c.dir, 'board'));
    const bridge = c.bridge;
    const pickup = new TopicPickup(interrupt ? {
      store: c.store, runtimes: bridge.runtimes, serial: bridge.serial.bind(bridge),
      submit: async () => { throw new Error('Stopped before submit'); }
    } : bridge, board, {
      base: () => c.store.binding(c.thread),
      fork: (base, channel, title) => sessions.forkInto(base, channel, title),
      tracksInput: (thread, input) => sessions.tracksInput(thread, input),
      starter: async id => id === post ? topic : undefined
    });
    return { board, pickup, async close() { await pickup.stop(); await board.close(); } };
  }
  let host = connect(restart);
  try {
    const picked = await host.pickup.pick(topic).catch(error => {
      if (restart && error instanceof Error && error.message === 'Stopped before submit') return false;
      throw error;
    });
    const task = host.board.inThread(post);
    const child = c.store.byChannel(post);
    expectThat(task?.state === 'claimed' && child && child.threadId !== c.thread, 'Missing topic lease or fork.');
    if (restart) {
      expectThat(!picked && !c.store.input(post), 'The first bridge already submitted the topic.');
      await host.close();
      await c.restart();
      host = connect(false);
      host.pickup.start();
    } else expectThat(picked, 'The topic was not picked up.');
    await c.watch('harness-reply:' + post, finished);
    await host.pickup.settle();
    const result = host.board.inThread(post);
    expectThat(result?.id === task.id && result.epoch === task.epoch && result.state === 'completed' && /forked/i.test(result.result ?? ''),
      'The original claim did not complete with the answer: ' + JSON.stringify(result));
    expectThat(c.store.byChannel(post)?.threadId === child.threadId && c.store.input(post)?.threadId === child.threadId &&
      c.store.bindings().length === 2 && c.store.inputs().length === 1, 'The original fork did not receive exactly one starter.');
  } finally { await host.close(); await c.close(); }
}

const claudeChecks: Record<string, () => Promise<void>> = {
  'pickup: a topic is claimed, forked and completed with the answer': () => checkTopic(false),
  'pickup restart: a saved Claude fork receives one starter after the bridge restarts': () => checkTopic(true),
  async 'working card: a remark stays above the step, the step is marked finished, the answer replaces both'() {
    const c = await claudeSession();
    try {
      const { card } = await c.say('First tell me in one short sentence what you are about to do. Then run `sleep 3` with the Bash tool. Then reply with the single word: done');
      const seen = await c.watch(card, finished);
      expectThat(seen[0] === 'Working… | Working', 'The card did not start as "Working…": ' + seen[0]);
      expectThat(seen.some(state => /.+\n\n-# Running `sleep 3` \| Working$/s.test(state)), 'No state showed a remark above "Running `sleep 3`": ' + JSON.stringify(seen));
      expectThat(seen.some(state => state.includes('-# Finished `sleep 3`')), 'The step was not marked finished: ' + JSON.stringify(seen));
      expectThat(/done/i.test(seen.at(-1)!) && seen.at(-1)!.endsWith('| Complete'), 'The card did not end with the answer: ' + seen.at(-1));
    } finally { await c.close(); }
  },
  async 'message sent mid-turn: Claude reads it in the running turn and answers under it'() {
    const c = await claudeSession();
    try {
      const first = await c.say('Run these three bash commands as three separate Bash tool calls, one after another: `sleep 4`, `sleep 4`, `sleep 4`. Then reply "done".');
      await until(() => c.delivery(first.card)?.content.includes('Running'), 'the first command to start');
      const second = await c.say('Also include the word pineapple in your final reply.');
      await until(() => c.store.input(second.id)?.state === 'delivered', 'Claude to read the second message', 60);
      expectThat(c.delivery(first.card)?.content === 'Carrying on under a later message in this thread.', 'The first card does not point to the later message: ' + c.delivery(first.card)?.content);
      const seen = await c.watch(second.card, finished);
      expectThat(/pineapple/i.test(seen.at(-1)!) && seen.at(-1)!.endsWith('| Complete'), 'The answer did not take the second message into account: ' + seen.at(-1));
      expectThat(c.delivery(first.card)?.content === 'Answered together with a later message in this thread.', 'The first card did not close: ' + c.delivery(first.card)?.content);
    } finally { await c.close(); }
  },
  async 'request: the card shows the command, where it runs and what a session approval keeps; approving runs it'() {
    const c = await claudeSession({ permissionMode: 'default', allowedTools: [] });
    try {
      const marker = join(c.work, 'marker.txt');
      const { card } = await c.say('Run exactly this one bash command with the Bash tool, then reply "done": touch ' + marker);
      const approval = await until(() => c.store.pendingApprovals()[0], 'Claude to ask for the command');
      const request = c.delivery('approval:' + approval.token)!;
      expectThat(request.card?.title === 'Approval needed', 'Unexpected request title: ' + request.card?.title);
      const buttons = (request.buttons ?? []).map(b => b.label);
      for (const label of ['Approve once', 'Decline', 'Cancel turn']) expectThat(buttons.includes(label), 'The request lacks "' + label + '": ' + buttons.join(', '));
      expectThat(request.content.includes('```sh\ntouch ' + marker + '\n```') && request.content.includes('**Working directory**\n`' + c.work + '`'), 'The request does not show the command and its directory:\n' + request.content);
      if (buttons.includes('Approve for this session')) expectThat(request.content.includes('for the rest of this session and after a restart'), 'The session note is missing:\n' + request.content);
      await c.bridge.decide({ token: approval.token, action: 'accept', channelId: c.channel, userId: owner, interactionId: 'interaction-1' });
      await c.watch(card, finished);
      expectThat(existsSync(marker) && c.status(c.delivery(card)) === 'Complete', 'Approving did not run the command.');
    } finally { await c.close(); }
  },
  async 'goal: pausing stops the turn and posts no card of its own'() {
    const c = await claudeSession();
    try {
      const version = () => c.store.goalCard(c.thread)!.version;
      await c.bridge.serial(() => c.bridge.showGoal(c.channel, owner, editableReply('1')));
      await c.bridge.serial(() => c.bridge.goalAction({ channelId: c.channel, userId: owner, threadId: c.thread, version: version(), action: 'create', input: { objective: 'Three separate Bash commands have each run `sleep 6`, one after another, and then the file done.txt exists' }, reply: editableReply('2') }));
      await until(() => c.all().some(d => d.key.startsWith('turn:') && d.content.includes('Running')), 'the goal turn to run a command');
      const receipt = await c.bridge.serial(() => c.bridge.goalAction({ channelId: c.channel, userId: owner, threadId: c.thread, version: version(), action: 'pause' }));
      expectThat(receipt === 'Goal paused. Claude stops at its next tool boundary.', 'Unexpected pause receipt: ' + receipt);
      await until(() => c.all().some(d => d.key.startsWith('turn:') && c.status(d) === 'Interrupted'), 'the goal turn to stop');
      await sleep(4000);
      const cards = c.all();
      expectThat(cards.some(d => d.key.startsWith('goal:') && d.card?.subtitle === 'Paused'), 'The goal card does not say Paused.');
      expectThat(!cards.some(d => /Goal cleared|Sent `/.test(d.content)), 'Pausing posted a card of its own: ' + JSON.stringify(cards.map(d => d.content.slice(0, 60))));
      expectThat(c.bridge.runtimes.status(owner).join() === 'Claude Code SDK: ready · 1 session running', 'Unexpected status line: ' + c.bridge.runtimes.status(owner).join());
    } finally { await c.close(); }
  },
  async 'failure: the card gives the reason once'() {
    const c = await claudeSession();
    try {
      c.store.saveBinding({ ...c.store.binding(c.thread)!, model: 'claude-nonexistent-9' });
      const { card } = await c.say('Reply with the single word: ok');
      const seen = await c.watch(card, finished);
      expectThat(/^Turn failed: .{10,} \| Failed$/s.test(seen.at(-1)!) && !/Turn failed: success/.test(seen.at(-1)!), 'Unexpected failure card: ' + seen.at(-1));
    } finally { await c.close(); }
  },
  async 'usage: allowance, context, cost and tokens show, also after a restart with no process'() {
    const c = await claudeSession();
    try {
      const { card } = await c.say('Reply with the single word: ready');
      await c.watch(card, finished);
      const sections = async () => (await c.bridge.usage(c.channel, owner)).content.split('\n').filter(line => line.startsWith('**')).map(line => line.replace(/\*\*| · .*/g, ''));
      const running = await sections();
      for (const section of ['Context', 'Session cost', 'Session tokens']) expectThat(running.includes(section), 'The usage card lacks "' + section + '": ' + running.join(', '));
      expectThat(running.some(section => section.endsWith('allowance')), 'The usage card shows no allowance: ' + running.join(', '));
      await c.restart();
      expectThat((await sections()).some(section => section.endsWith('allowance')), 'After a restart the usage card lost the allowance.');
    } finally { await c.close(); }
  },
  async 'compaction: the card names it'() {
    const c = await claudeSession();
    try {
      const { card } = await c.say('/compact');
      const seen = await c.watch(card, finished);
      expectThat(seen.some(state => state.startsWith('Compacting the conversation…')) && seen.at(-1)!.endsWith('| Complete'), 'Unexpected compaction card: ' + JSON.stringify(seen));
    } finally { await c.close(); }
  },
  async 'steer: accepted, the interrupted command is not shown as failed, the turn follows the steer'() {
    const c = await claudeSession();
    try {
      const { card } = await c.say('Run `sleep 12` with the Bash tool, then reply with the single word: apple');
      let receipt: string | undefined;
      const seen = await c.watch(card, finished, async d => {
        if (!receipt && d.content.includes('Running')) receipt = await c.control('steer', 'Change of plan: when the command ends, reply with the single word: banana');
      });
      expectThat(receipt === 'Accepted', 'The steer was not accepted: ' + receipt);
      expectThat(!seen.some(state => state.includes('Command failed')), 'The interrupted command was shown as failed: ' + JSON.stringify(seen));
      expectThat(/banana/i.test(seen.at(-1)!) && seen.at(-1)!.endsWith('| Complete'), 'The turn did not follow the steer: ' + seen.at(-1));
    } finally { await c.close(); }
  },
  async 'stop: accepted, and the card ends as interrupted'() {
    const c = await claudeSession();
    try {
      const { card } = await c.say('Run `sleep 12` with the Bash tool, then reply with the single word: apple');
      let receipt: string | undefined;
      const seen = await c.watch(card, finished, async d => { if (!receipt && d.content.includes('Running')) receipt = await c.control('stop'); });
      expectThat(receipt === 'Accepted', 'The stop was not accepted: ' + receipt);
      expectThat(seen.at(-1) === 'Turn interrupted. | Interrupted' && !seen.some(state => state.includes('Command failed')), 'Unexpected card after a stop: ' + JSON.stringify(seen));
      const idle = await c.control('stop').catch((error: Error) => error.message);
      expectThat(idle === 'This session has no active turn.', 'Unexpected reply to a stop with nothing running: ' + idle);
    } finally { await c.close(); }
  },
  async 'model: a change made mid-turn applies to the next response'() {
    const dir = mkdtempSync(join(tmpdir(), 'diswarm-live-'));
    try {
      let release!: () => void;
      const done = new Promise<void>(resolve => { release = resolve; });
      const input = (async function* () {
        yield { type: 'user' as const, message: { role: 'user' as const, content: 'Run `sleep 3` with the Bash tool. When it finishes, run `echo second` with the Bash tool. Then reply with the single word: ok' }, parent_tool_use_id: null, session_id: '' };
        await done;
      })();
      const q = query({ prompt: input, options: { cwd: dir, model: cheap, settingSources: [], permissionMode: 'acceptEdits', allowedTools: ['Bash'], maxTurns: 6 } });
      const models: string[] = [];
      for await (const message of q) {
        if (message.type === 'assistant') models.push(message.message.model);
        if (message.type === 'assistant' && models.length === 1) await q.setModel('claude-sonnet-5-5');
        if (message.type === 'result') { release(); break; }
      }
      expectThat(models[0] === cheap && models.length > 1 && models.slice(1).every(model => model === 'claude-sonnet-5-5'), 'The change did not apply from the next response: ' + models.join(', '));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  },
  async 'history: a message is saved under the id Diswarm gave it'() {
    const dir = mkdtempSync(join(tmpdir(), 'diswarm-live-')); const uuid = crypto.randomUUID();
    try {
      let release!: () => void;
      const done = new Promise<void>(resolve => { release = resolve; });
      const input = (async function* () {
        yield { type: 'user' as const, uuid, message: { role: 'user' as const, content: 'Reply with the single word: ok' }, parent_tool_use_id: null, session_id: '' };
        await done;
      })();
      let session = '';
      for await (const message of query({ prompt: input, options: { cwd: dir, model: cheap, settingSources: [], tools: [], maxTurns: 1 } }))
        {if (message.type === 'result') { session = message.session_id; release(); break; }}
      const saved = await getSessionMessages(session, { dir });
      expectThat(saved.some(message => message.type === 'user' && message.uuid === uuid), 'The saved history does not hold the message under its id.');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  },
  async 'worker: runs on the chosen model, a restart pauses its card and the next start finishes the turn'() {
    const w = await worker(true);
    try {
      for (const name of 'abcdefgh') writeFileSync(join(w.spec.cwd, name + '.txt'), Array.from({ length: 30 }, (_, i) => name + ' line ' + i).join('\n'));
      const request = { clientId: 'job-1', spec: w.spec, selection: w.selection, outputSchema: w.schema,
        text: 'Read each of these files one at a time with the Read tool, in this order, as eight separate tool calls: a.txt, b.txt, c.txt, d.txt, e.txt, f.txt, g.txt, h.txt. Then report in "summary" how many lines each file has.' };
      const turn = await w.workers.start(w.thread, request as never);
      const key = `turn:${w.thread.id}:${turn.id}`;
      await until(() => w.card(key)?.content.includes('`Read`'), 'the worker to read a file');
      expectThat(/haiku/i.test(w.card(key)!.card?.footer ?? ''), 'The worker card does not name the chosen model: ' + w.card(key)!.card?.footer);
      w.workers.close();
      expectThat(w.card(key)?.content === 'Diswarm stopped during this turn. It continues when Diswarm is back.', 'The stopped worker card does not say it continues: ' + w.card(key)?.content);
      const next = w.again();
      await next.recover();
      await until(() => (w.card(key)?.card?.footer ?? '').endsWith('· Complete'), 'the picked-up turn to finish', 240);
      const row = w.store.db.query<{ status: string; resumes: number }, [string]>('SELECT status, resumes FROM claude_worker_turns WHERE turn=?').get(turn.id);
      expectThat(row?.status === 'completed' && row.resumes === 1, 'The turn was not picked up once and completed: ' + JSON.stringify(row));
      next.close();
    } finally { w.close(); }
  },
  async 'worker request: Cancel turn declines it and ends the turn as interrupted'() {
    const w = await worker(false);
    try {
      const done: string[] = [];
      w.workers.on('notification', packet => { if (packet.method === 'turn/completed') done.push((packet.params as { turn: { status: string } }).turn.status); });
      const request = { clientId: 'job-1', spec: w.spec, selection: w.selection, outputSchema: w.schema,
        text: 'Run exactly this command with the Bash tool: curl -s https://example.com -o /dev/null. Then report "done" in summary.' };
      const turn = await w.workers.start(w.thread, request as Parameters<typeof w.workers.start>[1]);
      const approval = await until(() => w.store.pendingApprovals()[0], 'the worker to ask for the command');
      const buttons = (w.card('approval:' + approval.token)!.buttons ?? []).map(b => b.label);
      expectThat(buttons.join() === 'Approve once,Decline,Cancel turn', 'Unexpected choices on a worker request: ' + buttons.join(', '));
      await w.workers.harness.approvals!.decide(w.binding, approval, { action: 'cancel', actor: owner });
      await until(() => done.length, 'the worker turn to end');
      expectThat(done[0] === 'interrupted' && w.card(`turn:${w.thread.id}:${turn.id}`)?.content === 'Turn interrupted.', 'The cancelled worker turn did not end as interrupted: ' + done[0]);
      w.workers.close();
    } finally { w.close(); }
  },
};

/** A real Claude swarm worker in a scratch checkout, with a store its cards are written to. */
async function worker(readOnly: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'diswarm-live-')); const cwd = join(dir, 'w1');
  mkdirSync(cwd);
  execFileSync('git', ['init', '-q', cwd]);
  writeFileSync(join(cwd, 'seed.txt'), 'seed\n');
  execFileSync('git', ['-C', cwd, 'add', '--all']);
  execFileSync('git', ['-C', cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'seed']);
  const store = new Store(join(dir, 'state.sqlite'));
  const host = { store, eligible: () => true, flush: async () => {},
    bindSession: async (harness: string, session: { id: string; cwd: string; name: string }) => {
      const binding = { threadId: harness + '/' + session.id, channelId: 'session-1', cwd: session.cwd, label: session.name, harness: { id: harness, nativeId: session.id, name: 'Claude Code' } };
      store.saveBinding(binding as never);
      return binding;
    } };
  const make = () => new ClaudeWorkers(host as never, claudeWorkerSdk({}), () => false, () => {});
  const workers = make();
  const model = (await workers.models()).find(option => /haiku/i.test(option.model + ' ' + option.name));
  expectThat(model, 'Claude offers no Haiku model for workers.');
  const spec = { id: 'w1', cwd, repository: '/r', revision: 'x', readOnly, provider: 'claude' as const };
  const selection = { model: model.model, provider: 'claude' as const };
  const thread = await workers.open(spec as never, undefined, selection);
  const binding = await workers.bindSession(thread, workers.epoch);
  return { workers, spec, selection, thread, binding, store, again: make,
    schema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false },
    card: (key: string) => { const row = store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key=?').get(key); return row ? JSON.parse(row.payload) as Delivery : undefined; },
    close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const codexChecks: Record<string, () => Promise<void>> = {
  async 'codex: a message becomes a turn, and the thread shows its answer or the allowance that stopped it'() {
    const codex = new CodexClient(defaultSocket(), 30000);
    const s = scratch(() => ({ socketPath: defaultSocket(), harnesses: { codex: { autoContinueAtUsageLimit: true } } }), codex);
    codex.start();
    try {
      await until(() => codex.connected, 'the Codex daemon to accept the connection', 15);
      const started = await codex.request<{ thread: { id: string } }>('thread/start', { cwd: s.work, ephemeral: false, sandbox: 'workspace-write', approvalPolicy: 'on-request' });
      const thread = started.thread.id;
      // A first message sent straight to the daemon, since Codex lists a session only once it has one.
      const first = new Promise<void>(resolve => codex.on('notification', packet => { if (packet.method === 'turn/completed' && packet.params?.threadId === thread) resolve(); }));
      await codex.request('turn/start', { threadId: thread, input: [{ type: 'text', text: 'Reply with the single word: ready', text_elements: [] }] });
      await Promise.race([first, sleep(120_000)]);
      const binding = await s.bridge.linkSession(thread, owner);
      expectThat(s.bridge.runtimes.status(owner).join() === 'Codex: connected', 'Unexpected status line: ' + s.bridge.runtimes.status(owner).join());
      const state = await s.bridge.serial(() => s.bridge.submit({ channelId: binding.channelId, id: '9401', userId: owner, name: 'Tester', text: 'Reply with the single word: ready' }));
      expectThat(state === 'queued', 'The message was not accepted: ' + state);
      const turn = await until(() => s.all().find(d => d.key.startsWith('turn:') && finished(d)), 'the turn to end');
      if (s.status(turn) === 'Complete') expectThat(/ready/i.test(turn.content), 'Unexpected answer: ' + turn.content);
      else {
        expectThat(/^Turn failed: .*usage limit/s.test(turn.content), 'The turn failed for another reason than the allowance: ' + turn.content);
        await until(() => s.all().some(d => d.content.startsWith('Usage limit reached. ')), 'the usage-limit notice', 20);
      }
      expectThat(s.store.input('9401')?.state === 'delivered', 'The message was not confirmed as delivered.');
      const usage = (await s.bridge.usage(binding.channelId, owner)).content;
      expectThat(/allowance|account limit/.test(usage), 'The usage card shows no allowance:\n' + usage);
      const picker = await s.bridge.modelPicker(binding.channelId, owner);
      expectThat(picker.models.length > 0 && picker.notice === 'Choose a model and effort, then Apply. Changes affect subsequent turns.', 'Unexpected model picker: ' + picker.notice);
      const mode = await s.bridge.permissionMode(binding.channelId, owner, 'default');
      expectThat(/^Mode: .+\. It applies from the next turn\.$/.test(mode), 'Unexpected mode reply: ' + mode);
      await codex.request('thread/archive', { threadId: thread }).catch(() => {});
    } finally { await s.close(); codex.stop(); }
  },
};

const filter = process.argv[2] ?? '';
const chosen = Object.entries(filter === 'codex' ? codexChecks : claudeChecks).filter(([name]) => filter === 'codex' || name.includes(filter));
if (!chosen.length) { console.error(`No live check matches "${filter}".`); process.exit(2); }
let failed = 0;
for (const [name, check] of chosen) {
  const started = Date.now();
  try {
    await check();
    console.log(`✓ ${name} (${((Date.now() - started) / 1000).toFixed(0)}s)`);
  } catch (error) {
    failed++;
    console.error(`✗ ${name}\n  ${error instanceof Error ? error.message : String(error)}`);
  }
}
console.log(failed ? `${failed} of ${chosen.length} live checks failed.` : `All ${chosen.length} live checks passed.`);
process.exit(failed ? 1 : 0);
