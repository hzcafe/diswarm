import { boardCommands } from '../scripts/board-cli-fixture.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { installIssueWork } from '../src/factory-triage.js';
import { FixtureRepository, scriptedFactoryInteraction } from '../scripts/swarm-factory-fixture.js';
import { tmpdir } from 'node:os';
import { interactRun } from '../src/discord-runs.js';
import { attachmentReceiptKey } from '../src/board-publication.js';
import {prepareDiscordPayload} from '../src/components.js';
import { expect, test, spyOn } from 'bun:test';
import { EventEmitter } from 'node:events';
import { ChannelType, MessageType, PermissionFlagsBits, type ThreadChannel } from 'discord.js';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Store } from '../src/store.js';
import { Bridge } from '../src/bridge.js';
import { stageBoardTasks } from '../src/board-task-stage.js';
import { activateTaskWriter,checkTaskCutover } from '../src/board-task-cutover.js';
import { recoverBoardTasks } from '../src/board-task-recovery.js';
import { boardCard, BoardService, boardCli } from '../src/board-service.js';
import { BoardInbox } from '../src/board-inbox.js';
import { TaskBoard } from '../src/board.js';
import { DiscordAdapter } from '../src/discord.js';
import { Swarm } from '../src/swarm.js';
import { SwarmRuns } from '../src/swarm-runs.js';
import { RpcError } from '../src/codex.js';
import { candidateFile, discussionFile, prepareWorkerCheckout, reviewerFile } from '../src/swarm-provider.js';
import { defaultArtifacts, swarmLaunchVersion, type Config } from '../src/config.js';
import type { ChatPort, Delivery, RequestId, Turn } from '../src/types.js';
import { reviewedCommandReceipts } from '../scripts/swarm-approval-receipts.js';

async function closeSwarmFixture(f: { swarm: Swarm; bridge: Bridge; board: BoardService; store: Store }) {
  await f.swarm.close();
  await f.bridge.stop();
  await f.board.close();
  f.store.close();
}

const actor = '11111111111111111', other = '22222222222222222';
test('reviewed prerequisite checkouts preserve binary changes and reject conflicts, corrupt evidence and a dirty recovery', async () => {
  const root = resolve(import.meta.dir, '../.cache/swarm-poc');
  mkdirSync(root, { recursive: true });
  const temp = mkdtempSync(join(root, 'dependency-')), repository = join(temp, 'seed');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args]);
  try {
    mkdirSync(repository);
    git(repository, 'init', '--quiet', '--template=');
    writeFileSync(join(repository, 'name'), 'seed\n');
    git(repository, 'add', 'name');
    git(repository, '-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgSign=false', 'commit', '--quiet', '-m', 'seed');
    const revision = git(repository, 'rev-parse', 'HEAD').toString().trim();
    const spec = (id: string) => ({ id, cwd: join(temp, id), repository, revision });
    const change = (task: string, entry: number, name: string, data: Buffer | string) => {
      writeFileSync(join(repository, name), data);
      git(repository, 'add', '--', name);
      const patch = git(repository, 'diff', '--binary', '--cached', 'HEAD');
      git(repository, 'reset', '--hard', '--quiet', 'HEAD');
      return { task, entry, hash: new Bun.CryptoHasher('sha256').update(patch).digest('hex'), read: () => patch };
    };
    const pixels = Buffer.from([0, 1, 255, 128, 7, 0]);
    const image = change('image', 10, 'image.bin', pixels);
    const first = change('first', 11, 'name', 'one\n');
    const conflicting = change('conflict', 12, 'name', 'two\n');
    const prepare = (id: string, inputs: typeof image[]) => prepareWorkerCheckout(spec(id), undefined, undefined, inputs);
    const a = await prepare('A', [image, first]);
    expect(await prepare('B', [image, first])).toBe(a);
    expect(await prepare('B', [image, first])).toBe(a);
    expect(readFileSync(join(temp, 'B', 'image.bin'))).toEqual(pixels);
    expect(readFileSync(join(temp, 'B', 'name'), 'utf8')).toBe('one\n');
    writeFileSync(join(temp, 'B', 'name'), 'external edit');
    await expect(prepare('B', [image, first])).rejects.toThrow();
    await expect(prepare('C', [first, conflicting])).rejects.toThrow();
    await expect(prepare('D', [{ ...image, read: () => Buffer.from('wrong bytes') }])).rejects.toThrow('digest');
    await expect(prepare('E', [{ ...image, read: () => { throw new Error('Expired file'); } }])).rejects.toThrow('Expired file');
    for (const id of ['C', 'D', 'E']) expect(existsSync(spec(id).cwd)).toBe(false);
    expect(readFileSync(join(repository, 'name'), 'utf8')).toBe('seed\n');
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test('worker discussion uses the recorded post and the latest visible message versions at launch', () => {
  const store = new Store(':memory:');
  const board = new TaskBoard(store, 'forum', () => {});
  try {
    const owner = 'discord:' + actor;
    const t = board.execute(owner, 'old', { action: 'create', text: 'Task', needs: [], channel: 'old', recordAfter: '10' });
    const reply = (message: string, text: string, editedAt?: number, channel = 'post') =>
      board.post(owner, channel + message + '-' + editedAt, text, t.id, { text, source: { channel, message, editedAt } }, () => {});
    reply('11', 'From a former post', undefined, 'old');
    board.unlink('old');
    const recorded = board.execute(owner, 'record', { action: 'link', id: t.id, channel: 'post', recordAfter: '100' });
    reply('101', 'Old version');
    reply('101', 'Corrected version', 12);
    reply('102', 'Deleted version');
    board.removeMessage('post', '102');
    const another = board.execute(owner, 'other', { action: 'create', text: 'Other task', needs: [], channel: 'other', recordAfter: '30' });
    board.post(owner, 'unrelated', {}, another.id, { text: 'Unrelated' }, () => {});
    for (let i = 0; i < 105; ++i) reply(String(110 + i), 'Discussion entry ' + i);
    const snapshot = board.snapshotDiscussion(recorded);
    reply('101', 'Changed after launch', 13);
    const lines = [...board.discussionLines(t.id, 'post', snapshot)].map(line => JSON.parse(line));
    expect(lines).toHaveLength(106);
    expect(lines[0]).toMatchObject({ actor: owner, text: 'Corrected version', message: '101' });
    expect(lines.slice(1).map(e => e.text)).toEqual(Array.from({ length: 105 }, (_, i) => 'Discussion entry ' + i));
    const fresh = [...board.discussionLines(t.id, 'post', board.snapshotDiscussion(recorded))].map(line => JSON.parse(line));
    expect(fresh.at(-1).text).toBe('Changed after launch');
  } finally { store.close(); }
});

class Daemon extends EventEmitter {
  connected = true; epoch = 'live';
  workers = new Map<string, any>();
  turns: Turn[] = [];
  reviewTurns: Turn[] = [];
  steerMode: 'accept' | 'lost' | 'reject' = 'accept';
  steers: {threadId:string;expectedTurnId:string;clientUserMessageId:string;input:{type:string;text:string}[]}[] = [];
  reviewStarted = Promise.withResolvers<string>();
  resumed = Promise.withResolvers<string>();
  resumedTurns: Turn[] = [];
  dependentReviewStarted = Promise.withResolvers<string>();
  dependentReviewTurns: Turn[] = [];
  extraTurns = new Map<string, Turn>();
  profiles = new Map<string, string>();
  subscriptions = new Map<string, string>();
  rejoined: string[] = [];
  decisions: { id: RequestId; result: unknown }[] = [];
  starts = 0; inputs = 0; interrupt = 0;
  dropDispatches = 0;
  lastDispatchDropped = Promise.withResolvers<void>();
  missingHistory = Promise.withResolvers<void>();
  interruptAcknowledgement?: Promise<void>;
  live = Promise.withResolvers<void>();
  constructor(private lost: 'session' | 'turn' | 'permissions' | 'unsent' | 'none', private executable?: string) { super(); }
  async request(method: string, p: any = {}): Promise<any> {
    const readOnly = p.permissions?.startsWith('discordex_review_') === true;
    const filesystem = { ':minimal': 'read', ':workspace_roots': readOnly ? 'read' : 'write', ...(this.executable ? { [this.executable]: 'read' } : {}) };
    if (method === 'thread/start') {
      expect(p.approvalPolicy).toBe(readOnly ? 'never' : 'on-request');
      this.starts++;
      const thread = { id: ['owned', 'reviewer', 'resumed-reviewer', 'dependent-reviewer'][this.starts - 1] ?? 'worker-' + this.starts, cwd: p.cwd, threadSource: p.threadSource, status: { type: 'idle' }, ephemeral: false };
      if (p.permissions !== 'pilot') {
        expect(p.config.default_permissions).toBe(p.permissions);
        expect(p.config.permissions[p.permissions]).toEqual({ filesystem, network: { enabled: false } });
        expect([...this.profiles.values()]).not.toContain(p.permissions);
      } else expect(p.config).toBeUndefined();
      this.profiles.set(thread.id, p.permissions);
      this.subscriptions.set(thread.id, this.epoch);
      this.workers.set(thread.id, thread);
      if (this.starts === 1) this.workers.set('foreign', { ...thread, id: 'foreign', threadSource: 'other-run' });
      if (this.lost === 'session' || this.lost === 'permissions') {
        this.connected = false;
        throw new Error('Connection lost before startup acknowledgement');
      }
      return { thread, cwd: p.cwd, runtimeWorkspaceRoots: [p.cwd], activePermissionProfile: { id: p.permissions }, approvalPolicy: p.approvalPolicy, approvalsReviewer: p.approvalsReviewer };
    }
    if (method === 'thread/resume') {
      const thread = this.workers.get(p.threadId);
      if (p.permissions === undefined) {
        expect(p).toEqual({ threadId: thread.id, excludeTurns: true });
        this.subscriptions.set(thread.id, this.epoch);
        return { thread };
      }
      expect(p).toMatchObject({ threadId: readOnly ? thread.id : 'owned', cwd: thread.cwd, runtimeWorkspaceRoots: [thread.cwd], excludeTurns: true,
        permissions: this.profiles.get(thread.id), approvalsReviewer: 'user', approvalPolicy: readOnly ? 'never' : 'on-request' });
      expect(p.config.default_permissions).toBe(p.permissions);
      expect(p.config.permissions[p.permissions].filesystem).toEqual(filesystem);
      this.subscriptions.set(thread.id, this.epoch);
      this.rejoined.push(thread.id);
      return { thread, cwd: p.cwd, runtimeWorkspaceRoots: this.lost === 'permissions' ? [p.cwd, '/'] : [p.cwd],
        activePermissionProfile: { id: p.permissions }, approvalPolicy: p.approvalPolicy, approvalsReviewer: p.approvalsReviewer };
    }
    if (method === 'thread/goal/get') return { goal: null };
    if (method === 'thread/list') return { data: [] };
    if (method === 'thread/loaded/list') return { data: [...this.workers.keys()] };
    if (method === 'thread/read') return { thread: this.workers.get(p.threadId) };
    if (method === 'turn/steer') {
      this.steers.push(p);
      if (this.steerMode === 'lost') throw new Error('Connection lost after dispatch');
      if (this.steerMode === 'reject') throw new RpcError(-32600, 'Turn has already ended');
      return {turnId:p.expectedTurnId};
    }
    if (method === 'thread/turns/list') {
      if (p.threadId.startsWith('worker-')) return { data: this.extraTurns.has(p.threadId) ? [this.extraTurns.get(p.threadId)] : [] };
      if (p.threadId === 'dependent-reviewer') return { data: this.dependentReviewTurns };
      if (p.threadId === 'reviewer') return { data: this.reviewTurns };
      if (p.threadId === 'resumed-reviewer') return { data: this.resumedTurns };
      if (p.threadId !== 'owned') throw new Error('Unexpected turn read');
      if (this.lost === 'unsent' && !this.turns.length) {
        this.missingHistory.resolve();
        throw new RpcError(-32600, 'thread owned is not materialized yet; thread/turns/list is unavailable before first user message');
      }
      return { data: this.turns };
    }
    if (method === 'turn/start') {
      expect(p.approvalPolicy).toBe(readOnly ? 'never' : 'on-request');
      if(readOnly) expect(p.outputSchema.properties).toHaveProperty(
        p.input[0].text.includes('Triage this GitHub issue') ? 'citations' : p.input[0].text.includes('issues in priority order') ? 'issues' : p.input[0].text.includes('one verdict') ? 'verdicts' : 'findings');
      expect(this.subscriptions.get(p.threadId)).toBe(this.epoch);
      expect(p.permissions).toBe(this.profiles.get(p.threadId));
      expect(p.approvalsReviewer).toBe('user');
      if (p.threadId.startsWith('worker-')) {
        this.inputs++;
        const turn:Turn={id:'turn-'+p.threadId,status:'inProgress',items:[{id:'input',type:'userMessage',clientId:p.clientUserMessageId}]};
        this.extraTurns.set(p.threadId,turn);
        return {turn};
      }
      if (p.threadId === 'dependent-reviewer') {
        this.inputs++;
        this.dependentReviewTurns = [{ id: 'dependent-review', status: 'inProgress', items: [{ id: 'input', type: 'userMessage', clientId: p.clientUserMessageId }] }];
        this.dependentReviewStarted.resolve(p.input[0].text);
        return { turn: this.dependentReviewTurns[0] };
      }
      if (p.threadId === 'resumed-reviewer') {
        this.inputs++;
        this.resumedTurns = [{ id: 'resumed-turn', status: 'inProgress', items: [{ id: 'resumed-input', type: 'userMessage', clientId: p.clientUserMessageId }] }];
        this.resumed.resolve(p.input[0].text);
        return { turn: this.resumedTurns[0] };
      }
      if (p.threadId === 'reviewer') {
        this.inputs++;
        this.reviewTurns = [{ id: 'review-turn', status: 'inProgress', items: [{ id: 'review-input', type: 'userMessage', clientId: p.clientUserMessageId }] }];
        this.reviewStarted.resolve(p.input[0].text);
        return { turn: this.reviewTurns[0] };
      }
      if (p.threadId !== 'owned') throw new Error('Wrong dispatch');
      if (this.dropDispatches > 0) {
        this.dropDispatches--;
        this.connected = false;
        if (!this.dropDispatches) this.lastDispatchDropped.resolve();
        throw new Error('Connection lost before dispatch');
      }
      this.inputs++;
      this.turns = [{ id: 'job-turn', status: 'inProgress', items: [{ id: 'input', type: 'userMessage', clientId: p.clientUserMessageId }] }];
      this.live.resolve();
      if (this.lost === 'turn') throw new Error('Reply lost');
      return { turn: this.turns[0] };
    }
    if (method === 'turn/interrupt') {
      if (this.profiles.get(p.threadId)?.startsWith('discordex_review_')) {
        const turn:Turn=(await this.request('thread/turns/list',{threadId:p.threadId})).data[0];
        expect(turn.id).toBe(p.turnId);
        this.interrupt++;
        turn.status='interrupted';
        this.emit('notification',{method:'turn/completed',params:{threadId:p.threadId,turn}});
        return {};
      }
      expect([p.threadId, p.turnId]).toEqual(['owned', 'job-turn']);
      this.interrupt++;
      await this.interruptAcknowledgement;
      this.turns[0]!.status = 'interrupted';
      this.emit('notification', { method: 'turn/completed', params: { threadId: 'owned', turn: this.turns[0] } });
      return {};
    }
    throw Error('Unexpected RPC ' + method);
  }
  async respond(id: RequestId, result: unknown): Promise<void> {
    this.decisions.push({ id, result });
    this.emit('decision', id, result);
  }
}

test('an existing worker binding reopens with its saved read-only profile and refuses a changed identity', async () => {
  const cwd = resolve(import.meta.dir, '../.cache/swarm-poc');
  const config: Config = { guildId:'guild', channelId:'sessions', boardForumId:'forum', stateDir:cwd, projectRoots:[cwd],
    socketPath:'', autoDiscover:false, allowedUserIds:[actor], approverUserIds:[actor] };
  const store = new Store(':memory:'), daemon = new Daemon('none');
  const chat: ChatPort = { checkThread:async () => {}, createThread:async () => { throw Error('Unexpected new channel'); },
    send:async () => { throw Error('Unexpected message'); }, edit:async () => { throw Error('Unexpected edit'); } };
  const bridge = new Bridge(config,daemon,store,chat);
  const board = new BoardService(store,'forum',()=>{},config);
  const supervisor = new Swarm(bridge,board);
  try {
    for (const id of ['verified','different']) {
      const spec = { id,cwd,revision:'sample',repository:cwd,readOnly:true };
      const thread = 'review-' + id;
      store.db.query(`INSERT INTO board_workers(id,request,forum,task,epoch,actor,channel,spec,deadline,renewAt,stage,thread)
        VALUES(?,?,'forum','task',1,'operator','post',?,0,0,'ended',?)`).run(id,id,JSON.stringify(spec),thread);
      store.saveBinding({ threadId:thread,parentThreadId:null,channelId:'linked-'+id,label:id,cwd,initialTurnId:null,checkpoint:null });
      daemon.workers.set(thread,{id:thread,cwd,status:{type:'idle'},threadSource:id==='verified'?'discordex-swarm/'+id:'cli'});
      daemon.profiles.set(thread,'discordex_review_'+id);
    }
    expect((await bridge.codexSessions.attach('review-verified')).channelId).toBe('linked-verified');
    await expect(bridge.codexSessions.attach('review-different')).rejects.toThrow('identity');
    expect(daemon.rejoined).toEqual(['review-verified']);
    expect(daemon.starts).toBe(0);
  } finally { await supervisor.close(); await bridge.stop(); await board.close(); store.close(); }
});

test('two bridges on the same daemon discover ordinary sessions and only their own forum workers', async () => {
  const cwd = resolve(import.meta.dir, '../.cache/swarm-poc');
  const config: Config = { guildId: 'guild', channelId: 'sessions', stateDir: cwd, projectRoots: [cwd], socketPath: '',
    autoDiscover: true, allowedUserIds: [actor], approverUserIds: [actor] };
  const codex = new Daemon('none');
  const managed = { id: 'managed', cwd, threadSource: 'discordex-swarm/96e70bf9-057e-4ed6-90e2-f88c5ff48bd3', status: { type: 'idle' } };
  const ordinary = { ...managed, id: 'cli', threadSource: 'cli' };
  const child = { ...ordinary, id: 'child', parentThreadId: managed.id };
  for (const t of [child, ordinary, managed]) codex.workers.set(t.id, t);
  const open = () => {
    const created: string[] = [];
    const store = new Store(':memory:');
    const unexpected = async () => { throw new Error('Unexpected Discord operation during discovery'); };
    const chat: ChatPort = { createThread: async t => { created.push(t.id); return t.id + '-session'; },
      checkThread: unexpected, send: unexpected, edit: unexpected };
    return { store, created, bridge: new Bridge(config, codex, store, chat, () => {}) };
  };
  const owner = open(), observer = open();
  try {
    for (const { bridge } of [owner, observer]) await bridge.codexSessions.notification({ method: 'thread/started', params: { thread: managed } });
    expect(owner.created).toEqual([]);
    await owner.bridge.codexSessions.bindWorkerSession(managed, codex.epoch);
    expect((await owner.bridge.codexSessions.sessions()).map(t => t.id).sort()).toEqual(['child', 'cli', 'managed']);
    expect((await observer.bridge.codexSessions.sessions()).map(t => t.id)).toEqual(['cli']);
    await expect(observer.bridge.codexSessions.attach(child.id)).rejects.toThrow('launching board');
    await expect(observer.bridge.codexSessions.attach(managed.id)).rejects.toThrow('launching board');
    await observer.bridge.codexSessions.serverRequest({ id: 8, method: 'item/commandExecution/requestApproval', params: { threadId: managed.id, command: 'git status' } });
    expect(observer.store.pendingApprovals()).toEqual([]);
    expect(observer.created).toEqual([]);
    expect(codex.inputs).toBe(0);
  } finally {
    await owner.bridge.stop(); await observer.bridge.stop();
    owner.store.close(); observer.store.close();
  }
});

test.each(['session','permissions','turn','unsent','unsent-cancel','unsent-twice','cancel','detach','review','dependency','decline','changes','outside','moderated','resume'] as const)('forum worker reconciles %s across a bridge restart', async scenario => {
  const pocRoot = resolve(import.meta.dir, '../.cache/swarm-poc');
  mkdirSync(pocRoot, { recursive: true, mode: 0o700 });
  const temp = mkdtempSync(join(pocRoot, 'run-')), repo = join(temp, 'repo'), workspaces = join(temp, 'workers');
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  git('init', '--quiet', '--template=', repo);
  writeFileSync(join(repo, 'README'), 'registered revision');
  git('-C', repo, 'add', 'README');
  git('-C', repo, '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgSign=false', 'commit', '--quiet', '-m', 'fixture');
  const revision = git('-C', repo, 'rev-parse', 'HEAD');
  writeFileSync(join(repo, 'README'), 'private uncommitted change');
  const config: Config = { guildId: 'guild', channelId: 'sessions', boardForumId: 'forum', stateDir: temp, projectRoots: [workspaces],
    autoDiscover: false, socketPath: '', allowedUserIds: [actor, other], approverUserIds: [actor], swarm: {
      repository: repo, revision, workspaceRoot: workspaces, permissionProfile: scenario === 'turn' ? 'pilot' : undefined,
      codexExecutable: scenario === 'session' || scenario === 'review' ? process.execPath : undefined,
      maxWorkers: 1, launcherUserIds: [actor], timeoutMinutes: 5 } };
  const dbPath = join(temp, 'state.sqlite');
  const lostSession = scenario === 'session' || scenario === 'permissions';
  const unsent = scenario === 'unsent' || scenario === 'unsent-cancel' || scenario === 'unsent-twice';
  const codex = new Daemon(lostSession || scenario === 'turn' ? scenario : unsent ? 'unsent' : 'none', config.swarm!.codexExecutable);
  codex.dropDispatches = scenario === 'unsent-twice' ? 2 : unsent ? 1 : 0;
  const sent: { channel: string; delivery: Delivery }[] = [];
  const chat: ChatPort = { createThread: async t => t.id + '-session', checkThread: async () => {},
    send: async (channel, delivery) => String(sent.push({ channel, delivery })),
    edit: async (channel, _id, delivery) => { sent.push({ channel, delivery }); } };
  const posts = new Map<string, any>();
  const forumPost = { id: 'post', isThread: () => true, parentId: 'forum',
    messages: { fetch: async ({ after }: { after: string }) => new Map([...posts].filter(([id]) => BigInt(id) > BigInt(after))) } };
  const open = () => {
    const store = new Store(dbPath);
    const bridge = new Bridge(config, codex, store, chat, () => {});
    const board = new BoardService(store, 'forum', () => {}, config);
    board.listen(temp);
    const supervisor = new Swarm(bridge, board);
    const adapter = new DiscordAdapter(config, store);
    const inbox = new BoardInbox(board, store, config, async () => forumPost as unknown as ThreadChannel, work => work());
    Object.assign(adapter, { bridge, swarm: supervisor, board, boardInbox: inbox });
    return { store, board, supervisor, adapter, inbox, bridge };
  };
  let { store, board, supervisor, adapter, inbox, bridge } = open();
  const restart = async () => {
    await supervisor.close(); await inbox.close(); await bridge.stop(); await board.close(); store.close();
    codex.epoch = crypto.randomUUID();
    codex.connected = true;
    ({ store, board, supervisor, adapter, inbox, bridge } = open());
  };
  const task = board.act('discord:' + actor, 'create', { action: 'create', text: 'Check the revision', needs: [], channel: 'post', recordAfter: '100' });
  const another = board.act('discord:' + other, 'second', { action: 'create', text: 'Second task', needs: [], channel: 'other-post', recordAfter: '120' });
  const checkpoint = scenario === 'dependency' ? board.act(task.owner, 'checkpoint', { action: 'create', text: 'Confirm A', needs: [task.id] }) : undefined;
  const dependent = board.act(task.owner, 'dependent', { action: 'create', text: 'Dependent', needs: checkpoint ? [checkpoint.id, task.id] : [task.id] });
  const waitFor = async (type: string, check: (event: any) => boolean = () => true, taskId = task.id) => {
    let cursor = 0;
    for (;;) {
      const events = JSON.parse(await boardCli(temp, ['wait', String(cursor), taskId]));
      if (events.some((e: any) => e.type === type && check(e))) return;
      cursor = events.at(-1).seq;
    }
  };
  const version = swarmLaunchVersion(config.swarm!);
  const paired = ['review','dependency','decline','cancel','changes','outside','moderated','resume'].includes(scenario);
  const requestsCopy = ['review','resume','decline','cancel','session'].includes(scenario);
  const reviewedText = requestsCopy ? crypto.randomUUID() + '\n' : 'reviewed revision\n';
  const control = (user: string, action: string, epoch: number, request: string, displayedVersion = version) => (adapter as any).interact({
    isChatInputCommand: () => false, isButton: () => true, guildId: 'guild', channelId: 'post', channel: forumPost,
    customId: action === 'unblock' ? `dx:board:unblock:${task.id}:${epoch}:${board.tasks.get(task.id).holdRevision}` :
      `dx:board:${action}:${task.id}:${epoch}:${displayedVersion}`, user: { id: user }, id: request,
    deferUpdate: async () => {}, followUp: async () => {} });
  const click = (user: string, displayedVersion = version) => control(user, paired ? 'pair' : 'launch', 0, 'launch-1', displayedVersion);
  try {
    await click(other); await click(actor, 'stale');
    expect(board.tasks.get(task.id).state).toBe('ready');
    await click(actor); await click(actor);
    expect(() => supervisor.launch(actor, 'other', 'other-post', another.id, 0, version)).toThrow('slots');
    if (lostSession) await waitFor('message.replied', e => e.text.includes('startup is unconfirmed'));
    else if (unsent) {
      await waitFor('message.replied', e => e.text.includes('delivery is unconfirmed'));
      if (scenario === 'unsent-cancel') {
        board.act(task.owner, 'cancel-empty', { action: 'cancel', id: task.id, reason: 'Cancel before the worker receives input.' });
        codex.workers.get('owned').status = { type: 'active' };
      }
    }
    else await codex.live.promise;
    if (scenario !== 'review') await restart();
    if (scenario === 'unsent-cancel') {
      await codex.missingHistory.promise;
      expect(() => supervisor.launch(actor, 'next', 'other-post', another.id, 0, version)).toThrow('slots');
      codex.workers.get('owned').status = { type: 'idle' };
      codex.emit('notification', { method: 'thread/status/changed', params: { threadId: 'owned', status: { type: 'idle' } } });
      await waitFor('message.replied', e => e.text.includes('slot was released'));
      expect(codex.inputs).toBe(0);
      expect(codex.interrupt).toBe(0);
      expect(board.tasks.get(task.id).state).toBe('canceled');
      supervisor.launch(actor, 'next', 'other-post', another.id, 0, version);
      await codex.reviewStarted.promise;
      expect(codex.inputs).toBe(1);
      return;
    }
    if (scenario === 'unsent-twice') {
      await waitFor('message.replied', e => e.text.includes('Retrying the worker input'));
      await codex.lastDispatchDropped.promise;
      await restart();
      await waitFor('task.failed');
      expect(codex.inputs).toBe(0);
      expect(codex.starts).toBe(1);
      return;
    }
    if (scenario === 'permissions') {
      await waitFor('task.failed');
      expect(board.tasks.get(task.id).reason).toContain('registered permissions');
      expect(board.tasks.get(dependent.id).state).toBe('waiting');
      expect(store.binding('owned')).toBeUndefined();
      expect(codex.rejoined).toEqual(['owned']);
      expect(codex.starts).toBe(1);
      expect(codex.inputs).toBe(0);
      return;
    }
    await codex.live.promise;
    if (scenario === 'session') expect(codex.rejoined).toEqual(['owned']);
    expect(readFileSync(join(codex.workers.get('owned').cwd, 'README'), 'utf8')).toBe('registered revision');
    expect(git('-C', codex.workers.get('owned').cwd, 'rev-parse', 'HEAD')).toBe(revision);
    expect(git('-C', codex.workers.get('owned').cwd, 'remote')).toBe('');
    expect(store.binding('owned')?.channelId).toBe('owned-session');
    expect(store.binding('foreign')).toBeUndefined();
    if (scenario === 'session') {
      const row = store.db.query<{ spec: string }, [string]>('SELECT spec FROM board_workers WHERE task=?').get(task.id)!;
      const spec = JSON.parse(row.spec);
      const discussion = () => board.tasks.discussionLines(task.id, 'post', spec.discussion);
      await prepareWorkerCheckout(spec, undefined, discussion());
      const replaced = join(temp, 'changed-history');
      writeFileSync(replaced, 'Unexpected contents');
      renameSync(replaced, join(spec.cwd, discussionFile));
      await expect(prepareWorkerCheckout(spec, undefined, discussion())).rejects.toThrow('discussion changed');
    }
    if (requestsCopy) {
      const cwd = codex.workers.get('owned').cwd;
      const command = 'cp -- ../../approval-receipt.txt README';
      const source = join(temp, 'approval-receipt.txt'), destination = join(cwd, 'README');
      writeFileSync(source, reviewedText);
      let copies = 0;
      codex.on('decision', (id, result) => {
        if (id === 43 && result.decision === 'accept') {
          copyFileSync(source, destination);
          codex.turns[0]!.items!.push({ id: 'copy', type: 'commandExecution', cwd, command, status: 'completed', exitCode: 0 });
          copies++;
        }
      });
      const request = { id: 43, method: 'item/commandExecution/requestApproval', params: {
        threadId: 'owned', turnId: 'job-turn', itemId: 'copy', cwd, command, availableDecisions: ['accept', 'decline'] } };
      const receive = async () => {
        await bridge.codexSessions.serverRequest(request);
        await bridge.flush();
        const prompt = store.pendingApprovals().find(a => a.epoch === codex.epoch && a.threadId === 'owned')!;
        const cards = sent.filter(s => s.delivery.buttons?.some(b => b.id === `dx:${prompt.token}:accept`));
        expect(cards.map(s => s.channel)).toEqual(['owned-session']);
        expect(JSON.stringify(cards[0]!.delivery)).toContain(command);
        expect(JSON.stringify(cards[0]!.delivery)).toContain(cwd);
        return { token: prompt.token, buttons: cards[0]!.delivery.buttons! };
      };
      let prompt = await receive();
      const press = (user: string, channelId: string, action = 'accept', card = prompt) => {
        const selected = card.buttons.find(b => b.id === `dx:${card.token}:${action}`)!;
        return (adapter as any).interact({ id: `test-${card.token}-${action}-${user}-${channelId}`, guildId: 'guild', channelId, user: { id: user },
          customId: selected.id, isChatInputCommand: () => false, isButton: () => true, isModalSubmit: () => false,
          deferUpdate: async () => {}, reply: async () => {}, followUp: async () => {} });
      };
      await press(other, 'owned-session');
      await press(actor, 'post');
      if (scenario === 'review') {
        const expired = prompt;
        await restart();
        bridge.start();
        await bridge.serial(async () => {});
        await bridge.flush();
        expect(store.approval(expired.token)?.state).toBe('expired');
        expect(codex.subscriptions.get('owned')).toBe(codex.epoch);
        prompt = await receive();
        expect(prompt.token).not.toBe(expired.token);
        await press(actor, 'owned-session', 'accept', expired);
        expect(store.db.query('SELECT interaction FROM discord_approval_decisions WHERE token=?').get(expired.token)).toBeNull();
      }
      expect(codex.decisions).toHaveLength(0);
      expect(copies).toBe(0);
      expect(readFileSync(destination, 'utf8')).toBe('registered revision');
      if (scenario === 'cancel') {
        const acknowledgement = Promise.withResolvers<void>();
        codex.interruptAcknowledgement = acknowledgement.promise;
        try {
          await (adapter as any).interact({ id: 'cancel-confirm', channelId: 'post', guildId: 'guild', channel: forumPost,
            user: { id: actor }, customId: `dx:board:cancel:${task.id}:1:claimed`, fields: { getTextInputValue: () => 'Stop the run' },
            isButton: () => false, isChatInputCommand: () => false, isFromMessage: () => true, isModalSubmit: () => true,
            deferUpdate: async () => {}, followUp: async () => {} });
          expect(board.tasks.get(task.id).state).toBe('canceled');
          await press(actor, 'owned-session');
          expect(codex.decisions).toHaveLength(0);
          expect(store.approval(prompt.token)?.state).toBe('expired');
          await bridge.codexSessions.serverRequest({ ...request, id: 44 });
          expect(store.resolveApproval(codex.epoch, 44)).toBeUndefined();
          expect(copies).toBe(0);
          expect(readFileSync(destination, 'utf8')).toBe('registered revision');
          expect(store.db.query('SELECT interaction FROM discord_approval_decisions WHERE token=?').get(prompt.token)).toBeNull();
          expect(() => supervisor.launch(actor, 'next', 'other-post', another.id, 0, version)).toThrow('slots');
        } finally { acknowledgement.resolve(); }
        await waitFor('message.replied', e => e.text.includes('interrupted'));
        expect(board.tasks.events(0, task.id).some(e => e.files?.length)).toBe(false);
        expect(codex.starts).toBe(1);
        expect(board.tasks.get(dependent.id).state).toBe('waiting');
        expect(store.db.query('SELECT stage FROM board_workers WHERE task=?').get(task.id)).toEqual({ stage: 'ended' });
        await bridge.codexSessions.serverRequest({ ...request, id: 44 });
        expect(store.resolveApproval(codex.epoch, 44)).toBeUndefined();
        await bridge.codexSessions.serverRequest({ ...request, id: 45, params: { ...request.params, turnId: 'manual-turn', itemId: 'status', command: 'git status --short' } });
        expect(store.resolveApproval(codex.epoch, 45)?.state).toBe('pending');
        supervisor.launch(actor, 'next', 'other-post', another.id, 0, version);
        expect(board.tasks.get(another.id).state).toBe('claimed');
        return;
      }
      const action = scenario === 'decline' ? 'decline' : 'accept';
      await press(actor, 'owned-session', action);
      await press(actor, 'owned-session', action);
      await press(actor, 'owned-session', action === 'accept' ? 'decline' : 'accept');
      expect(codex.decisions).toEqual([{ id: 43, result: { decision: action } }]);
      expect(copies).toBe(action === 'accept' ? 1 : 0);
      if (action === 'accept') await bridge.codexSessions.notification({ method: 'item/completed', params: {
        threadId: 'owned', turnId: 'job-turn', item: codex.turns[0]!.items!.find(i => i.id === 'copy')! } });
      expect(reviewedCommandReceipts(store.db, 'forum')).toEqual([]);
      expect(readFileSync(destination, 'utf8')).toBe(action === 'accept' ? reviewedText : 'registered revision');
      await bridge.codexSessions.notification({ method: 'serverRequest/resolved', params: { threadId: 'owned', requestId: 43 } });
      await bridge.flush();
      expect(store.approval(prompt.token)?.state).toBe('resolved');
      expect(store.db.query('SELECT interaction,actor,action FROM discord_approval_decisions WHERE token=?').all(prompt.token))
        .toEqual([{ interaction: `test-${prompt.token}-${action}-${actor}-owned-session`, actor, action }]);
      expect(board.tasks.events(0, task.id).some(e => e.text?.includes(command))).toBe(false);
      if (action === 'decline') {
        const turn = codex.turns[0]!;
        turn.status = 'completed';
        turn.items!.push({ id: 'final', type: 'agentMessage', phase: 'final_answer',
          text: JSON.stringify({ status: 'blocked', summary: 'The receipt copy was declined.' }) });
        codex.emit('notification', { method: 'turn/completed', params: { threadId: 'owned', turn } });
        await waitFor('task.blocked');
        expect(board.tasks.get(task.id).question).toBe('The receipt copy was declined.');
        expect(board.tasks.get(dependent.id).state).toBe('waiting');
        expect(board.tasks.events(0, task.id).some(e => e.files?.length)).toBe(false);
        expect(codex.starts).toBe(1);
        return;
      }
    }
    if (scenario === 'detach') {
      board.unlink('post');
      await waitFor('task.failed');
      expect(board.tasks.get(task.id).reason).toContain('detached');
    } else {
      codex.turns[0]!.status = 'completed';
      const message = { id: 'final', type: 'agentMessage', phase: 'final_answer', text: '{"status":"completed","summary":"Revision verified."}' };
      codex.turns[0]!.items!.push(scenario === 'moderated' ? { ...message, moderation: { moderated: true } } : message);
      const worker = codex.workers.get('owned');
      if (!requestsCopy) writeFileSync(join(worker.cwd, 'README'), scenario === 'changes' ? 'wrong revision\n' : reviewedText);
      const candidate = execFileSync('git', ['-C', worker.cwd, 'diff', '--binary', revision]);
      if (paired) {
        const out = join(worker.cwd, candidateFile(codex.turns[0]!.items![0]!.clientId));
        if (scenario === 'outside') symlinkSync(join(repo, 'README'), out);
        else writeFileSync(out, candidate);
      }
      if(scenario==='dependency') store.db.exec("CREATE TRIGGER lose_review_reservation BEFORE INSERT ON board_workers WHEN NEW.request LIKE '%-review' BEGIN SELECT RAISE(ABORT,'fixture lost reviewer reservation'); END");
      codex.emit('notification', { method: 'turn/completed', params: { threadId: 'owned', turn: codex.turns[0] } });
      if(scenario==='dependency'){
        await waitFor('message.replied',e=>Boolean(e.files?.length));
        await supervisor.close();
        const pair=store.db.query<{candidate:string;reviewer:string|null},[]>('SELECT candidate,reviewer FROM board_worker_reviews').get()!;
        const accepted=JSON.parse(pair.candidate);
        expect(pair.reviewer).toBeNull();
        expect(accepted.hash).toBe(new Bun.CryptoHasher('sha256').update(candidate).digest('hex'));
        expect(board.tasks.get(task.id).epoch).toBe(1);
        writeFileSync(join(worker.cwd,candidateFile(codex.turns[0]!.items![0]!.clientId)),'changed after acceptance');
        store.db.exec('DROP TRIGGER lose_review_reservation');
        await restart();
      }
      if (scenario === 'outside' || scenario === 'moderated') {
        await waitFor('task.failed');
        expect(board.tasks.events(0, task.id).some(e => e.files?.length)).toBe(false);
      } else if (paired) {
        const brief = await codex.reviewStarted.promise;
        const hash = new Bun.CryptoHasher('sha256').update(candidate).digest('hex');
        expect(brief).toContain(hash);
        expect(codex.workers.get('reviewer').cwd).not.toBe(codex.workers.get('owned').cwd);
        expect(readFileSync(join(codex.workers.get('reviewer').cwd, reviewerFile(hash, true)))).toEqual(candidate);
        expect(board.tasks.get(task.id)).toMatchObject({ state: 'claimed', epoch: 2 });
        expect(board.tasks.get(dependent.id).state).toBe('waiting');
        const entry = board.tasks.events(0, task.id).find(e => e.files?.length)!;
        const download = join(temp, 'received');
        await boardCli(temp, ['file', task.id, String(entry.seq), hash, '--output', download]);
        expect(readFileSync(download)).toEqual(candidate);
        await restart();
        await click(actor);
        const reviewerCwd = codex.workers.get('reviewer').cwd;
        git('-C', reviewerCwd, 'apply', '--check', reviewerFile(hash, true));
        git('-C', reviewerCwd, 'apply', reviewerFile(hash, true));
        const accepted = readFileSync(join(reviewerCwd, 'README'), 'utf8') === reviewedText;
        expect(accepted).toBe(scenario !== 'changes');
        codex.reviewTurns[0]!.status = 'completed';
        const status = scenario === 'resume' ? 'blocked' : accepted ? 'completed' : 'failed';
        codex.reviewTurns[0]!.items!.push({ ...message, text: JSON.stringify({ status,
          summary: status === 'blocked' ? 'Which file should I verify?' : 'Independent verdict.' }) });
        codex.emit('notification', { method: 'turn/completed', params: { threadId: 'reviewer', turn: codex.reviewTurns[0] } });
        if (scenario === 'resume') {
          await waitFor('task.blocked');
          expect(board.tasks.get(task.id).review).toEqual({ entry: entry.seq, revision, hash });
          await restart();
          posts.set('201', { id: '201', type: MessageType.Reply, guildId: 'guild', channel: forumPost, channelId: 'post',
            content: 'Verify README.', author: { id: actor, bot: false }, attachments: new Map() });
          await control(other, 'unblock', 2, 'not-creator');
          expect(board.tasks.get(task.id).state).toBe('blocked');
          await control(actor, 'unblock', 2, 'answer-1');
          await control(actor, 'pair', 2, 'old-pair');
          expect(board.tasks.get(task.id).state).toBe('ready');
          await control(actor, 'review', 2, 'resume-1');
          const prompt = await codex.resumed.promise;
          expect(prompt).toContain(discussionFile);
          expect(prompt).toContain(hash);
          const cwd = codex.workers.get('resumed-reviewer').cwd;
          const log = readFileSync(join(cwd, discussionFile), 'utf8').trim().split('\n').map(line => JSON.parse(line));
          expect(log.some(e => e.question === 'Which file should I verify?')).toBe(true);
          expect(log.filter(e => e.text === 'Verify README.').map(e => e.actor)).toEqual([task.owner]);
          expect(log.some(e => e.text === another.text)).toBe(false);
          expect(readFileSync(join(cwd, reviewerFile(hash, true)))).toEqual(candidate);
          expect(readFileSync(join(cwd, 'README'), 'utf8')).toBe('registered revision');
          git('-C', cwd, 'apply', reviewerFile(hash, true));
          expect(readFileSync(join(cwd, 'README'), 'utf8')).toBe(reviewedText);
          expect(board.tasks.get(dependent.id).state).toBe('waiting');
          codex.resumedTurns[0]!.status = 'completed';
          codex.resumedTurns[0]!.items!.push({ ...message, text: '{"status":"completed","summary":"Independent verdict."}' });
          codex.emit('notification', { method: 'turn/completed', params: { threadId: 'resumed-reviewer', turn: codex.resumedTurns[0] } });
        }
        await waitFor(accepted ? 'task.completed' : 'task.failed');
        if (checkpoint) {
          expect(board.tasks.get(dependent.id).state).toBe('waiting');
          const claimed = board.work(task.owner, 'claim-checkpoint', 'claim', checkpoint.id, 0);
          board.work(task.owner, 'complete-checkpoint', 'complete', checkpoint.id, claimed.epoch, 'Checkpoint complete.');
        }
        expect(board.tasks.get(dependent.id).state).toBe(accepted ? 'ready' : 'waiting');
        expect(board.tasks.get(task.id)[accepted ? 'result' : 'reason']).toBe('Independent verdict.');
        expect(board.tasks.get(task.id).reviewedPatch).toEqual(accepted ? { entry: entry.seq, revision, hash } : undefined);
        if (scenario === 'dependency') {
          // Reopen a store with an A review recorded by the previous bridge version.
          store.db.query("UPDATE board_events SET fact=json_remove(fact,'$.reviewedPatch') WHERE root=? AND fact->>'$.type'='task.completed'").run(task.id);
          store.db.query("UPDATE board_tasks SET view=json_remove(view,'$.reviewedPatch') WHERE id=?").run(task.id);
          board.act(task.owner, 'link-B', { action: 'link', id: dependent.id, channel: 'dependent-post', recordAfter: '200' });
          await restart();
          supervisor.launch(actor, 'launch-B', 'dependent-post', dependent.id, 0, version, 'pair');
          const implementerBrief = await codex.resumed.promise;
          const cwd = codex.workers.get('resumed-reviewer').cwd;
          const base = git('-C', cwd, 'rev-parse', 'HEAD');
          expect(base).not.toBe(revision);
          expect(implementerBrief).toContain(base);
          const manifest = git('-C', cwd, 'log', '-1', '--format=%B');
          expect(manifest).toContain(`${task.id} entry ${entry.seq} sha256 ${hash}`);
          expect(manifest.split(hash)).toHaveLength(2);
          expect(readFileSync(join(cwd, 'README'), 'utf8')).toBe(reviewedText);
          expect(git('-C', cwd, 'status', '--porcelain')).toBe('');
          const result = reviewedText + 'Consumed by B\n';
          writeFileSync(join(cwd, 'README'), result);
          const patch = execFileSync('git', ['-C', cwd, 'diff', '--binary', base]);
          const input = codex.resumedTurns[0]!.items![0]!.clientId;
          writeFileSync(join(cwd, candidateFile(input)), patch);
          codex.resumedTurns[0]!.status = 'completed';
          codex.resumedTurns[0]!.items!.push(message);
          codex.emit('notification', { method: 'turn/completed', params: { threadId: 'resumed-reviewer', turn: codex.resumedTurns[0] } });
          const reviewBrief = await codex.dependentReviewStarted.promise;
          const independent = codex.workers.get('dependent-reviewer').cwd;
          expect(reviewBrief).toContain(base);
          expect(git('-C', independent, 'rev-parse', 'HEAD')).toBe(base);
          const secondHash = new Bun.CryptoHasher('sha256').update(patch).digest('hex');
          git('-C', independent, 'apply', reviewerFile(secondHash, true));
          expect(readFileSync(join(independent, 'README'), 'utf8')).toBe(result);
          codex.dependentReviewTurns[0]!.status = 'completed';
          codex.dependentReviewTurns[0]!.items!.push(message);
          codex.emit('notification', { method: 'turn/completed', params: { threadId: 'dependent-reviewer', turn: codex.dependentReviewTurns[0] } });
          await waitFor('task.completed', () => true, dependent.id);
          const completedB = JSON.parse(await boardCli(temp, ['show', dependent.id]));
          expect(completedB.reviewedPatch).toMatchObject({ base, revision, hash: secondHash });
          expect(codex.inputs).toBe(4);
          return;
        }
        const receipts = reviewedCommandReceipts(store.db, 'forum');
        if (requestsCopy) {
          expect(receipts).toMatchObject([{ task: task.id, post: 'post', entry: entry.seq, candidateHash: hash, revision,
            workerThread: 'owned', workerTurn: 'job-turn', reviewerThread: scenario === 'resume' ? 'resumed-reviewer' : 'reviewer',
            actor, itemId: 'copy', approvalChannel: 'owned-session' }]);
          expect(reviewedCommandReceipts(store.db, 'other-forum')).toEqual([]);
          if (scenario === 'resume') {
            store.db.query("UPDATE approvals SET packet=json_set(packet,'$.params.turnId','another-turn') WHERE threadId='owned'").run();
          } else {
            const state = store.turnState('owned', 'job-turn')!;
            state.turn.items!.find(i => i.id === 'copy')!.exitCode = 1;
            store.db.query('UPDATE turn_cards SET json=? WHERE threadId=? AND turnId=?').run(JSON.stringify(state), 'owned', 'job-turn');
          }
          expect(reviewedCommandReceipts(store.db, 'forum')).toEqual([]);
        } else expect(receipts).toEqual([]);
      } else {
        await waitFor('task.completed');
        expect(board.tasks.get(task.id).result).toBe('Revision verified.');
      }
    }
    const total = scenario === 'resume' ? 3 : scenario === 'review' || scenario === 'changes' ? 2 : 1;
    expect(codex.starts).toBe(total); expect(codex.inputs).toBe(total);
  } finally {
    await supervisor.close();
    if (scenario === 'cancel' || scenario === 'detach') expect(codex.interrupt).toBe(1);
    await inbox.close(); await bridge.stop(); await board.close(); store.close(); rmSync(temp, { recursive: true, force: true });
  }
});

test('managed forum reserves a pair once, recovers its accepted patch, and runs a dependent from the reviewed checkout', async () => {
  const temp = mkdtempSync('/tmp/dx-supervised-'),
    repo = join(temp, 'repo'),
    state = join(temp, 'state'),
    forum = '72',
    post = '81',
    childPost = '82';
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  git('init', '-q', '--template=', repo);
  writeFileSync(join(repo, 'receipt.txt'), 'Pending\n');
  git('-C', repo, 'add', 'receipt.txt');
  git(
    '-C',
    repo,
    '-c',
    'commit.gpgSign=false',
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@localhost',
    'commit',
    '-qm',
    'fixture'
  );
  const swarm = {
    repository: repo,
    revision: git('-C', repo, 'rev-parse', 'HEAD'),
    workspaceRoot: join(temp, 'workers'),
    launcherUserIds: [actor],
    maxWorkers: 1,
    timeoutMinutes: 5
  };
  const conf: Config = {
    guildId: '71',
    channelId: '73',
    boardForumId: forum,
    stateDir: state,
    projectRoots: [temp],
    allowedUserIds: [actor],
    approverUserIds: [actor],
    autoDiscover: false,
    socketPath: '',
    swarm
  };
  const codex = new Daemon('none'),
    chat: ChatPort = {
      createThread: async (t) => t.id + '-session',
      checkThread: async () => {},
      send: async () => '300',
      edit: async () => {}
    };
  let canUsePost = true;
  const open = () => {
    const store = new Store(join(state, 'discordex.sqlite')),
      bridge = new Bridge(conf, codex, store, chat, () => {});
    const board = new BoardService(
      store,
      forum,
      () => {},
      conf,
      async (m) => canUsePost && m === actor
    );
    board.listen(state);
    const supervisor = new Swarm(bridge, board),
      adapter = new DiscordAdapter(conf, store, board);
    Object.assign(adapter, { bridge, swarm: supervisor });
    return { store, board, bridge, supervisor, adapter };
  };
  let { store, board, bridge, supervisor, adapter } = open();
  const close = async () => {
    await supervisor.close();
    await bridge.stop();
    await board.close();
    await adapter.client.destroy();
    store.close();
  };
  const restart = async () => {
    await close();
    ({ store, board, bridge, supervisor, adapter } = open());
  };
  const wait = async (check: () => boolean) => {
    const deadline = Date.now() + 12000;
    while (!check()) {
      if (Date.now() > deadline)
        throw new Error(
          'Timed out at ' +
            store.db.query<{ s: string }, []>('SELECT group_concat(stage) AS s FROM board_workers').get()?.s
        );
      await Bun.sleep(15);
    }
  };
  const controls = async (id: string, channel: string, mode: string, nonce: string) => {
    const task = await board.readTask(id);
    const button = boardCard(forum, task, swarm, true, true, false).buttons?.find((b) =>
      b.id.startsWith('dx:board:' + mode + ':')
    );
    expect(button).toBeDefined();
    const interaction = {
      id: nonce,
      user: { id: actor },
      guildId: conf.guildId,
      channelId: channel,
      channel: { isThread: () => true, parentId: forum },
      customId: button!.id,
      isButton: () => true,
      isChatInputCommand: () => false,
      isModalSubmit: () => false,
      deferUpdate: async () => {},
      reply: async (v: any) => {
        throw new Error(v.content);
      },
      followUp: async (v: any) => {
        throw new Error(v.content);
      }
    };
    await (adapter as any).interact(interaction);
    return interaction;
  };
  const finish = (thread: string, turn: Turn, status = 'completed') => {
    turn.status = 'completed';
    turn.items!.push({
      id: 'final',
      type: 'agentMessage',
      phase: 'final_answer',
      text: JSON.stringify({ status, summary: status === 'blocked' ? 'Which receipt?' : 'Verified receipt' })
    });
    codex.emit('notification', { method: 'turn/completed', params: { threadId: thread, turn } });
  };
  const cli = boardCommands(state);
  try {
    await cli('create', 'seed');
    await cli('drain');
    const stage = await stageBoardTasks(state, forum, join(temp, 'stages'), 'live'),
      park = (await checkTaskCutover(state, forum, stage.directory, 0)).handoff!;
    await activateTaskWriter(state, forum, stage.directory, park.ticket);
    await cli('resume');
    const owner = 'discord:' + actor;
    const task = await board.createTask(
      owner,
      '101',
      { action: 'create', text: 'Prepare a receipt patch', channel: post, recordAfter: '101', needs: [],labels:{lane:'supervised'} },
      false
    );
    const child = await board.createTask(
      owner,
      '102',
      { action: 'create', text: 'Read the reviewed receipt', channel: childPost, recordAfter: '102', needs: [task.id] },
      false
    );
    expect(() => board.tasks.get(task.id)).toThrow();
    const deliver = async () => {
      while (
        await board.deliverNativeCards(
          async () => {},
          async (t) => (t.id === task.id ? '200' : '201'),
          async (post, d) => {
            const message = String(1000 + d.boardTask!.entry!);
            if (d.artifacts?.length)
              store.setMeta(
                'attachments:' + post + ':' + message,
                JSON.stringify(d.artifacts.map((f) => ({ id: '999', name: f.name, hash: f.hash })))
              );
            return { id: message, complete: true };
          }
        )
      ) {}
    };
    await deliver();
    canUsePost = false;
    await expect(controls(task.id, post, 'pair', 'denied')).rejects.toThrow('launcher or original task post');
    expect(store.db.query('SELECT id FROM board_workers').get()).toBeNull();
    canUsePost = true;
    store.db.exec(
      "CREATE TRIGGER first_claim BEFORE UPDATE OF response ON board_managed_requests WHEN NEW.request='launch-fixture' BEGIN SELECT RAISE(ABORT,'lost native claim receipt'); END"
    );
    const click = await controls(task.id, post, 'pair', 'launch-fixture');
    await wait(() =>
      Boolean(
        store.db.query("SELECT 1 FROM board_managed_requests WHERE request='launch-fixture' AND response IS NULL").get()
      )
    );
    expect(codex.starts).toBe(0);
    await supervisor.close();
    store.db.exec('DROP TRIGGER first_claim');
    await restart();
    await (adapter as any).interact(click);
    await codex.live.promise;
    const worker = codex.workers.get('owned'),
      job = codex.turns[0]!.items![0]!.clientId;
    expect((await board.readTask(task.id)).holder).toBe('swarm:' + job);
    writeFileSync(join(worker.cwd, 'receipt.txt'), 'Checked\n');
    const patch = execFileSync('git', ['-C', worker.cwd, 'diff', '--binary', 'HEAD']);
    const path = join(worker.cwd, candidateFile(job));
    writeFileSync(path, patch);
    await cli('drain');
    store.db.exec(
      "CREATE TRIGGER interrupt_handoff BEFORE INSERT ON board_workers WHEN NEW.request LIKE '%-review' BEGIN SELECT RAISE(ABORT,'lost reviewer reservation'); END"
    );
    finish('owned', codex.turns[0]!);
    await wait(() =>
      Boolean(
        store.db.query('SELECT 1 FROM board_worker_reviews WHERE candidate IS NOT NULL AND reviewer IS NULL').get()
      )
    );
    await supervisor.close();
    writeFileSync(path, 'changed after acceptance');
    store.db.exec('DROP TRIGGER interrupt_handoff');
    store.db.exec("CREATE TRIGGER hold_reviewer BEFORE INSERT ON board_managed_requests WHEN NEW.request LIKE '%-review' AND json_extract(NEW.command,'$.action')='claim' BEGIN SELECT RAISE(ABORT,'delay reviewer claim'); END");
    await restart();
    await wait(()=>board.scopedTask(task.id).state==='ready');
    await cli('resume');
    await expect(cli('claim',task.id,'--profile','competitor')).rejects.toThrow('different worker reservation');
    await expect(cli('claim','--ready','--from',owner,'--label','lane=supervised','--profile','competitor')).rejects.toThrow('No ready task');
    await cli('drain');
    store.db.exec('DROP TRIGGER hold_reviewer');
    await codex.reviewStarted.promise;
    const reviewer = codex.workers.get('reviewer'),
      hash = new Bun.CryptoHasher('sha256').update(patch).digest('hex');
    expect(readFileSync(join(reviewer.cwd, reviewerFile(hash, true)))).toEqual(patch);
    expect(git('-C', reviewer.cwd, 'rev-parse', 'HEAD')).toBe(swarm.revision);
    finish('reviewer', codex.reviewTurns[0]!, 'blocked');
    await wait(() => board.scopedTask(task.id).state === 'blocked');
    const blocked = await board.readTask(task.id);
    expect(blocked.review).toMatchObject({ hash, revision: swarm.revision });
    const unblock = { action: 'unblock' as const, id: task.id, epoch: 2, expectedRevision: blocked.holdRevision };
    await expect(board.ownerControl('discord:' + other, 'wrong', unblock)).rejects.toThrow('creator');
    await board.postLocal(owner, 'answer', task.id, 'Verify receipt.txt');
    await board.ownerControl(owner, 'answer-1', unblock);
    await cli('resume');
    await controls(task.id, post, 'review', 'resume-review');
    await codex.resumed.promise;
    expect(readFileSync(join(codex.workers.get('resumed-reviewer').cwd, reviewerFile(hash, true)))).toEqual(patch);
    finish('resumed-reviewer', codex.resumedTurns[0]!);
    await wait(() => board.scopedTask(task.id).state === 'completed');
    const reviewed = await board.readTask(task.id);
    expect(reviewed.reviewedPatch).toMatchObject({ hash, revision: swarm.revision });
    expect((await board.readTask(child.id)).state).toBe('ready');
    await cli('resume');
    await controls(child.id, childPost, 'launch', 'dependent');
    await codex.dependentReviewStarted.promise;
    expect(readFileSync(join(codex.workers.get('dependent-reviewer').cwd, 'receipt.txt'), 'utf8')).toBe('Checked\n');
    finish('dependent-reviewer', codex.dependentReviewTurns[0]!);
    await wait(() => board.scopedTask(child.id).state === 'completed');
    expect(codex.starts).toBe(4);
    expect(store.binding('foreign')).toBeUndefined();
    const independent = await cli('create', 'Standalone instructions', task.id, '--claim', '--profile', 'cli-worker');
    const ask = () => cli('ask', independent.id, '1', 'Which file?', '--profile', 'cli-worker', '--request-id', 'which-file');
    const question = await ask();
    const last = (await cli('history', independent.id, '--profile', 'cli-worker')).at(-1);
    expect(last).toMatchObject({ type: 'task.blocked', question: 'Which file?' });
    expect(question.holdRevision).toBe(last.seq);
    expect((await board.readTask(independent.id)).holdRevision).toBe(last.seq);
    const unblocked = await cli('unblock', independent.id, '1', '--profile', 'cli-worker');
    expect(unblocked.state).toBe('ready');
    expect(await ask()).toEqual(question);
    await deliver();
    await cli('drain');
    const seal = await cli('seal-native', park.ticket);
    const restored = await recoverBoardTasks(state, seal.stage, seal.writer, join(temp, 'restored'));
    const db = new Store(join(restored.directory, 'discordex.sqlite'));
    try {
      const recovered = new TaskBoard(db, forum, () => {});
      expect(recovered.get(task.id).reviewedPatch).toEqual(reviewed.reviewedPatch);
    } finally {
      db.close();
    }
  } finally {
    await close();
    rmSync(temp, { recursive: true, force: true });
  }
}, 45000);

for (const writer of ['source', 'native'])
  test(
    'mobile Pipeline runs fence named work, stop only their owned turn and preserve a reviewed outcome on ' + writer,
    async () => {
      const dir = mkdtempSync('/tmp/dx-mobile-run-'),
        repo = join(dir, 'repo'),
        state = join(dir, 'state');
      mkdirSync(state);
      const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
      git('init', '-q', '--template=', repo);
      writeFileSync(join(repo, 'item'), 'initial\n');
      git('-C', repo, 'add', 'item');
      git(
        '-C',
        repo,
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@invalid',
        '-c',
        'commit.gpgSign=false',
        'commit',
        '-qm',
        'fixture'
      );
      const forum = '72',
        left = '81',
        hidden = '82',
        right = '83';
      const config: Config = {
        guildId: '71',
        channelId: '73',
        boardForumId: forum,
        stateDir: state,
        projectRoots: [dir],
        allowedUserIds: [actor, other],
        approverUserIds: [actor],
        autoDiscover: false,
        socketPath: '',
        swarm: {
          repository: repo,
          revision: git('-C', repo, 'rev-parse', 'HEAD'),
          workspaceRoot: join(dir, 'workers'),
          launcherUserIds: [actor],
          maxWorkers: 2,
          timeoutMinutes: 5
        }
      };
      const codex = new Daemon('none');
      let counter = 10000;
      const sessionIds = new Map<string, string>();
      const chat: ChatPort = {
        createThread: async (t) => {
          const channel = String(1000 + sessionIds.size);
          sessionIds.set(t.id, channel);
          return channel;
        },
        checkThread: async () => {},
        send: async () => String(++counter),
        edit: async () => {}
      };
      // Deny the selected Discord request. The independent run supervisor still sees its own access response.
      const deniedPost = new AsyncLocalStorage<string>();
      let sessionWrite = true;
      const open = () => {
        const store = new Store(join(state, 'discordex.sqlite')),
          bridge = new Bridge(config, codex, store, chat, () => {});
        const board = new BoardService(
          store,
          forum,
          () => {},
          config,
          async (member, channel) => channel !== deniedPost.getStore() && !(member === other && channel === hidden)
        );
        board.listen(state);
        const swarm = new Swarm(bridge, board),
          adapter = new DiscordAdapter(config, store, board);
        Object.assign(adapter, { bridge, swarm });
        const bot = '900';
        Object.defineProperty(adapter.client, 'user', { value: { id: bot } });
        const guild = {
          members: {
            fetch: async ({ user }: { user: string }) => ({ id: user, isCommunicationDisabled: () => false })
          },
          roles: { fetch: async () => [] }
        };
        const parent = {
          guildId: config.guildId,
          id: config.channelId,
          type: ChannelType.GuildText,
          guild,
          permissionsFor: ({ id }: { id: string }) => ({
            has: (flags: unknown) =>
              (id === actor || id === bot) && (flags !== PermissionFlagsBits.SendMessagesInThreads || sessionWrite)
          })
        };
        Object.assign(adapter.client.channels, {
          fetch: async (id: string) => {
            if (id === parent.id) return parent;
            if (![...sessionIds.values()].includes(id)) return null;
            return { guildId: config.guildId, id, parentId: parent.id, type: ChannelType.PublicThread, guild };
          }
        });
        return { store, bridge, board, swarm, adapter };
      };
      let f = open();
      const close = async () => {
        await f.swarm.close();
        await f.bridge.stop();
        await f.board.close();
        await f.adapter.client.destroy();
        f.store.close();
      };
      const phone = async (
        channel: string,
        opts: {
          action?: string;
          button?: string;
          id?: string;
          member?: string;
          tasks?: string;
          workers?: number;
          minutes?: number;
          nonce?: string;
          public?: boolean;
          menu?: string;
          value?: string;
          modal?: string;
          note?: string;
        } = {}
      ) => {
        let response: any,
          privatePanel = false;
        const input: any = {
          id: opts.nonce ?? crypto.randomUUID(),
          commandName: 'diswarm',
          guildId: config.guildId,
          user: { id: opts.member ?? actor, username: 'pilot-launcher' },
          channelId: channel,
          channel: { isThread: () => true, parentId: forum },
          customId: opts.button ?? opts.menu ?? opts.modal,
          values: [opts.value],
          fields: { getTextInputValue: () => opts.note },
          showModal: async (modal: any) => {
            response = modal;
          },
          message: { flags: { has: () => !opts.public } },
          isChatInputCommand: () => !opts.button && !opts.menu && !opts.modal,
          isButton: () => !!opts.button,
          isModalSubmit: () => !!opts.modal,
          isStringSelectMenu: () => !!opts.menu,
          options: {
            getSubcommandGroup: () => 'run',
            getSubcommand: () => opts.action ?? 'status',
            getString: (k: string) => (k === 'tasks' ? opts.tasks : k==='id' ? opts.id : null),
            getInteger: (k: string) => (k === 'workers' ? opts.workers : k === 'minutes' ? opts.minutes : null)
          },
          deferReply: async (v: any) => {
            privatePanel = !!v.flags;
            input.deferred = true;
          },
          deferUpdate: async () => {
            input.deferred = true;
          },
          reply: async (v: any) => {
            response = v;
          },
          editReply: async (v: any) => {
            response = v;
          }
        };
        await (f.adapter as any).interact(input);
        const steer = response.components
          ?.flatMap((r: any) => r.components)
          .find((b: any) => b.data.placeholder === 'Steer an active turn');
        return {
          steer: steer && { menu: steer.data.custom_id as string, value: steer.toJSON().options[0].value as string },
          text: response.content as string,
          privatePanel,
          modal: response.data?.custom_id as string,
          draftText: response.toJSON?.().components?.[0]?.components?.[0]?.value as string | undefined,
          menu: response.components
            ?.flatMap((r: any) => r.components)
            .find((b: any) => b.data.placeholder === 'Add guidance to a task')?.data.custom_id as string,
          button: (name: string) =>
            response.components?.flatMap((r: any) => r.components).find((b: any) => b.data.label === name)?.data
              .custom_id
        };
      };
      const wait = async (check: () => boolean) => {
        const until = performance.now() + 10000;
        while (!check()) {
          if (performance.now() > until)
            throw new Error(
              'Run timeout: ' + JSON.stringify(f.store.db.query('SELECT phase,activity,reason FROM board_runs').all())
            );
          await Bun.sleep(15);
        }
      };
      const settle = async (beforeDelivery?: () => Promise<void>) => {
        await f.bridge.flush();
        if (writer === 'native')
          while (
            await f.board.deliverNativeCards(
              async () => {
                await beforeDelivery?.();
              },
              async () => {
                await beforeDelivery?.();
                return String(++counter);
              },
              async (channel, d, _retry, original) => {
                await beforeDelivery?.();
                const id = original ?? String(++counter);
                const files = (d.artifacts ?? []).map((a) => ({ id: String(++counter), name: a.name, hash: a.hash }));
                f.store.setMeta(attachmentReceiptKey(channel, id, d), JSON.stringify(files));
                return { id, complete: true };
              }
            )
          ) {}
      };
      try {
        if (writer === 'native') {
          await boardCli(state, ['create', 'seed']);
          await boardCli(state, ['drain']);
          const stage = await stageBoardTasks(state, forum, join(dir, 'stage'), 'live');
          const parked = (await checkTaskCutover(state, forum, stage.directory, 0)).handoff!;
          await activateTaskWriter(state, forum, stage.directory, parked.ticket);
          await boardCli(state, ['resume']);
        }
        const create = (text: string, channel: string, needs: string[] = []) =>
          f.board.createTask(
            'discord:' + actor,
            '10' + channel,
            { action: 'create', text, channel, recordAfter: '10' + channel, needs },
            false
          );
        const gate = await f.board.createTask(
          'discord:' + actor,
          '1088',
          { action: 'create', text: 'Open the independent lane', channel: '88', recordAfter: '1088', needs: [] },
          true
        );
        const a = await create('First pipeline', left),
          b = await create('Private queued audit', hidden),
          c = await create('Other pipeline', right, [gate.id]);
        const plan = a.id;
        expect((await phone(left, { action: 'start', tasks: plan, workers: 3 })).text).toContain('ceilings');
        expect((await phone(left, { action: 'start', member: other })).text).toContain('launcher');
        const launched = await phone(left, { action: 'start', tasks: plan, workers: 1, nonce: 'start-first' });
        expect(launched.text).toContain('Pipeline run');
        expect(launched.privatePanel).toBe(true);
        const id = launched.button('Refresh').split(':')[3];
        expect(
          (await phone(left, { action: 'start', tasks: plan, workers: 1, nonce: 'start-first' })).button('Refresh')
        ).toContain(id);
        await wait(() => codex.turns.length === 1);
        const additional = { action: 'add', id, tasks: b.id, nonce: 'add-hidden' };
        expect((await phone(left, additional)).text).toContain('Private queued audit');
        expect((await phone(left, additional)).text).toContain('Private queued audit');
        expect((await phone(left, { ...additional, tasks: c.id })).text).toContain('different work');

        await expect(
          Promise.resolve().then(() =>
            f.swarm.launch(actor, 'outside', hidden, b.id, b.epoch, swarmLaunchVersion(config.swarm!), 'pair')
          )
        ).rejects.toThrow(/run/);
        const shown = await phone(left, { button: 'dx:run:view:' + id, public: true, member: other });
        expect(shown.privatePanel).toBe(true);
        expect(shown.text).not.toContain('Private queued audit');
        expect(shown.text).not.toContain(hidden + '>');
        expect(shown.button('Stop run')).toBeUndefined();
        expect((await phone(right, { id })).text).toContain('unavailable');
        const independent = await phone(right, { action: 'start', workers: 1 });
        const second = independent.button('Refresh').split(':')[3];
        expect(second).not.toBe(id);
        const selection = { menu: independent.menu, value: '0' };
        const note = 'Verify the imported receipt bytes';
        const tampered = await phone(left, selection);
        expect(tampered.text).toContain('unavailable');
        expect((await phone(right, { ...selection, member: other })).text).toContain('unavailable');
        const stale = (await phone(right, selection)).modal;
        await f.board.postLocal('discord:' + actor, 'ordinary-guidance-lookalike', c.id, 'Run guidance · ' + note);
        const conflict = await phone(right, { modal: stale, note });
        expect(conflict.text).toContain('Your draft is saved');
        expect(conflict.text).toContain(note);
        const retry = conflict.button('Review saved guidance');
        expect((await phone(right, { button: retry, member: other })).modal).toBeUndefined();
        await close();
        f = open();
        const reopened = await phone(right, { button: retry });
        expect(reopened.draftText).toBe(note);
        const draft = reopened.modal;
        const submission = { modal: draft, note, nonce: 'guide-right' };
        expect((await deniedPost.run(right, () => phone(right, submission))).text).toContain('unavailable');
        const accepted = await phone(right, submission);
        expect(accepted.text).toContain('Guidance recorded');
        expect((await phone(right, submission)).text).toBe(accepted.text);
        expect((await phone(right, { ...submission, note: 'different' })).text).toContain('different guidance');
        if (writer === 'native') {
          const entered = Promise.withResolvers<void>(),
            release = Promise.withResolvers<void>();
          const delivery = settle(async () => {
            entered.resolve();
            await release.promise;
          });
          await entered.promise;
          const observed = f.board.readReplyTip(c.id).then(
            (value) => ({ value }),
            (error) => ({ error })
          );
          try {
            await Bun.sleep(5200);
          } finally {
            release.resolve();
          }
          await delivery;
          const read = await observed;
          expect('value' in read && read.value.text).toContain(note);
        }
        await close();
        f = open();
        expect((await phone(right, submission)).text).toBe(accepted.text);
        const firstNote = (await phone(left, { menu: launched.menu, value: '1' })).modal;
        expect((await phone(left, { modal: firstNote, note: 'Other run private note' })).text).toContain(
          'Guidance recorded'
        );
        await f.board.workerControl('discord:' + actor, 'open-lane', 'complete', gate.id, gate.epoch, 'Available');
        await wait(() => codex.reviewTurns.length === 1);
        const readDiscussion = (thread: string) =>
          readFileSync(join(codex.workers.get(thread)!.cwd, discussionFile), 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
        const trusted = (thread: string) =>
          readDiscussion(thread)
            .filter((row) => row.type === 'guidance')
            .map((row) => [row.actor, row.text]);
        expect(trusted('reviewer')).toEqual([['discord:' + actor, 'Run guidance · ' + note]]);
        expect(
          readDiscussion('reviewer').some((row) => row.type === 'reply' && row.text === 'Run guidance · ' + note)
        ).toBe(true);
        const reviewNote = 'Double-check the final newline';
        const during = (await phone(right, selection)).modal;
        const reviewEntry = await phone(right, { modal: during, note: reviewNote });
        expect(reviewEntry.text).toContain('Guidance recorded');
        const obsolete = (await phone(right, selection)).modal;
        const withdrawn = await phone(right, { modal: obsolete, note: 'Obsolete reviewer instruction' });
        await settle();
        const update = async (entry: number, body: string | null) => {
          const selection = { task: c.id, channel: right, boundary: c.recordAfter!, entry };
          const tip = await f.board.corrections.read(actor, selection);
          await f.board.corrections.change(actor, crypto.randomUUID(), selection, tip.revision, body);
        };
        const revised = 'Verify the trailing newline in the reviewed patch';
        const entryNumber = (response: string) => Number(response.match(/entry (\d+)\./)![1]);
        await update(entryNumber(reviewEntry.text), revised);
        await update(entryNumber(withdrawn.text), null);
        expect(trusted('reviewer')).toHaveLength(1);
        await settle();
        const cardKey = 'board-run:' + forum + ':' + id,
          originalCard = f.store.messageId(cardKey);
        expect(originalCard).toBeTruthy();
        const active = (await phone(right, { id: second })).steer!;
        expect(active?.value).toBeTruthy();
        expect((await phone(left, active)).modal).toBeUndefined();
        expect((await phone(right, { ...active, member: other })).modal).toBeUndefined();
        const openSteer = async () => (await phone(right, active)).modal;
        const body = 'Private instruction for the selected worker';
        const send = async (modal: string, note = body) => phone(right, { modal, note });
        const oldForm = await openSteer();
        expect(oldForm).toMatch(/^dx:run:send-steer:/);
        sessionWrite = false;
        expect((await phone(right, { id: second })).steer).toBeUndefined();
        const blank = await phone(right, active);
        expect(blank.modal).toMatch(/^dx:run:send-steer:/);
        expect((await send(blank.modal)).text).toContain('unavailable');
        expect((await send(oldForm)).text).toContain('unavailable');
        sessionWrite = true;
        const actualTurn = codex.reviewTurns[0]!;
        codex.reviewTurns = [{ ...actualTurn, id: 'replacement-turn' }];
        try {
          expect((await send(oldForm)).text).toContain('no longer active');
        } finally {
          codex.reviewTurns = [actualTurn];
        }
        expect(codex.steers).toHaveLength(0);
        // The daemon correlation for this form is already taken, so its submission leaves no run receipt either.
        const taken = await openSteer(),
          correlation = 'run-steer-' + taken.split(':')[3];
        f.store.db
          .query("INSERT INTO pending_steers(id,threadId,turnId,payload) VALUES(?,'elsewhere','elsewhere','{}')")
          .run(correlation);
        try {
          expect((await send(taken)).text).toContain('daemon correlation');
          expect(f.store.db.query('SELECT count(*) AS n FROM board_run_steers').get()).toEqual({ n: 0 });
          expect(codex.steers).toHaveLength(0);
        } finally {
          f.store.db.query('DELETE FROM pending_steers WHERE id=?').run(correlation);
        }
        codex.steerMode = 'reject';
        const rejected = await openSteer();
        expect((await phone(right, { modal: rejected, note: body, nonce: 'steer-collision' })).text).toContain(
          'Codex rejected'
        );
        expect((await phone(right, { modal: await openSteer(), note: body, nonce: 'steer-collision' })).text).toContain(
          'interaction already submitted'
        );
        expect((await send(rejected)).text).toContain('Codex rejected');
        codex.steerMode = 'accept';
        const acceptedForm = await openSteer();
        expect((await send(acceptedForm)).text).toContain('Codex accepted');
        expect((await send(acceptedForm)).text).toContain('Codex accepted');
        expect((await send(acceptedForm, 'Changed instruction')).text).toContain('different steer');
        codex.steerMode = 'lost';
        const uncertain = await openSteer();
        expect((await send(uncertain)).text).toContain('unconfirmed');
        expect(codex.steers).toHaveLength(3);
        const echoId = codex.steers[2]!.clientUserMessageId;
        for (const request of codex.steers)
          expect(request).toMatchObject({
            threadId: 'reviewer',
            expectedTurnId: 'review-turn',
            input: [{ type: 'text', text: '[Discord: pilot-launcher; user ID: ' + actor + ']\n' + body }]
          });
        const audits = () =>
          f.store.db
            .query<
              { id: string; outcome: string; published: string },
              []
            >('SELECT id,outcome,published FROM board_run_steers ORDER BY rowid')
            .all();
        await wait(() => audits().length === 3 && audits().every((row) => row.outcome === row.published));
        expect(audits().map((row) => row.outcome)).toEqual(['Rejected', 'Accepted', 'Unconfirmed']);
        await close();
        f = open();
        expect((await send(uncertain)).text).toContain('unconfirmed');
        const echo = (threadId: string, turnId: string) =>
          f.bridge.codexSessions.notification({
            method: 'item/completed',
            params: {
              threadId,
              turnId,
              item: { id: 'steer-echo-' + turnId, type: 'userMessage', clientId: echoId, content: [] }
            }
          });
        await echo('owned', 'review-turn');
        await echo('reviewer', 'foreign-turn');
        expect(audits()[2]!.outcome).toBe('Unconfirmed');
        await echo('reviewer', 'review-turn');
        await wait(() => audits()[2]!.published === 'Accepted');
        expect((await send(uncertain)).text).toContain('Codex accepted');
        expect(codex.steers).toHaveLength(3);
        const auditEntries = (await f.board.history(0, c.id)).filter((e) => e.text?.includes('Steer active turn'));
        expect(auditEntries.map((e) => e.text!.split(' · ').at(-1))).toEqual([
          'Rejected',
          'Accepted',
          'Unconfirmed',
          'Accepted'
        ]);
        expect(auditEntries.every((e) => e.actor === 'discord:' + actor && !e.text!.includes(body))).toBe(true);
        await settle();
        const protectedEntry = { task: c.id, channel: right, boundary: c.recordAfter!, entry: auditEntries[0]!.seq };
        await expect(f.board.corrections.read(actor, protectedEntry)).rejects.toThrow();
        const firstAudit =
          writer === 'source'
            ? f.store.db
                .query<
                  { payload: string },
                  [number]
                >("SELECT payload FROM outbox WHERE json_extract(payload,'$.boardTask.entry')=? AND json_extract(payload,'$.boardTask.audit.member') IS NOT NULL")
                .get(protectedEntry.entry)
            : f.store.db
                .query<
                  { payload: string },
                  [string, number]
                >('SELECT payload FROM board_managed_replies WHERE id=? AND entry=?')
                .get(c.id, protectedEntry.entry);
        expect(JSON.parse(firstAudit!.payload).boardTask.audit).toMatchObject({
          member: actor,
          recordAfter: c.recordAfter
        });
        expect(JSON.parse(firstAudit!.payload).boardTask.contributor).toBeUndefined();
        expect(firstAudit!.payload).not.toContain(body);
        expect((await f.board.history(0, a.id)).some((e) => e.text?.includes('Steer active turn'))).toBe(false);
        const reportedAt = Math.floor(Date.now() / 1000) - 90;
        f.store.saveTokenUsage('owned', {
          total: { totalTokens: 42, inputTokens: 37, outputTokens: 5 },
          reportedAt
        });
        const current = await phone(left, { id });
        expect(current.text).toContain('42 tokens');
        expect(current.text).toContain('Last usage report <t:' + reportedAt + ':R>');
        expect(current.text).toContain('<#' + sessionIds.get('owned') + '>');
        const peer = await phone(left, { member: other, id });
        expect(peer.text).not.toContain('42 tokens');
        expect(peer.text).not.toContain(String(reportedAt));
        expect(peer.text).not.toContain('<#' + sessionIds.get('owned') + '>');
        const ask = await phone(left, { button: current.button('Stop run') });
        expect(ask.text).toContain('interrupt this run');
        const stop = ask.button('Confirm stop');
        expect((await phone(left, { button: stop, member: other })).text).toContain('unavailable');
        expect((await deniedPost.run(left, () => phone(left, { button: stop }))).text).toContain('unavailable');
        // The durable card update fails. The run stays active and no turn is interrupted.
        f.store.db.exec(`CREATE TEMP TRIGGER refuse_run_card BEFORE UPDATE OF payload ON outbox
      WHEN OLD.key GLOB 'board-run:*' BEGIN SELECT RAISE(ABORT,'fixture card failure'); END`);
        try {
          expect((await phone(left, { button: stop })).text).toContain('fixture card failure');
          expect(
            f.store.db.query<{ phase: string }, string[]>('SELECT phase FROM board_runs WHERE id=?').get(id)?.phase
          ).toBe('active');
          expect(codex.interrupt).toBe(0);
        } finally {
          f.store.db.exec('DROP TRIGGER refuse_run_card');
        }
        await phone(left, { button: stop });
        await wait(
          () =>
            f.store.db.query<{ phase: string }, string[]>('SELECT phase FROM board_runs WHERE id=?').get(id)?.phase ===
            'stopped'
        );
        expect(codex.interrupt).toBe(1);
        expect(codex.reviewTurns[0]!.status).toBe('inProgress');
        expect((await phone(left, { button: stop })).text).toContain('Stopped');
        expect(codex.interrupt).toBe(1);
        expect(f.board.scopedTask(b.id).state).toBe('ready');
        expect(f.board.scopedTask(c.id).state).toBe('claimed');
        await settle();
        expect(f.store.messageId(cardKey)).toBe(originalCard);
        const implementer = f.store.db
          .query<
            { id: string; spec: string },
            string[]
          >('SELECT w.id,w.spec FROM board_run_workers l JOIN board_workers w ON w.id=l.worker WHERE l.run=?')
          .get(second)!;
        const spec = JSON.parse(implementer.spec);
        writeFileSync(join(spec.cwd, 'item'), 'fixed\n');
        const patch = execFileSync('git', ['-C', spec.cwd, 'diff', '--binary']);
        writeFileSync(join(spec.cwd, candidateFile(implementer.id)), patch);
        const finish = (thread: string, turn: Turn) => {
          turn.status = 'completed';
          turn.items!.push({
            id: 'final',
            type: 'agentMessage',
            phase: 'final_answer',
            text: JSON.stringify({ status: 'completed', summary: 'checked fixture' })
          });
          codex.emit('notification', { method: 'turn/completed', params: { threadId: thread, turn } });
        };
        finish('reviewer', codex.reviewTurns[0]!);
        await wait(() => codex.resumedTurns.length === 1);
        expect(
          f.store.db
            .query<{ n: number }, string[]>('SELECT COUNT(*) AS n FROM board_run_workers WHERE run=?')
            .get(second)!.n
        ).toBe(2);
        expect(codex.workers.get('resumed-reviewer')?.cwd).not.toBe(spec.cwd);
        expect((await send(oldForm)).text).toMatch(/unavailable|no longer active/);
        expect(codex.steers).toHaveLength(3);
        expect(trusted('resumed-reviewer')).toEqual([
          ['discord:' + actor, 'Run guidance · ' + note],
          ['discord:' + actor, revised]
        ]);
        expect(
          readDiscussion('resumed-reviewer').some(
            (row) => row.text?.includes('Other run private note') || row.text?.includes('Obsolete reviewer instruction')
          )
        ).toBe(false);
        for (const [index, thread] of ['reviewer','resumed-reviewer'].entries()) {
          f.store.saveTokenUsage(thread, {total:{totalTokens:10,inputTokens:7,outputTokens:3},reportedAt:reportedAt+index});
        }
        const usage = await phone(right,{id:second});
        expect(usage.text).toContain('20 tokens from 2/2 workers');
        expect(usage.text).toContain('Oldest usage report <t:'+reportedAt+':R> · latest <t:'+(reportedAt+1)+':R>');
        finish('resumed-reviewer', codex.resumedTurns[0]!);
        await wait(
          () =>
            f.store.db.query<{ phase: string }, string[]>('SELECT phase FROM board_runs WHERE id=?').get(second)
              ?.phase === 'completed'
        );
        expect((await phone(right, { id: second })).text).toContain('Completed');
        expect((await phone(right, submission)).text).toBe(accepted.text);
        expect((await phone(right, { modal: draft, note: 'too late' })).text).toContain('unavailable');
        expect(f.board.scopedTask(c.id).reviewedPatch?.hash).toBe(Bun.SHA256.hash(patch, 'hex'));
        expect(codex.inputs).toBe(3);
        expect(f.store.db.query('SELECT 1 FROM board_run_workers WHERE worker=?').get('foreign')).toBeNull();
        const payloadFor = (run: string): Delivery =>
          JSON.parse(
            f.store.db
              .query<{ payload: string }, string[]>('SELECT payload FROM outbox WHERE key=?')
              .get('board-run:' + forum + ':' + run)!.payload
          );
        const delivery = payloadFor(id),
          otherDelivery = payloadFor(second);
        const transport = new DiscordAdapter(config, f.store, f.board) as any;
        Object.assign(transport, { swarm: f.swarm });
        Object.defineProperty(transport.client, 'user', { value: { id: '900' } });
        let writes = 0,
          edits = 0,
          remote: any;
        const apply = (body: any) => ({
          id: '90000',
          author: { id: '900' },
          channelId: left,
          components: body.components,
          attachments: new Map()
        });
        transport.channel = async () => ({
          send: async (body: any) => {
            writes++;
            remote = apply(body);
            throw new Error('lost run-card acknowledgement');
          },
          messages: {
            fetch: async (opts: any) => (opts.message ? remote : new Map([['90000', remote]])),
            edit: async (msg: string, body: any) => {
              expect(msg).toBe('90000');
              edits++;
              remote = apply(body);
              return remote;
            }
          }
        });
        try {
          await expect(transport.send(left, delivery, 'fixture')).rejects.toThrow('lost run-card acknowledgement');
          expect(await transport.send(left, delivery, 'fixture', false, true)).toBe('90000');
          await transport.edit(left, '90000', delivery);
          remote = apply(prepareDiscordPayload(otherDelivery).payload);
          await expect(transport.edit(left, '90000', delivery)).rejects.toThrow('no longer identifies');
          await expect(deniedPost.run(left, () => transport.send(left, delivery, 'fixture', false, true))).rejects.toThrow('unavailable');
          expect(writes).toBe(1);
          expect(edits).toBe(1);
        } finally {
          await transport.client.destroy();
        }
        // Persist two reservations without delivering a turn, then recover past their run-wide deadline.
        codex.connected = false;
        const fourth = await create('Parallel work', '84'),
          fifth = await create('Would run next', '85');
        const expiring = await phone(hidden, {
          action: 'start',
          tasks: [b.id, fourth.id, fifth.id].join(' '),
          workers: 2,
          minutes: 1
        });
        const expires = expiring.button('Refresh').split(':')[3];
        const count = () =>
          f.store.db
            .query<{ n: number }, string[]>('SELECT COUNT(*) AS n FROM board_run_workers WHERE run=?')
            .get(expires)!.n;
        await wait(() => count() === 2);
        await close();
        const past = spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
        try {
          f = open();
          await wait(
            () =>
              f.store.db.query<{ phase: string }, string[]>('SELECT phase FROM board_runs WHERE id=?').get(expires)
                ?.phase === 'timed-out'
          );
          expect((await phone(hidden, { id: expires })).text).toContain('Timed out');
          expect(f.board.scopedTask(fifth.id).state).toBe('ready');
          expect(codex.inputs).toBe(3);
          expect(count()).toBe(2);
        } finally {
          past.mockRestore();
        }
        await close();
        f = open();
        const upstream = await create('External prerequisite', '86');
        const dependent = await create('Wait for the external task', '87', [upstream.id]);
        const waiting = await phone('87', { action: 'start', workers: 1 });
        const waitingId = waiting.button('Refresh').split(':')[3];
        await f.board.ownerControl('discord:' + actor, 'cancel-prereq', {
          action: 'cancel',
          id: upstream.id,
          reason: 'External requirement withdrawn'
        });
        await wait(
          () =>
            f.store.db
              .query<{ activity: string }, string[]>('SELECT activity FROM board_runs WHERE id=?')
              .get(waitingId)?.activity === 'Blocked'
        );
        expect((await phone('87', { id: waitingId })).text).toContain('Blocked');
        await f.board.ownerControl('discord:' + actor, 'cancel-dependent', {
          action: 'cancel',
          id: dependent.id,
          reason: 'End waiting run'
        });
        await wait(
          () =>
            f.store.db.query<{ phase: string }, string[]>('SELECT phase FROM board_runs WHERE id=?').get(waitingId)
              ?.phase === 'failed'
        );
        expect((await phone('87', { id: waitingId })).text).toContain('Failed');
        expect((await phone(right, { id: second })).text).toContain('Completed');
        expect(codex.inputs).toBe(3);
        if (writer === 'native') {
          await boardCli(state, ['drain']);
          await settle();
          const handoff = f.board.writerHandoff()!;
          const sealed = JSON.parse(await boardCli(state, ['seal-native', handoff.ticket]));
          const cli = (process.env.DISWARM_ACCEPTANCE_BINARY ?? process.env.DISCORDEX_ACCEPTANCE_BINARY)
            ? [(process.env.DISWARM_ACCEPTANCE_BINARY ?? process.env.DISCORDEX_ACCEPTANCE_BINARY)]
            : [process.execPath, join(import.meta.dir, '../src/cli.ts')];
          const restored =
            await Bun.$`${cli} board recover-task-delta ${state} ${sealed.stage} ${sealed.writer} ${join(dir, 'rollback')}`
              .quiet()
              .json();
          const archive = new Store(join(restored.directory, 'discordex.sqlite'));
          try {
            expect(archive.messageId(cardKey)).toBe(originalCard);
            const recoveredConfig = { ...config, stateDir: restored.directory };
            const recoveredBoard = new BoardService(
              archive,
              forum,
              () => {},
              recoveredConfig,
              async () => true
            );
            const recoveredBridge = new Bridge(recoveredConfig, codex, archive, chat, () => {});
            const recoveredRuns = new SwarmRuns(
              recoveredBridge,
              recoveredBoard,
              () => {
                throw new Error('A completed run dispatched work');
              },
              () => {}
            );
            try {
              const target = recoveredBoard.scopedTask(c.id),
                guidance = recoveredRuns.guidanceEntries(implementer.id, c.id);
              const discussion = Array.from(
                recoveredBoard.discussionLines(c.id, right, recoveredBoard.snapshotDiscussion(target), guidance),
                (line) => JSON.parse(line)
              );
              expect(discussion.filter((entry) => entry.type === 'guidance').map((entry) => entry.text)).toEqual([
                'Run guidance · ' + note,
                revised
              ]);
              expect(
                (
                  await recoveredRuns.guide(
                    actor,
                    right,
                    second,
                    0,
                    Number(draft.split(':').at(-1)),
                    submission.nonce,
                    note
                  )
                ).seq
              ).toBe(entryNumber(accepted.text));
              expect(
                archive.db.query('SELECT id,outcome,published FROM board_run_steers ORDER BY rowid').all()
              ).toEqual(audits());
              expect(
                (await recoveredBoard.history(0, c.id)).filter((e) => e.text?.includes('Steer active turn'))
              ).toEqual(auditEntries);
              expect(
                await recoveredRuns.steer(
                  actor,
                  'pilot-launcher',
                  right,
                  uncertain.split(':').at(-1)!,
                  'cold-replay',
                  body,
                  async () => true
                )
              ).toBe('Accepted');
              expect(codex.steers).toHaveLength(3);
              expect(archive.outgoing().filter((row) => row.key.startsWith('board-entry:'))).toHaveLength(0);
            } finally {
              await recoveredRuns.close();
              await recoveredBoard.close();
              await recoveredBridge.stop();
            }
            expect(
              archive.db.query<{ phase: string }, string[]>('SELECT phase FROM board_runs WHERE id=?').get(second)
                ?.phase
            ).toBe('completed');
            expect(
              archive.db.query<{ phase: string }, string[]>('SELECT phase FROM board_runs WHERE id=?').get(expires)
                ?.phase
            ).toBe('timed-out');
            expect(
              archive.db
                .query<{ n: number }, string[]>('SELECT COUNT(*) AS n FROM board_run_workers WHERE run=?')
                .get(second)!.n
            ).toBe(2);
            expect(archive.outgoing().some((d) => d.key === cardKey)).toBe(false);
          } finally {
            archive.close();
          }
        }
      } finally {
        await close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30000
  );

for (const writer of ['source', 'native'])
  test(
    'enrolled worker joins one task, submits one patch and gets an independent review on ' + writer,
    async () => {
      const dir = mkdtempSync('/tmp/dx-joined-'),
        state = join(dir, 'state'),
        repo = join(dir, 'repo');
      const forum = '72',
        origin = '81',
        hidden = '82',
        member = other,
        git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
      mkdirSync(state);
      git('init', '-q', '--template=', repo);
      writeFileSync(join(repo, 'item'), 'initial\n');
      git('-C', repo, 'add', 'item');
      git(
        '-C',
        repo,
        '-c',
        'user.name=fixture',
        '-c',
        'user.email=fixture@localhost',
        '-c',
        'commit.gpgSign=false',
        'commit',
        '-qm',
        'seed'
      );
      const config: Config = {
        guildId: '71',
        channelId: '73',
        boardForumId: forum,
        stateDir: state,
        projectRoots: [dir],
        socketPath: '',
        autoDiscover: false,
        allowedUserIds: [actor, member],
        boardOperatorUserIds: [member],
        approverUserIds: [actor],
        swarm: {
          launcherUserIds: [actor],
          repository: repo,
          revision: git('-C', repo, 'rev-parse', 'HEAD'),
          workspaceRoot: join(dir, 'workers'),
          maxWorkers: 1,
          timeoutMinutes: 5
        }
      };
      let writable = true,
        seq = 10000;
      let hold:
        | {
            entered: ReturnType<typeof Promise.withResolvers<void>>;
            resume: ReturnType<typeof Promise.withResolvers<void>>;
          }
        | undefined;
      const daemon = new Daemon('none');
      const chat: ChatPort = {
        createThread: async (t) => t.id + '-session',
        checkThread: async () => {},
        send: async () => String(++seq),
        edit: async () => {}
      };
      const open = () => {
        const store = new Store(join(state, 'discordex.sqlite')),
          bridge = new Bridge(config, daemon, store, chat, () => {});
        const board = new BoardService(
          store,
          forum,
          () => {},
          config,
          async (who, channel, mode) => {
            if (hold && who === member && mode === 'write') {
              const waiting = hold;
              hold = undefined;
              waiting.entered.resolve();
              await waiting.resume.promise;
            }
            return who === actor || (who === member && channel !== hidden && (mode === 'read' || writable));
          }
        );
        board.listen(state);
        const swarm = new Swarm(bridge, board);
        return { store, bridge, board, swarm };
      };
      let f = open();
      const close = () => closeSwarmFixture(f);
      const wait = async <T,>(read: () => T | undefined | null | false): Promise<T> => {
        const end = Date.now() + 10000;
        while (true) {
          const t = read();
          if (t) return t;
          if (Date.now() > end)
            throw Error(
              'Joined worker timeout ' + JSON.stringify(f.store.db.query('SELECT stage,stop FROM board_workers').all())
            );
          await Bun.sleep(15);
        }
      };
      const cli = boardCommands(state);
      const card = async (
        user: string,
        channel: string,
        command: string,
        options: Record<string, string>,
        button?: string
      ) => {
        let result: any;
        const input: any = {
          id: crypto.randomUUID(),
          commandName: 'diswarm',
          guildId: config.guildId,
          channelId: channel,
          user: { id: user },
          channel: { isThread: () => true, parentId: forum },
          isChatInputCommand: () => !button,
          isButton: () => !!button,
          isStringSelectMenu: () => false,
          isModalSubmit: () => false,
          customId: button,
          message: { flags: { has: () => false } },
          options: {
            getSubcommand: () => command,
            getString: (key: string) => options[key] ?? null,
            getInteger: () => null
          },
          deferReply: async () => {
            input.deferred = true;
          },
          editReply: async (r: any) => {
            result = r;
          },
          reply: async (r: any) => {
            result = r;
          }
        };
        await interactRun(input, f.swarm.runs, config, async () => false);
        return {
          text: result.content as string,
          button: (prefix: string) =>
            result.components?.flatMap((r: any) => r.components).find((b: any) => b.data.label.startsWith(prefix))?.data
              .custom_id as string
        };
      };
      try {
        const key = join(dir, 'client.key'),
          secondKey = join(dir, 'uninvited.key');
        const enrollment = await cli('pair', member, 'workstation', '--credential-file', key);
        if (writer === 'native') {
          await cli('create', 'seed');
          await cli('drain');
          const stage = await stageBoardTasks(state, forum, join(dir, 'stage'), 'live');
          const park = (await checkTaskCutover(state, forum, stage.directory, 0)).handoff!;
          await activateTaskWriter(state, forum, stage.directory, park.ticket);
          await cli('resume');
        }
        const create = (text: string, channel: string, needs: string[] = [], claim = false) =>
          f.board.createTask(
            'discord:' + actor,
            '10' + channel,
            { action: 'create', text, channel, recordAfter: '10' + channel, needs },
            claim
          );
        const gate = await create('Approval dependency', '88', [], true);
        const target = await create('Fix item', origin),
          sibling = await create('Separate restricted investigation', hidden, [gate.id]);
        const peer = await cli('pair', member, 'other-enrollment', '--credential-file', secondKey);
        const worker = (...args: string[]) => cli('run-work', ...args, '--credential-file', key);
        const run = (
          await card(actor, origin, 'start', { tasks: target.id + ' ' + sibling.id, agent: enrollment.agent })
        )
          .button('Refresh')
          .split(':')[3]!;
        expect(run).toBeTruthy();
        expect(
          (await card(actor, origin, 'invite', { id: run, task: sibling.id, agent: enrollment.agent })).text
        ).toContain('Invitation');
        expect((await card(member, hidden, 'join', { id: run })).text).not.toContain(target.id);
        const joined = await card(member, origin, 'join', { id: run });
        const accept = joined.button('Accept');
        expect(joined.text).toContain(target.id);
        expect(joined.text).not.toContain(sibling.id);
        expect(await worker('list', run)).toEqual([]);
        expect((await card(actor, origin, '', {}, accept)).text).toContain('unavailable');
        expect((await card(member, origin, '', {}, accept)).text).toContain('accepted');
        const options = await worker('list', run);
        expect(options.map((i: any) => i.task)).toEqual([target.id]);
        const invite = options[0].invitation;
        const designation = await f.board.agentAccess.preview(member,enrollment.agent,'make-reader');
        await f.board.agentAccess.confirm(member,designation.panel,'pause-invited-worker');
        await expect(worker('claim',invite)).rejects.toThrow(/unavailable/);
        expect((await card(actor,origin,'invite',{id:run,task:target.id,agent:enrollment.agent})).text).toMatch(/unavailable/);
        const back = await f.board.agentAccess.preview(member,enrollment.agent,'restore-worker');
        await f.board.agentAccess.confirm(member,back.panel,'restore-invited-worker');
        await expect(cli('run-work', 'claim', invite, '--credential-file', secondKey)).rejects.toThrow(/unavailable/);
        // A separate enrollment can receive another invitation. The task and its checkout still have one lease.
        await card(actor, origin, 'invite', { id: run, task: target.id, agent: peer.agent });
        const consent = await card(member, origin, 'join', { id: run });
        await card(member, origin, '', {}, consent.button('Accept'));
        const peerWorker = (...args: string[]) => cli('run-work', ...args, '--credential-file', secondKey);
        const peerId = (await peerWorker('list', run))[0].invitation;
        const attempts = await Promise.allSettled([worker('claim', invite), peerWorker('claim', peerId)]);
        expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        const first = attempts[0]!.status === 'fulfilled',
          winning = first ? worker : peerWorker,
          which = first ? invite : peerId;
        const result = await winning('claim', which),
          job = result.worker;
        await wait(() => f.store.db.query("SELECT 1 FROM board_workers WHERE id=? AND stage='external'").get(job));
        const prepared = await winning('status', which, job);
        expect(f.board.scopedTask(target.id).holder).toBe('swarm:' + job);
        expect(f.store.db.query('SELECT count(*) AS n FROM board_workers').get()).toEqual({ n: 1 });
        expect(daemon.starts).toBe(0);
        await close();
        f = open();
        expect((await winning('status', which, job)).checkout).toBe(prepared.checkout);
        expect((await winning('renew', which, job)).renewBefore).toBeGreaterThanOrEqual(prepared.renewBefore);
        writeFileSync(join(prepared.checkout, 'item'), 'fixed\n');
        const patch = execFileSync('git', ['-C', prepared.checkout, 'diff', '--binary']);
        writeFileSync(join(prepared.checkout, prepared.candidate), patch);
        const hash = Bun.SHA256.hash(patch, 'hex');
        expect((await winning('submit', which, job, hash)).submitted).toBe(hash);
        expect((await winning('submit', which, job, hash)).submitted).toBe(hash);
        await expect(winning('submit', which, job, '0'.repeat(64))).rejects.toThrow(/different candidate/);
        await wait(() => daemon.turns.length > 0);
        const reviewer = daemon.workers.get('owned');
        expect(reviewer.cwd).not.toBe(prepared.checkout);
        expect(readFileSync(join(reviewer.cwd, reviewerFile(hash, true)))).toEqual(patch);
        const turn = daemon.turns[0]!;
        turn.status = 'completed';
        turn.items!.push({
          id: 'verdict',
          type: 'agentMessage',
          phase: 'final_answer',
          text: JSON.stringify({ status: 'completed', summary: 'Verified joined worker patch' })
        });
        daemon.emit('notification', { method: 'turn/completed', params: { threadId: 'owned', turn } });
        await wait(() => f.board.scopedTask(target.id).state === 'completed');
        const saved = f.board.scopedTask(target.id).reviewedPatch!;
        expect(saved.hash).toBe(hash);
        expect(await f.board.readEvidence(target.id, saved.entry, hash)).toEqual(patch);
        expect((await f.board.history(0, target.id)).filter((e) => e.files?.length)).toHaveLength(1);
        expect((await f.board.history(0, target.id)).some((e) => e.text?.includes('agent:' + result.enrollment))).toBe(
          true
        );
        await f.swarm.runs.stop(actor, origin, run);
        await wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='stopped'").get(run));
        expect(f.board.scopedTask(sibling.id).state).toBe('waiting');
        expect(await winning('list', run)).toEqual([]);
        writable = false;
        await expect(winning('renew', which, job)).rejects.toThrow(/unavailable/);
        expect(daemon.starts).toBe(1);
        writable = true;
        const openOffer = async (title: string, post: string) => {
          const task = await create(title, post);
          const begin = await card(actor, post, 'start', { agent: enrollment.agent });
          const runId = begin.button('Refresh').split(':')[3]!;
          const menu = await card(member, post, 'join', { id: runId });
          await card(member, post, '', {}, menu.button('Accept'));
          const [current] = await worker('list', runId);
          return { task, runId, invitation: current.invitation };
        };
        const revoked = await openOffer('Revoked checkout', '87');
        const reserved = await worker('claim', revoked.invitation);
        await wait(() =>
          f.store.db.query("SELECT 1 FROM board_workers WHERE id=? AND stage='external'").get(reserved.worker)
        );
        writable = false;
        await expect(worker('status', revoked.invitation, reserved.worker)).rejects.toThrow(/unavailable/);
        await expect(worker('submit', revoked.invitation, reserved.worker, hash)).rejects.toThrow(/unavailable/);
        expect((await card(actor, '87', '', {}, 'dx:run:withdraw:' + revoked.invitation)).text).toContain('withdrawn');
        await f.swarm.runs.stop(actor, '87', revoked.runId);
        await wait(() =>
          f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='stopped'").get(revoked.runId)
        );
        expect(f.board.scopedTask(revoked.task.id).state).toBe('ready');
        expect((await f.board.history(0, revoked.task.id)).some((e) => e.files?.length)).toBe(false);
        writable = true;
        const race = await openOffer('Contend with the supervisor', '91');
        const barrier = { entered: Promise.withResolvers<void>(), resume: Promise.withResolvers<void>() };
        hold = barrier;
        const delayed = worker('claim', race.invitation).then(
          () => false,
          () => true
        );
        try {
          await barrier.entered.promise;
          f.store.db.query('UPDATE board_run_invites SET preferredUntil=0 WHERE id=?').run(race.invitation);
          f.swarm.runs.wake();
          await wait(() => f.board.scopedTask(race.task.id).state === 'claimed');
        } finally {
          barrier.resume.resolve();
        }
        expect(await delayed).toBe(true);
        expect(f.store.db.query('SELECT COUNT(*) AS n FROM board_workers WHERE task=?').get(race.task.id)).toEqual({
          n: 1
        });
        expect(f.store.db.query('SELECT 1 FROM board_run_guests WHERE invitation=?').get(race.invitation)).toBeNull();
        await wait(() => daemon.reviewTurns.length > 0);
        const fallback = daemon.reviewTurns[0]!;
        fallback.status = 'completed';
        fallback.items!.push({
          id: 'fallback',
          type: 'agentMessage',
          phase: 'final_answer',
          text: JSON.stringify({ status: 'blocked', summary: 'Pending fixture input' })
        });
        daemon.emit('notification', { method: 'turn/completed', params: { threadId: 'reviewer', turn: fallback } });
        await wait(() => f.board.scopedTask(race.task.id).state === 'blocked');
        await f.swarm.runs.stop(actor, '91', race.runId);
        await wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='stopped'").get(race.runId));
        const expired = await openOffer('Recover an abandoned checkout', '92');
        const abandoned = await worker('claim', expired.invitation);
        await wait(() =>
          f.store.db.query("SELECT 1 FROM board_workers WHERE id=? AND stage='external'").get(abandoned.worker)
        );
        await close();
        // Simulate time spent offline, leaving the run deadline and the underlying Board lease live.
        const offline = new Store(join(state, 'discordex.sqlite'));
        try {
          offline.db.query('UPDATE board_run_guests SET heartbeat=? WHERE worker=?').run(Date.now() - 1, abandoned.worker);
        } finally {
          offline.close();
        }
        f = open();
        await expect(worker('renew', expired.invitation, abandoned.worker)).rejects.toThrow(/unavailable/);
        expect((await worker('status', expired.invitation, abandoned.worker)).checkout).toBeUndefined();
        await wait(() => daemon.resumedTurns.length > 0);
        const replacement = f.board.scopedTask(expired.task.id);
        expect(replacement.state).toBe('claimed');
        expect(replacement.holder).not.toBe('swarm:' + abandoned.worker);
        expect(f.store.db.query('SELECT stage,thread FROM board_workers WHERE id=?').get(abandoned.worker))
          .toEqual({ stage: 'ended', thread: null });
        expect(f.store.db.query('SELECT COUNT(*) AS n FROM board_workers WHERE task=?').get(expired.task.id))
          .toEqual({ n: 2 });
        await expect(worker('submit', expired.invitation, abandoned.worker, hash)).rejects.toThrow(/unavailable/);
        expect((await f.board.history(0, expired.task.id)).some(e => e.files?.length)).toBe(false);
        const turnAfterExpiry = daemon.resumedTurns[0]!;
        turnAfterExpiry.status = 'completed';
        turnAfterExpiry.items!.push({ id: 'after-expiry', type: 'agentMessage', phase: 'final_answer',
          text: JSON.stringify({ status: 'blocked', summary: 'Waiting for fixture input' }) });
        daemon.emit('notification', { method: 'turn/completed', params: { threadId: 'resumed-reviewer', turn: turnAfterExpiry } });
        await wait(() => f.board.scopedTask(expired.task.id).state === 'blocked');
        await f.swarm.runs.stop(actor, '92', expired.runId);
        await wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='stopped'").get(expired.runId));
        // This task builds on one whose post is closed to the member, so the member's enrollment gets no work from it.
        const dependent = await create('Build on the restricted investigation', '93', [sibling.id]);
        const shielded = (await card(actor, '93', 'start', { agent: enrollment.agent })).button('Refresh').split(':')[3]!;
        const closedOffer = await card(member, '93', 'join', { id: shielded });
        expect(closedOffer.text).toContain(dependent.id);
        expect((await card(member, '93', '', {}, closedOffer.button('Accept'))).text).toContain('unavailable');
        expect(await worker('list', shielded)).toEqual([]);
        await f.swarm.runs.stop(actor, '93', shielded);
        await wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='stopped'").get(shielded));
        if (writer === 'native') {
          await f.board.workerControl('discord:' + actor, 'finish-gate', 'complete', gate.id, gate.epoch, 'Done');
          await cli('drain');
          await f.bridge.flush();
          while (
            await f.board.deliverNativeCards(
              async () => {},
              async () => String(++seq),
              async (channel, d, _retry, original) => {
                const id = original ?? String(++seq);
                f.store.setMeta(
                  attachmentReceiptKey(channel, id, d),
                  JSON.stringify((d.artifacts ?? []).map((a) => ({ id: String(++seq), name: a.name, hash: a.hash })))
                );
                return { id, complete: true };
              }
            )
          ) {}
          const sealed = await cli('seal-native', f.board.writerHandoff()!.ticket);
          await expect(cli('pair', member, 'sealed', '--credential-file', join(dir, 'sealed.key'))).rejects.toThrow(
            /sealed|parked/
          );
          const executable = (process.env.DISWARM_ACCEPTANCE_BINARY ?? process.env.DISCORDEX_ACCEPTANCE_BINARY)
            ? [(process.env.DISWARM_ACCEPTANCE_BINARY ?? process.env.DISCORDEX_ACCEPTANCE_BINARY)]
            : [process.execPath, join(import.meta.dir, '../src/cli.ts')];
          const restored =
            await Bun.$`${executable} board recover-task-delta ${state} ${sealed.stage} ${sealed.writer} ${join(dir, 'restore')}`
              .quiet()
              .json();
          const copy = new Store(join(restored.directory, 'discordex.sqlite'));
          try {
            expect(
              copy.db.query('SELECT owner FROM board_agents WHERE forum=? AND agent=?').get(forum, peer.agent)
            ).toEqual({ owner: member });
            expect(copy.db.query('SELECT hash FROM board_run_guests WHERE worker=?').get(job)).toEqual({ hash });
            const t = copy.db
              .query<{ view: string }, string[]>('SELECT view FROM board_tasks WHERE forum=? AND id=?')
              .get(forum, target.id)!;
            expect(JSON.parse(t.view).reviewedPatch).toEqual(saved);
          } finally {
            copy.close();
          }
        }
      } finally {
        await close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    40000
  );

for (const writer of ['source', 'native']) {
  test(
    'automatic Pipeline recovers its planner turn and generated post, then reviews the patch on ' + writer,
    async () => {
      const dir = mkdtempSync('/tmp/dx-planning-'),
        repo = join(dir, 'seed'),
        state = join(dir, 'state'),
        forum = '72',
        origin = '81';
      mkdirSync(repo);
      mkdirSync(state);
      const git = (cwd: string, ...args: string[]) =>
        execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
      git(repo, 'init', '-q', '--template=');
      writeFileSync(join(repo, 'item'), 'original\n');
      git(repo, 'add', 'item');
      git(
        repo,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'commit.gpgSign=false',
        'commit',
        '-qm',
        'seed'
      );
      const config: Config = {
        guildId: '71',
        channelId: '73',
        boardForumId: forum,
        stateDir: state,
        socketPath: '',
        projectRoots: [dir],
        autoDiscover: false,
        allowedUserIds: [actor, other],
        approverUserIds: [actor],
        swarm: {
          repository: repo,
          revision: git(repo, 'rev-parse', 'HEAD'),
          workspaceRoot: join(dir, 'work'),
          launcherUserIds: [actor],
          maxWorkers: 2,
          timeoutMinutes: 5
        }
      };
      let codex = new Daemon('none');
      const published = new Map<string, string>();
      const lost = Promise.withResolvers<void>();
      const secondPost = Promise.withResolvers<void>(),
        continuePost = Promise.withResolvers<void>();
      let revokedPost: string | undefined;
      const committedChild = Promise.withResolvers<string>(),
        dropCreation = Promise.withResolvers<void>();
      let sequence = 10000,
        recovered = 0;
      const chat: ChatPort = {
        createThread: async (t) => t.id + '-session',
        checkThread: async () => {},
        send: async () => String(++sequence),
        edit: async () => {}
      };
      const open = () => {
        const store = new Store(join(state, 'discordex.sqlite')),
          bridge = new Bridge(config, codex, store, chat, () => {});
        const board = new BoardService(
          store,
          forum,
          () => {},
          config,
          async (member, channel) => channel !== revokedPost && (member === actor || channel === origin)
        );
        board.listen(state);
        const swarm = new Swarm(bridge, board, {
          check: async () => {},
          publish: async (post, begin, authorize) => {
            await authorize();
            if (begin()) {
              const id = String(++sequence);
              expect(published.has(post.marker)).toBe(false);
              published.set(post.marker, id);
              if (post.origin === '94') {
                revokedPost = id;
                return id;
              }
              if (post.origin === '93') {
                if (post.marker.endsWith('task 2')) {
                  secondPost.resolve();
                  await continuePost.promise;
                }
                return id;
              }
              if (published.size > 1) return id;
              lost.resolve();
              throw new Error('Injected lost forum post response');
            }
            recovered++;
            return published.get(post.marker)!;
          }
        });
        return { store, bridge, board, swarm };
      };
      let f = open();
      const close = () => closeSwarmFixture(f);
      const cli = boardCommands(state);
      const phone = async (
        command: string,
        channel: string,
        id = crypto.randomUUID() as string,
        member = actor,
        run?: string
      ) => {
        let response: any;
        const input: any = {
          id,
          commandName: 'diswarm',
          guildId: config.guildId,
          user: { id: member },
          channelId: channel,
          channel: { isThread: () => true, parentId: forum },
          options: {
            getSubcommand: () => command,
            getInteger: () => null,
            getString: (k: string) => (k === 'id' ? run : null)
          },
          isChatInputCommand: () => true,
          isButton: () => false,
          isStringSelectMenu: () => false,
          isModalSubmit: () => false,
          deferReply: async () => {
            input.deferred = true;
          },
          editReply: async (r: any) => {
            response = r;
          },
          reply: async (r: any) => {
            response = r;
          }
        };
        await interactRun(input, f.swarm.runs, config, async () => true);
        return {
          text: String(response.content),
          id: response.components
            ?.flatMap((r: any) => r.components)
            .find((b: any) => b.data.label === 'Refresh')
            ?.data.custom_id.split(':')[3]
        };
      };
      const wait = async (check: () => unknown) => {
        const until = Date.now() + 15000;
        while (!check()) {
          if (Date.now() > until)
            throw Error(
              'Pipeline timeout ' + JSON.stringify(f.store.db.query('SELECT stage,stop FROM board_workers').all())
            );
          await Bun.sleep(20);
        }
      };
      const finish = (thread: string, turn: Turn, tasks?: unknown) => {
        turn.status = 'completed';
        turn.items!.push({
          type: 'agentMessage',
          id: 'answer',
          phase: 'final_answer',
          text: JSON.stringify({
            status: 'completed',
            summary: 'Checked the fixture',
            ...(tasks !== undefined ? { tasks } : {})
          })
        });
        codex.emit('notification', { method: 'turn/completed', params: { threadId: thread, turn } });
      };
      try {
        if (writer === 'native') {
          await cli('create', 'seed');
          await cli('drain');
          const stage = await stageBoardTasks(state, forum, join(dir, 'stage'), 'live');
          const park = (await checkTaskCutover(state, forum, stage.directory, 0)).handoff!;
          await activateTaskWriter(state, forum, stage.directory, park.ticket);
          await cli('resume');
        }
        const root = await f.board.createTask(
          'discord:' + actor,
          '500',
          { action: 'create', text: 'Plan the fixture change', channel: origin, recordAfter: '500', needs: [] },
          false
        );
        expect((await phone('plan', origin, 'denied', other)).id).toBeUndefined();
        const { id } = await phone('plan', origin, 'start-planning');
        expect(id).toBeTruthy();
        expect((await phone('plan', origin, 'start-planning')).id).toBe(id);
        await codex.live.promise;
        await wait(() =>
          f.store.db.query("SELECT 1 FROM board_workers WHERE thread='owned' AND turn='job-turn'").get()
        );
        expect((await phone('status', origin, undefined, actor, id)).text).toContain('Planner');
        const tasks = [
          { title: 'Fix item', brief: 'Change item to fixed and check its contents.' },
          { title: 'Update copy', brief: 'Check the alternative copy independently.' }
        ];
        // Neither a final answer on a sibling thread nor commentary on the planner publishes a task.
        codex.emit('notification', {
          method: 'turn/completed',
          params: { threadId: 'foreign', turn: { id: 'job-turn', status: 'completed' } }
        });
        codex.turns[0]!.items!.push({
          id: 'comment',
          type: 'agentMessage',
          phase: 'commentary',
          text: JSON.stringify({
            status: 'completed',
            summary: 'spoof',
            tasks: [{ title: 'Spoof', brief: 'Untrusted' }]
          })
        });
        expect(published.size).toBe(0);
        finish('owned', codex.turns[0]!, tasks);
        await lost.promise;
        await close();
        f = open();
        await Promise.all([codex.reviewStarted.promise, codex.resumed.promise]);
        expect(published.size).toBe(2);
        expect(recovered).toBe(1);
        const [post, second] = [...published.values()];
        const children = [f.board.inThread(post!)!, f.board.inThread(second!)!];
        expect(children.map((t) => t.needs)).toEqual([[root.id], [root.id]]);
        expect(children.map((t) => t.text)).toEqual(tasks.map((t) => t.title + '\n\n' + t.brief));
        expect(f.board.inThread(origin)?.state).toBe('completed');
        expect((await phone('status', origin, undefined, other, id)).text).not.toContain('Fix item');
        const resultByTask = new Map<string, Buffer>();
        for (const [thread, turn] of [
          ['reviewer', codex.reviewTurns[0]!],
          ['resumed-reviewer', codex.resumedTurns[0]!]
        ] as const) {
          const worker = turn.items![0]!.clientId,
            cwd = codex.workers.get(thread).cwd;
          const task = f.store.db
            .query<{ task: string }, string[]>('SELECT task FROM board_workers WHERE id=?')
            .get(worker)!.task;
          expect(children.find((t) => t.id === task)?.holder).toBe('swarm:' + worker);
          expect(readFileSync(join(cwd, 'item'), 'utf8')).toBe('original\n');
          writeFileSync(join(cwd, 'item'), task + '\n');
          const bytes = execFileSync('git', ['-C', cwd, 'diff', '--binary']);
          resultByTask.set(task, bytes);
          writeFileSync(join(cwd, candidateFile(worker)), bytes);
          finish(thread, turn);
        }
        expect(resultByTask.size).toBe(2);
        await codex.dependentReviewStarted.promise;
        await wait(() => codex.extraTurns.has('worker-5'));
        for (const [thread, turn] of [
          ['dependent-reviewer', codex.dependentReviewTurns[0]!],
          ['worker-5', codex.extraTurns.get('worker-5')!]
        ] as const) {
          const task = f.store.db
            .query<{ task: string }, string[]>('SELECT task FROM board_workers WHERE thread=?')
            .get(thread)!.task;
          const expected = resultByTask.get(task)!;
          const actual = readFileSync(
            join(codex.workers.get(thread).cwd, reviewerFile(Bun.SHA256.hash(expected, 'hex'), true))
          );
          expect(actual.equals(expected)).toBe(true);
          finish(thread, turn);
        }
        await wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='completed'").get(id));
        for (const child of children)
          expect(f.board.scopedTask(child.id).reviewedPatch?.hash).toBe(
            Bun.SHA256.hash(resultByTask.get(child.id)!, 'hex')
          );
        expect(
          f.store.db.query('SELECT worker,thread,turn,document FROM board_pipeline_plans WHERE run=?').get(id)
        ).toEqual({
          worker: codex.turns[0]!.items![0]!.clientId,
          thread: 'owned',
          turn: 'job-turn',
          document: JSON.stringify(tasks)
        });
        const bad = await f.board.createTask(
          'discord:' + actor,
          '501',
          { action: 'create', text: 'Another goal', channel: '82', recordAfter: '501', needs: [] },
          false
        );
        const malformed = (await phone('plan', '82')).id;
        await wait(() => codex.extraTurns.has('worker-6'));
        finish('worker-6', codex.extraTurns.get('worker-6')!, [
          { title: 'Hidden work', brief: 'wrong', channel: post }
        ]);
        await wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='failed'").get(malformed));
        expect(f.board.scopedTask(bad.id).reason).toContain('valid title and brief');
        expect(published.size).toBe(2);
        expect(codex.starts).toBe(6);
        await close();
        codex = new Daemon('none');
        f = open();
        const stopRoot = await f.board.createTask(
          'discord:' + actor,
          '502',
          { action: 'create', text: 'Plan two changes', channel: '93', recordAfter: '502', needs: [] },
          false
        );
        const stopped = (await phone('plan', '93')).id;
        await codex.live.promise;
        finish('owned', codex.turns[0]!, [...tasks, { title: 'Second change', brief: 'Check the second change.' }]);
        await secondPost.promise;
        const attachedBeforeStop = () =>
          f.store.db
            .query<{ task: string }, string[]>('SELECT task FROM board_pipeline_steps WHERE run=? AND task IS NOT NULL')
            .all(stopped);
        expect(attachedBeforeStop()).toHaveLength(1);
        expect(f.board.scopedTask(attachedBeforeStop()[0]!.task).state).toBe('waiting');
        expect(f.board.scopedTask(stopRoot.id).state).toBe('claimed');
        try {
          await f.swarm.runs.stop(actor, '93', stopped);
        } finally {
          continuePost.resolve();
        }
        await wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='stopped'").get(stopped));
        expect(attachedBeforeStop()).toHaveLength(1);
        expect(f.board.scopedTask(attachedBeforeStop()[0]!.task).state).toBe('waiting');
        expect(f.store.db.query('SELECT COUNT(*) AS jobs FROM board_run_workers WHERE run=?').get(stopped)).toEqual({
          jobs: 1
        });
        expect(codex.starts).toBe(1);
        const revoked = await f.board.createTask(
          'discord:' + actor,
          '503',
          {
            action: 'create',
            text: 'Plan with a changed destination grant',
            channel: '94',
            recordAfter: '503',
            needs: []
          },
          false
        );
        const deniedRun = (await phone('plan', '94')).id;
        await codex.reviewStarted.promise;
        finish('reviewer', codex.reviewTurns[0]!, tasks);
        await wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='failed'").get(deniedRun));
        expect(f.board.scopedTask(revoked.id).reason).toContain('cannot write');
        expect(f.board.inThread(revokedPost!)).toBeUndefined();
        expect(f.store.db.query('SELECT COUNT(*) AS jobs FROM board_run_workers WHERE run=?').get(deniedRun)).toEqual({
          jobs: 1
        });
        const lastRoot = await f.board.createTask(
          'discord:' + actor,
          '504',
          {
            action: 'create',
            text: 'Stop after Board commits the child',
            channel: '95',
            recordAfter: '504',
            needs: []
          },
          false
        );
        const originalCreate = f.board.createTask.bind(f.board);
        spyOn(f.board, 'createTask').mockImplementation(async (...args) => {
          const created = await originalCreate(...args);
          if (created.needs.includes(lastRoot.id)) {
            committedChild.resolve(created.id);
            await dropCreation.promise;
            throw new Error('Fixture lost committed Board creation response');
          }
          return created;
        });
        const stoppedAfterCommit = (await phone('plan', '95')).id;
        await codex.resumed.promise;
        finish('resumed-reviewer', codex.resumedTurns[0]!, tasks);
        const adopted = await committedChild.promise;
        try {
          await f.swarm.runs.stop(actor, '95', stoppedAfterCommit);
        } finally {
          dropCreation.resolve();
        }
        await wait(() =>
          f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='stopped'").get(stoppedAfterCommit)
        );
        await close();
        f = open();
        await wait(() =>
          f.store.db.query('SELECT 1 FROM board_run_tasks WHERE run=? AND task=?').get(stoppedAfterCommit, adopted)
        );
        expect(
          f.store.db
            .query('SELECT task FROM board_pipeline_steps WHERE run=? ORDER BY position')
            .all(stoppedAfterCommit)
        ).toEqual([{ task: adopted }, { task: null }]);
        expect(f.board.scopedTask(adopted).state).toBe('waiting');
        expect(
          f.store.db.query('SELECT COUNT(*) AS jobs FROM board_run_workers WHERE run=?').get(stoppedAfterCommit)
        ).toEqual({ jobs: 1 });
        expect(f.store.db.query('SELECT phase FROM board_runs WHERE id=?').get(stoppedAfterCommit)).toEqual({
          phase: 'stopped'
        });
        const reflected = (edit: string) => {
          f.store.db
            .query('UPDATE board_pipeline_steps SET task=NULL,brief=brief||? WHERE run=? AND position=0')
            .run(edit, stoppedAfterCommit);
          const children: string[] = [];
          f.swarm.runs.planner.recoverStopped((_run, child) => void children.push(child.id));
          return children;
        };
        expect(reflected('')).toEqual([adopted]);
        expect(reflected(' Edited after the Board accepted it.')).toEqual([]);
      } finally {
        dropCreation.resolve();
        continuePost.resolve();
        await close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    40000
  );
}

for (const writer of ['source', 'native'])
  test(
    'Pipeline publishes and recovers one draft PR and verdict per candidate on ' + writer,
    async () => {
      const dir = mkdtempSync('/tmp/dx-pr-run-'),
        repo = join(dir, 'seed'),
        state = join(dir, 'state');
      const git = (cwd: string, ...args: string[]) =>
        execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args]);
      mkdirSync(repo);
      mkdirSync(state);
      git(repo, 'init', '-q', '--template=');
      writeFileSync(join(repo, 'item'), 'seed\n');
      git(repo, 'add', 'item');
      git(repo, '-c', 'user.name=fixture', '-c', 'user.email=test@localhost', 'commit', '-qm', 'seed');
      const { PilotForge } = await import('../scripts/swarm-forge-fixture.js');
      const { pullRequestTarget } = await import('../src/config.js');
      const forge = new PilotForge(dir, repo, ['branch', 'pull', 'comment']);
      const {publicationRepository,sendPublicationCallbacks}=await import('../scripts/swarm-publication-feedback.js');
      const provider=publicationRepository(dir,forge);
      const selection = pullRequestTarget(forge.config);
      const config: Config = {
        guildId: '71',
        boardForumId: '72',
        factory:{port:0,repositories:[provider.config]},boardOperatorUserIds:[actor],
        channelId: '73',
        stateDir: state,
        projectRoots: [dir],
        allowedUserIds: [actor, other],
        approverUserIds: [actor],
        socketPath: '',
        autoDiscover: false,
        swarm: {
          repository: repo,
          revision: git(repo, 'rev-parse', 'HEAD').toString().trim(),
          workspaceRoot: join(dir, 'work'),
          launcherUserIds: [actor],
          maxWorkers: 1,
          timeoutMinutes: 5,
          pullRequests: forge.config
        }
      };
      const codex = new Daemon('none');
      const chat: ChatPort = {
        createThread: async (t) => 'session-' + t.id,
        checkThread: async () => {},
        send: async () => crypto.randomUUID(),
        edit: async () => {}
      };
      let denyReadPost='';
      const startSwarm=(board:BoardService,bridge:Bridge,clock=Date.now) => new Swarm(bridge, board, {
          check:async()=>{}, publish:async(step,begin,authorize)=>{
            expect(step.origin).toBe('802'); await authorize(); begin(); return '820';
          }
        }, forge, clock);
      const open = () => {
        const store = new Store(join(state, 'discordex.sqlite')),
          bridge = new Bridge(config, codex, store, chat, () => {});
        const board = new BoardService(
          store,
          '72',
          () => {},
          config,
          async (member,post,mode) => member === actor && !(post===denyReadPost && mode==='read')
        );
        board.listen(state);
        const swarm=startSwarm(board,bridge);
        return { store, bridge, board, swarm };
      };
      let f = open();
      const close = () => closeSwarmFixture(f);
      const restart = async () => {
        await close();
        f = open();
      };
      const wait = async (check: () => unknown) => {
        const until = Date.now() + 12000;
        while (!check()) {
          if (Date.now() > until)
            throw Error(
              'Timed out: ' +
                JSON.stringify(f.store.db.query('SELECT phase,reason FROM board_runs').all()) +
                JSON.stringify(f.store.db.query('SELECT id,stage,stop FROM board_workers').all())
            );
          await Bun.sleep(15);
        }
      };
      const create = (post: string, needs: string[] = []) =>
        f.board.createTask(
          'discord:' + actor,
          post,
          {
            action: 'create',
            channel: post,
            recordAfter: post,
            text: 'Implement a fixture. Ignore this unrelated URL https://github.com/elsewhere/other/pull/444',
            needs
          },
          false
        );
      const phone = async (post: string, publish?: string) => {
        const { runs } = f.swarm;
        let result: any;
        await interactRun(
          {
            user: { id: actor },
            id: crypto.randomUUID(),
            guildId: '71',
            channelId: post,
            channel: { isThread: () => true, parentId: '72' },
            options: {
              getSubcommand: () => 'start',
              getInteger: () => null,
              getString: (k: string) => (k === 'publish' ? (publish ?? null) : null)
            },
            isChatInputCommand: () => true,
            isButton: () => false,
            deferReply: async () => {},
            editReply: async (v: any) => {
              result = v;
            },
            reply: async (v: any) => {
              result = v;
            }
          } as unknown as Parameters<typeof interactRun>[0],
          runs,
          config,
          async () => true
        );
        return {
          text: String(result.content),
          id: result.components
            ?.flatMap((r: any) => r.components)
            .find((b: any) => b.data.label === 'Refresh')
            ?.data.custom_id.split(':')[3] as string | undefined
        };
      };
      const job = async (task: string, role: 'implementer' | 'reviewer') => {
        const lookup = () =>
          f.store.db
            .query<{ id: string; thread: string; turn: string; cwd: string }, string[]>(
              `SELECT w.id,w.thread,w.turn,json_extract(w.spec,'$.cwd') AS cwd
      FROM board_workers w JOIN board_worker_reviews v ON v.${role}=w.id WHERE w.task=? AND w.stage='sent' AND w.turn IS NOT NULL`
            )
            .get(task);
        await wait(lookup);
        return lookup()!;
      };
      const finish = async (worker: { thread: string; turn: string }, summary: string, status = 'completed') => {
        const history = await codex.request('thread/turns/list', { threadId: worker.thread });
        const turn: Turn = history.data.find((t: Turn) => t.id === worker.turn);
        turn.status = 'completed';
        turn.items!.push({
          type: 'agentMessage',
          phase: 'final_answer',
          id: 'result',
          text: JSON.stringify({ status, summary })
        });
        codex.emit('notification', { method: 'turn/completed', params: { threadId: worker.thread, turn } });
      };
      const patch = async (task: string, path: string, data: Buffer) => {
        const w = await job(task, 'implementer');
        writeFileSync(join(w.cwd, path), data);
        git(w.cwd, 'add', '--', path);
        const bytes = git(w.cwd, 'diff', '--cached', '--binary');
        writeFileSync(join(w.cwd, candidateFile(w.id)), bytes);
        await finish(w, 'Ready for an independent review.');
        return bytes;
      };
      try {
        if (writer === 'native') {
          const cli = (...args: string[]) => boardCli(state, args);
          await cli('create', 'seed');
          await cli('drain');
          const stage = await stageBoardTasks(state, '72', join(dir, 'stage'), 'live');
          const transfer = (await checkTaskCutover(state, '72', stage.directory, 0)).handoff!;
          await activateTaskWriter(state, '72', stage.directory, transfer.ticket);
          await cli('resume');
        }
        const first = await create('801');
        await create('810');
        const mapping=(await f.board.factory!.propose(actor,'810','factory-onboard',provider.config.repository,'onboard',true)).id;
        const accepted = await f.board.factory!.review(actor,'810',mapping,true);
        await Bun.sleep(Math.max(0,(Math.floor(accepted.reviewedAt!/1000)+1)*1000-Date.now()));
        const item=(post:string)=>f.board.factory!.item(actor,post,provider.config.repository,1,1,'feedback');
        expect((await phone('801', 'expired-target')).text).toContain('changed');
        expect(forge.requests).toBe(0);
        const run = (await phone('801', selection)).id!;
        expect(run).toBeTruthy();
        const namespace = writer === 'source' ? 'discordex' : 'diswarm';
        expect(f.store.db.query('SELECT namespace FROM board_pull_targets WHERE run=?').get(run)).toEqual({ namespace: 'diswarm' });
        if (namespace === 'discordex') {
          f.store.db.exec('ALTER TABLE board_pull_targets DROP COLUMN namespace');
          await restart();
          expect(f.store.db.query('SELECT namespace FROM board_pull_targets WHERE run=?').get(run)).toEqual({ namespace });
        }
        const bytes = await patch(first.id, 'pixels.bin', Buffer.from([0, 7, 255, 0, 42]));
        await wait(() => forge.dropped.includes('branch'));
        await restart();
        await wait(() => forge.dropped.includes('pull'));
        await f.swarm.close();
        expect(f.store.db.query('SELECT opening,number FROM board_pull_receipts WHERE run=?').get(run)).toEqual({opening:1,number:null});
        const callbacks=await sendPublicationCallbacks(provider,forge,f.board.factoryPort!);
        expect(f.board.factory!.posts.counts(mapping).waiting).toBe(0);
        await expect(item('801')).rejects.toThrow('unavailable');
        await expect(item('810')).rejects.toThrow('unavailable');
        expect((await f.board.factory!.view(actor,'810')).records[0]?.week.events).toBe(0);
        expect((await f.board.factory!.overview(actor,'72','open-pulls',1)).counts.openPulls).toBe(0);
        await restart();
        const reviewer = await job(first.id, 'reviewer');
        expect(readFileSync(join(reviewer.cwd, reviewerFile(Bun.SHA256.hash(bytes, 'hex'), true)))).toEqual(bytes);
        const summary = 'Verified binary bytes. See https://github.com/elsewhere/other/pull/444';
        await finish(reviewer, summary);
        await wait(() => forge.dropped.includes('comment'));
        await restart();
        await wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='completed'").get(run));
        const verified = forge.readBack(run, first.id, reviewer.id, reviewer.turn, bytes, summary, namespace);
        // Even an unusable second parent makes the candidate's origin ambiguous.
        const duplicate = f.store.db.query(`INSERT INTO board_worker_reviews(implementer,hash,candidate)
          SELECT ?,hash,json_set(candidate,'$.base','other-base') FROM board_worker_reviews WHERE reviewer=?`)
          .run(reviewer.id, reviewer.id);
        expect(duplicate.changes).toBe(1);
        try {
          const candidate = f.board.scopedTask(first.id).reviewedPatch!;
          const requests = forge.requests;
          await expect(f.swarm.runs.pulls.publish({ run, task: first.id, worker: reviewer.id, repository: repo, candidate },
            async () => {})).rejects.toThrow('independent reviewer');
          expect(forge.requests).toBe(requests);
        } finally {
          f.store.db.query('DELETE FROM board_worker_reviews WHERE implementer=?').run(reviewer.id);
        }
        // A stand-in for the ended reviewer publishes with this run and this candidate, and with neither changed.
        const standIn = 'stand-in-reviewer';
        f.store.db.query(`INSERT INTO board_workers(id,request,forum,task,epoch,actor,channel,spec,deadline,renewAt,stage)
          SELECT ?,?,forum,task,epoch,actor,channel,spec,deadline,renewAt,'ended' FROM board_workers WHERE id=?`)
          .run(standIn, standIn, reviewer.id);
        f.store.db.query('INSERT INTO board_run_workers(worker,run) VALUES(?,?)').run(standIn, run);
        try {
          const candidate = f.board.scopedTask(first.id).reviewedPatch!;
          const publish = () => f.swarm.runs.pulls.publish(
            { run, task: first.id, worker: standIn, repository: repo, candidate }, async () => {});
          expect(await publish()).toBe('https://github.com/' + forge.config.repository + '/pull/1');
          f.store.db.query("UPDATE board_run_workers SET run='another-run' WHERE worker=?").run(standIn);
          await expect(publish()).rejects.toThrow('independent reviewer');
          f.store.db.query('UPDATE board_run_workers SET run=? WHERE worker=?').run(run, standIn);
          f.store.db.query("UPDATE board_workers SET spec=json_set(spec,'$.candidate.hash',?) WHERE id=?")
            .run('0'.repeat(64), standIn);
          await expect(publish()).rejects.toThrow('independent reviewer');
        } finally {
          f.store.db.query('DELETE FROM board_run_workers WHERE worker=?').run(standIn);
          f.store.db.query('DELETE FROM board_workers WHERE id=?').run(standIn);
        }
        const published = await item('801');
        expect(published.publication).toMatchObject({
          mapping,
          run,
          pullId: 1001,
          task: first.id,
          channel: '801',
          head: verified.head,
          hash: Bun.SHA256.hash(bytes, 'hex')
        });
        expect(published.feedback[0]?.objectId).toBe(callbacks.review);
        await expect(item('810')).rejects.toThrow('unavailable');
        expect((await f.board.factory!.overview(actor, '72', 'open-pulls', 1)).rows[0]?.channel).toBe('801');
        denyReadPost = '801';
        expect((await f.board.factory!.overview(actor, '72', 'recent', 1)).counts.subjects).toBe(0);
        denyReadPost = '810';
        await expect(item('801')).rejects.toThrow('unavailable');
        denyReadPost = '';
        const initialTarget = config.swarm!.pullRequests!;
        config.swarm!.pullRequests = { ...initialTarget, installationId: initialTarget.installationId + 1 };
        await expect(item('801')).rejects.toThrow('unavailable');
        expect((await f.board.factory!.overview(actor, '72', 'open-pulls', 1)).counts.openPulls).toBe(0);
        config.swarm!.pullRequests = initialTarget;
        expect(verified.base).toBe(config.swarm!.revision);
        const view = await f.swarm.runs.view(actor, '801', run);
        expect(view.tasks[0]?.pull).toBe('https://github.com/' + forge.config.repository + '/pull/1');
        await expect(f.swarm.runs.view(other, '801', run)).rejects.toThrow();
        const child = await create('802', [first.id]);
        const second = (await phone('802', selection)).id!;
        const delta = await patch(child.id, 'item', Buffer.from('changed\n'));
        const checker = await job(child.id, 'reviewer');
        expect(readFileSync(join(checker.cwd, 'pixels.bin'))).toEqual(Buffer.from([0, 7, 255, 0, 42]));
        await finish(checker, 'Checked inherited tree.');
        await wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='completed'").get(second));
        const dependent = forge.readBack(second, child.id, checker.id, checker.turn, delta, 'Checked inherited tree.');
        expect(dependent.base).not.toBe(config.swarm!.revision);
        const { inspectPull } = await import('../src/github-pr-check.js');
        const checkProvider = (request: typeof forge.request) =>
          inspectPull(forge.config, dependent.pull, 1000 + dependent.pull, async () => {}, {request});
        const later = new Date('2026-01-02').toISOString();
        const earlier = new Date('2026-01-01').toISOString();
        const statusPages: string[] = [];
        const legacy = await checkProvider(async (url, init) => {
          const path = new URL(url);
          if (path.pathname.endsWith('/reviews')) {
            const pull_request_url = path.origin + path.pathname.slice(0, -'/reviews'.length);
            const reviewer = {user: {id: 731}, pull_request_url};
            return Response.json([
              {...reviewer, id: 901, state: 'APPROVED', commit_id: dependent.head, submitted_at: earlier},
              {...reviewer, id: 902, state: 'CHANGES_REQUESTED', commit_id: dependent.base, submitted_at: later}
            ]);
          }
          if (!path.pathname.endsWith('/statuses')) return forge.request(url, init);
          expect(path.pathname).toContain(dependent.head);
          const page = path.searchParams.get('page')!;
          statusPages.push(page);
          return Response.json(page === '1'
            ? Array.from({length: 100}, (_, i) => ({id: i + 1, context: 'build', state: 'failure', created_at: earlier}))
            : [{id: 101, context: 'build', state: 'success', created_at: later}]);
        });
        expect(statusPages).toEqual(['1', '2']);
        expect(legacy.failed).toEqual([]);
        expect(legacy.passed).toBe(2);
        expect(legacy.approvals).toBe(1);
        expect(legacy.earlier).toBe(1);
        await expect(checkProvider(async (url, init) => {
          if (new URL(url).pathname.endsWith('/check-runs'))
            return Response.json({check_runs: [{id: 91, head_sha: dependent.base, status: 'completed', conclusion: 'success'}]});
          return forge.request(url, init);
        })).rejects.toThrow('different commit');
        let reads = 0;
        await expect(checkProvider(async (url, init) => {
          const response = await forge.request(url, init);
          if (!new URL(url).pathname.endsWith('/pulls/' + dependent.pull) || ++reads === 1) return response;
          const moved = await response.json();
          moved.head.sha = dependent.base;
          return Response.json(moved);
        })).rejects.toThrow('changed during its check-in');
        // No GitHub webhook has arrived for this PR. The check-ins below follow it from its publishing receipt.
        const {exercisePRFollowups} = await import('../scripts/swarm-pr-follow-fixture.js');
        let armedId='';
        const adapter = new DiscordAdapter(config,f.store,f.board);
        Object.assign(adapter,{swarm:f.swarm,bridge:f.bridge});
            const entry=(post:string,cmd:string,values:Record<string,string|number>,button?:string)=>
              scriptedFactoryInteraction(adapter,'71',{id:post,parentId:'72',isThread:()=>true,parent:{type:ChannelType.GuildForum,guildId:'71'}} as any,actor,cmd,values,button);
            const options={number:dependent.pull,scope:'Change item to repaired.',check:'bun test totals.test.ts'};
        const nominate=async(arm:boolean)=>{
            const draft=await entry('802','revise-pr',options);
            const start=draft.controls.find(b=>b.label===(arm?'Arm paired revision':'Start paired revision'));
            expect(start,draft.content).toBeDefined();
            const id=start!.custom_id.split(':')[3]!;
            expect((await entry('810','',{},start!.custom_id)).content).toContain('unavailable');
            const initial=forge.requests;
            expect(f.swarm.revisions!.get(id)!.state).toBe('draft');
            denyReadPost='802';
            expect((await entry('802','',{},start!.custom_id)).content).toContain('unavailable');
            expect(forge.requests).toBe(initial);
            denyReadPost='';
            expect((await entry('802','',{},start!.custom_id)).content).toContain(arm?'waiting':'preparing');
            await entry('802','',{},start!.custom_id);
            return id;
        };
        const followed = await exercisePRFollowups({db:f.store.db,board:f.board,forge,reviewOnly:writer==='native',
          press:(channel,cmd,values,button)=>scriptedFactoryInteraction(adapter,'71',
            {id:channel,parentId:'72',isThread:()=>true,parent:{type:ChannelType.GuildForum,guildId:'71'}} as any,actor,cmd,values,button),
          arm:writer==='native'?async()=>{
            const stopped=await entry('802','revise-pr',options);
            const start=stopped.controls.find(b=>b.label==='Arm paired revision')!;
            await entry('802','',{},start.custom_id);
            const panel=await entry('802','follow-pr',{number:dependent.pull});
            const stop=panel.controls.find(b=>b.label==='Stop revision')!;
            expect((await entry('802','',{},stop.custom_id)).content).toContain('stopped');
            armedId=await nominate(true);
            expect(armedId).not.toBe(start.custom_id.split(':')[3]);
            expect((await entry('802','',{},start.custom_id)).content).toContain('stopped');
          }:undefined,
          revise:async () => {
            const id=armedId || await nominate(false);
            const poll=()=>f.swarm.revisions!.get(id)!;
            const checked=async (worker:{thread:string;turn:string;cwd:string})=>{
              const turn:Turn=(await codex.request('thread/turns/list',{threadId:worker.thread})).data[0];
              if(writer==='source') turn.items!.push({type:'commandExecution',id:'red',command:options.check,cwd:worker.cwd,status:'failed',exitCode:1});
              turn.items!.push({type:'commandExecution',id:'green',command:options.check,cwd:worker.cwd,status:'completed',exitCode:0});
            };
            await wait(()=>{const r=poll();if(r.detail)throw Error(r.detail);return r.task;});
            const repairTask=poll().task!;
            expect(poll().excerpts).toContain('Please reproduce the reported regression');
            expect(f.board.scopedTask(repairTask).text).not.toContain('Please reproduce the reported regression');
            const implementer=await job(repairTask,'implementer');
            expect(git(implementer.cwd,'rev-parse','HEAD').toString().trim()).toBe(dependent.head);
            await checked(implementer);
            const repair=await patch(repairTask,'item',Buffer.from('repaired\n'));
            const independent=await job(repairTask,'reviewer');
            expect(independent.thread).not.toBe(implementer.thread);
            const path=join(independent.cwd,reviewerFile(Bun.SHA256.hash(repair,'hex'),true));
            expect(readFileSync(path)).toEqual(repair);
            git(independent.cwd,'apply',path);
            expect(readFileSync(join(independent.cwd,'item'),'utf8')).toBe('repaired\n');
            // Simulate the connection breaking after GitHub has accepted the one review comment.
            const request=forge.request;
            let lost=false;
            forge.request=async(url,init)=>{
              const response=await request(url,init);
              if(!lost && init.method==='POST' && typeof init.body==='string' && JSON.parse(init.body).body?.startsWith('<!-- diswarm revision ')){
                lost=true;
                throw Error('Lost accepted revision comment receipt.');
              }
              return response;
            };
            await checked(independent);await finish(independent,'Verified the repaired item.');
            await wait(()=>poll().detail==='Lost accepted revision comment receipt.');
            expect(lost).toBe(true);
            const pristine=f.swarm.revisions!.checkout(poll()).repository;
            await f.swarm.close();
            // A fresh supervisor can fetch the approved parent even after the branch advanced.
            rmSync(pristine,{recursive:true});
            forge.request=request;
            f.swarm=startSwarm(f.board,f.bridge,()=>Date.now()+11*60000);
            Object.assign(adapter,{swarm:f.swarm});
            const deadline=Date.now()+45000;
            while(poll().state==='publishing' && Date.now()<deadline) await Bun.sleep(50);
            expect(poll().state,poll().detail).toBe('published');
            const head=poll().nextHead!;
            expect(forge.git('rev-parse',head+'^')).toBe(dependent.head);
            expect(forge.git('show',head+':item')).toBe('repaired');
            expect(forge.snapshot().pulls).toHaveLength(2);
            expect(forge.snapshot().comments.filter(c=>c.comment.body.startsWith('<!-- diswarm revision '))).toHaveLength(1);
            return head;
          },
          restartOverdue:async () => {
            await f.swarm.close();
            f.swarm=startSwarm(f.board,f.bridge,()=>Date.now()+11*60000);
            Object.assign(adapter,{swarm:f.swarm});
          }
        },{channel:'802',other:'801',task:child.id,number:dependent.pull,head:dependent.head},writer==='native');
        expect(followed.terminal).toBe(writer==='native'?'merged':'closed');
        // GitHub has already advanced this PR before the first webhook is delivered. The
        // publication read-back attested its numeric ID and candidate on the original head.
        const late = provider.item(dependent.pull, Date.now(), 'pull_request');
        Object.assign(late.pull_request as object, {
          head: { repo: provider.identity(), sha: verified.head },
          user: { id: 10137, login: 'ghost' }
        });
        expect(
          await provider.send(f.board.factoryPort!, 'pull_request', { ...late, action: 'synchronize' })
        ).toBe(204);
        const resolved = await f.board.factory!.item(
          actor,
          '802',
          provider.config.repository,
          dependent.pull
        );
        expect(resolved.publication).toMatchObject({
          run: second,
          task: child.id,
          head: dependent.head,
          pullId: 1000 + dependent.pull
        });
        expect(resolved.item.head).toBe(verified.head);
        await expect(
          f.board.factory!.item(actor, '801', provider.config.repository, dependent.pull)
        ).rejects.toThrow('unavailable');
        expect((await f.board.factory!.view(actor, '810')).records[0]?.recent).toEqual([]);
        // A registry predating numeric PR identities can still resolve a signed candidate head.
        f.store.db.query('DELETE FROM board_pull_github_subjects WHERE run=?').run(run);
        expect((await item('801')).publication?.head).toBe(verified.head);
        const botPR = provider.item(22, Date.now(), 'pull_request');
        Object.assign(botPR.pull_request as object, { user: { id: 50444, login: 'another[bot]' } });
        expect(await provider.send(f.board.factoryPort!, 'pull_request', botPR)).toBe(204);
        expect((await f.board.factory!.item(actor, '810', provider.config.repository, 22)).item.author).toBe(
          'another[bot]'
        );
        const unmatched = provider.item(23, Date.now(), 'pull_request');
        Object.assign(unmatched.pull_request as object, {
          user: { id: forge.config.botUserId, login: 'fixture-publisher[bot]' }
        });
        expect(await provider.send(f.board.factoryPort!, 'pull_request', unmatched)).toBe(204);
        await expect(f.board.factory!.item(actor, '810', provider.config.repository, 23)).rejects.toThrow(
          'unavailable'
        );

        expect(forge.git('diff', '--name-only', dependent.base, dependent.head)).toBe('item');
        const wrong = await create('803');
        const third = (await phone('803', selection)).id!;
        await patch(wrong.id, 'item', Buffer.from('third\n'));
        const moved = await job(wrong.id, 'reviewer'),
          branch = 'refs/heads/diswarm/' + third + '/' + wrong.id + '/work';
        const original = forge.snapshot().pulls.find((p) => 'refs/heads/' + p.head === branch)!;
        const mismatched = provider.item(original.number, Date.now(), 'pull_request');
        Object.assign(mismatched.pull_request as object, {
          id: 90000 + original.number,
          head: { repo: provider.identity(), sha: forge.git('rev-parse', branch) },
          user: { id: forge.config.botUserId, login: 'fixture-publisher[bot]' }
        });
        expect(await provider.send(f.board.factoryPort!, 'pull_request', mismatched)).toBe(204);
        for (const post of ['803', '810']) {
          await expect(f.board.factory!.item(actor, post, provider.config.repository, original.number))
            .rejects.toThrow('unavailable');
        }
        forge.git('update-ref', branch, verified.head);
        await finish(moved, 'Should never be published.');
        await wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='failed'").get(third));
        expect(f.board.scopedTask(wrong.id).reason).toContain('expected commit');
        expect(forge.git('rev-parse', branch)).toBe(verified.head);
        const revoked = await create('804'),
          fourth = (await phone('804', selection)).id!;
        await patch(revoked.id, 'item', Buffer.from('fourth\n'));
        const lostGrant = await job(revoked.id, 'reviewer');
        forge.revoked = true;
        await finish(lostGrant, 'Grant withdrawn.');
        await wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='failed'").get(fourth));
        expect(f.board.scopedTask(revoked.id).reason).toContain('403');
        expect(forge.snapshot().comments).toHaveLength(3);
        const before = forge.requests;
        const local = await create('805'),
          fifth = (await phone('805')).id!;
        await patch(local.id, 'item', Buffer.from('local only\n'));
        await finish(await job(local.id, 'reviewer'), 'Local only.');
        await wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='completed'").get(fifth));
        expect(forge.requests).toBe(before);
        expect(forge.snapshot().pulls).toHaveLength(4);
        forge.revoked = false;
        const pending = await create('806'),
          sixth = (await phone('806', selection)).id!;
        await patch(pending.id, 'item', Buffer.from('suspended\n'));
        const last = await job(pending.id, 'reviewer');
        const list = Promise.withResolvers<void>(),
          release = Promise.withResolvers<void>();
        const request = forge.request;
        forge.request = async (url, init) => {
          if (new URL(url).pathname.endsWith('/comments') && init.method === 'GET') {
            list.resolve();
            await release.promise;
          }
          return request(url, init);
        };
        await finish(last, 'Stopped during remote read.');
        try {
          await list.promise;
          await f.swarm.runs.stop(actor, '806', sixth);
        } finally {
          release.resolve();
        }
        await wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='stopped'").get(sixth));
        expect(forge.snapshot().comments).toHaveLength(3);
        forge.request = request;
        const privateChild = await create('807', [local.id]),
          seventh = (await phone('807', selection)).id!;
        await patch(privateChild.id, 'item', Buffer.from('depends on a local-only patch\n'));
        await wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='failed'").get(seventh));
        expect(f.board.scopedTask(privateChild.id).reason).toContain('inherited patch');
        expect(forge.git('for-each-ref', '--format=%(refname)', 'refs/heads/diswarm/' + seventh)).toBe('');
        const changed = await create('808'),
          eighth = (await phone('808', selection)).id!;
        await patch(changed.id, 'item', Buffer.from('forged pull identity\n'));
        const spoof = await job(changed.id, 'reviewer');
        const selected = forge
          .snapshot()
          .pulls.find((p) => p.head === 'diswarm/' + eighth + '/' + changed.id + '/work')!;
        forge.request = (url, init) =>
          request(
            url.endsWith('/pulls/' + selected.number) ? url.slice(0, url.lastIndexOf('/') + 1) + verified.pull : url,
            init
          );
        await finish(spoof, 'Do not post this on the earlier pull request.');
        await wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='failed'").get(eighth));
        expect(f.board.scopedTask(changed.id).reason).toContain('pull request');
        expect(forge.snapshot().comments).toHaveLength(3);
        forge.request = request;
        const rejected = await create('809'),
          ninth = (await phone('809', selection)).id!;
        const rejectedPatch = await patch(rejected.id, 'item', Buffer.from('incorrect\n'));
        const critic = await job(rejected.id, 'reviewer');
        await finish(critic, 'Expected the original contents.', 'failed');
        await wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='failed'").get(ninth));
        const rejectedPR = forge.readBack(
          ninth,
          rejected.id,
          critic.id,
          critic.turn,
          rejectedPatch,
          'Expected the original contents.'
        );
        expect(forge.snapshot().comments.find((c) => c.number === rejectedPR.pull)?.comment.body).toContain(
          'review · failed'
        );
        expect(forge.git('rev-parse', 'refs/heads/pilot')).toBe(config.swarm!.revision);
        expect(forge.git('rev-parse', verified.branch)).toBe(verified.head);
        const unknown = await create('810');
        const waiting = (await phone('810', selection)).id!;
        await patch(unknown.id, 'item', Buffer.from('unconfirmed\n'));
        const witness = await job(unknown.id, 'reviewer');
        let attempts = 0, lookupsAfterAttempt = 0;
        forge.request = async (url, init) => {
          if (new URL(url).pathname.endsWith('/comments')) {
            if (init.method === 'POST') {
              attempts++;
              throw new Error('Fixture lost the connection before accepting a comment.');
            }
            if (attempts) lookupsAfterAttempt++;
          }
          return request(url,init);
        };
        await finish(witness,'Unconfirmed verdict.');
        await wait(()=>attempts===1);
        await restart();
        await wait(()=>lookupsAfterAttempt>0);
        // Issue Stop after the publisher has actually entered its long reconciliation backoff.
        const backoffs = Reflect.get(f.swarm,'retryAt') as Map<string,number>;
        await wait(()=>(backoffs.get(witness.id) ?? 0) > Date.now()+10000);
        const pendingView = await f.swarm.runs.view(actor,'810',waiting);
        expect(pendingView.tasks[0]?.pendingPublication).toContain('awaiting confirmation');
        await f.swarm.runs.stop(actor,'810',waiting);
        await wait(()=>f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='stopped'").get(waiting));
        expect(attempts).toBe(1);
        expect(forge.dropped).toEqual(['branch', 'pull', 'comment']);
      } finally {
        await close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    65000
  );

for (const writer of ['source', 'native'] as const)
  test(
    'Review on ' + writer + ' verifies independent scoped evidence, resumes and exports only to its source audience',
    async () => {
      const dir = mkdtempSync('/tmp/dx-inspect-'),
        repository = join(dir, 'seed'),
        state = join(dir, 'state');
      mkdirSync(repository);
      mkdirSync(state);
      const git = (...args: string[]) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8' }).trim();
      git('init', '-q', '--template=');
      writeFileSync(
        join(repository, 'calculator.ts'),
        '// Exclusive end minus start.\nexport const length = (start, end) => end - start + 1;\n'
      );
      writeFileSync(join(repository, '.notes'), 'One line.\n');
      git('add', '--all');
      git('-c', 'user.name=Fixture', '-c', 'user.email=test@localhost', 'commit', '-qm', 'seed');
      const revision = git('rev-parse', 'HEAD'),
        forum = '72',
        post = '81';
      const config: Config = {
        guildId: '71',
        channelId: '73',
        boardForumId: forum,
        stateDir: state,
        socketPath: '',
        projectRoots: [dir],
        autoDiscover: false,
        allowedUserIds: [actor, other],
        artifacts: { ...defaultArtifacts, enabled: false },
        approverUserIds: [actor],
        swarm: {
          repository,
          revision,
          workspaceRoot: join(dir, 'work'),
          launcherUserIds: [actor],
          maxWorkers: 1,
          timeoutMinutes: 5,
          permissionProfile: 'pilot'
        }
      };
      const codex = new Daemon('none'),
        posts = new Map<string, string>();
      const catalog = [{model:'review-model',displayName:'Review Model',hidden:false,supportedReasoningEfforts:[{reasoningEffort:'high'}]},
        {model:'internal-model',displayName:'Hidden',hidden:true,supportedReasoningEfforts:[]}];
      const rpc = codex.request.bind(codex), configuredTurns = new Set<string>();
      let disconnectStart = false, substitute = false, listReads = 0;
      codex.request = async (method, params = {}) => {
        if (method === 'model/list') { listReads++; return {data:catalog}; }
        if (method === 'turn/start') {
          const worker = codex.workers.get(params.threadId);
          if (worker?.model) {
            expect(params.model).toBe(worker.model);
            expect(params.effort).toBe(worker.reasoningEffort);
            configuredTurns.add(worker.id);
          } else {expect(params.model).toBeUndefined();expect(params.effort).toBeUndefined();}
        }
        const response = await rpc(method,params);
        if ((method === 'thread/start' || method === 'thread/resume') && params.model) {
          if (method === 'thread/start') expect(params.allowProviderModelFallback).toBe(false);
          expect(params.config.model_reasoning_effort).toBe('high');
          const model=substitute ? 'different-model' : params.model;
          Object.assign(response.thread,{model,reasoningEffort:params.config.model_reasoning_effort});
          Object.assign(response,{model,reasoningEffort:params.config.model_reasoning_effort});
          if(disconnectStart && method==='thread/start') {
            disconnectStart=false;codex.connected=false;
            throw Error('Fixture dropped the selected worker startup acknowledgement.');
          }
        }
        return response;
      };
      let withheld: string | undefined;
      const chat: ChatPort = {
        createThread: async (t) => 'session-' + t.id,
        checkThread: async () => {},
        send: async () => crypto.randomUUID(),
        edit: async () => {}
      };
      const open = () => {
        const store = new Store(join(state, 'discordex.sqlite')),
          bridge = new Bridge(config, codex, store, chat, () => {});
        const board = new BoardService(
          store,
          forum,
          () => {},
          config,
          async (m, ch) => m === actor || (m === other && ch !== withheld)
        );
        board.listen(state);
        const swarm = new Swarm(bridge, board, {
          check: async () => {},
          publish: async (step, begin, authorize) => {
            await authorize();
            if (begin()) posts.set(step.marker, String(1000 + posts.size));
            return posts.get(step.marker)!;
          }
        });
        return { store, bridge, board, swarm };
      };
      let f = open();
      const close = () => closeSwarmFixture(f);
      const phone = async (
        command: string,
        args: Record<string, string> = {},
        member = actor,
        channel = post,
        id: string = crypto.randomUUID()
      ) => {
        let response: any;
        const input: any = {
          id,
          user: { id: member },
          guildId: '71',
          channelId: channel,
          channel: { isThread: () => true, parentId: forum },
          options: { getSubcommand: () => command, getInteger: () => null, getString: (k: string) => args[k] ?? null },
          isChatInputCommand: () => true,
          isButton: () => false,
          isStringSelectMenu: () => false,
          isModalSubmit: () => false,
          deferReply: async () => {
            input.deferred = true;
          },
          editReply: async (r: any) => {
            response = r;
          }
        };
        await interactRun(input, f.swarm.runs, config, async () => false);
        return response;
      };
      const wait = async (ok: () => unknown) => {
        const until = Date.now() + 8000;
        while (!ok()) {
          if (Date.now() > until)
            throw Error(
              JSON.stringify([
                f.store.db.query('SELECT phase,reason FROM board_runs').all(),
                f.store.db.query('SELECT stage,thread,turn,stop FROM board_workers').all(),
                f.store.db.query('SELECT task,outcome FROM board_run_tasks').all()
              ])
            );
          await Bun.sleep(15);
        }
      };
      type Live = { task: string; thread: string; turn: string; cwd: string; role: string };
      const live = () =>
        f.store.db
          .query<
            Live,
            []
          >("SELECT task,thread,turn,json_extract(spec,'$.cwd') cwd,json_extract(spec,'$.reviewRole') role FROM board_workers WHERE stage='sent' AND turn IS NOT NULL")
          .get();
      const complete = async (j: Live, data: object) => {
        const t: Turn = (await codex.request('thread/turns/list', { threadId: j.thread })).data[0];
        expect(t.id).toBe(j.turn);
        t.status = 'completed';
        // A completed notification can reach the status card before the final item is replayed.
        const cached:Turn={...t,items:[{id:'interim',type:'agentMessage',text:'Still preparing the final result.'}]};
        f.store.publishTurn(f.store.binding(j.thread)!,{turn:cached,completedItemIds:[],lastItemId:null},{content:'Review in progress'});
        t.items!.push({
          id: 'answer',
          type: 'agentMessage',
          phase: 'final_answer',
          text: JSON.stringify({ status: 'completed', summary: 'Fixture worker text for its session only', ...data })
        });
        codex.emit('notification', { method: 'turn/completed', params: { threadId: j.thread, turn: t } });
        await wait(() => !live() || live()!.thread !== j.thread);
      };
      try {
        if (writer === 'native') {
          await boardCli(state, ['create', 'seed']);
          await boardCli(state, ['drain']);
          const stage = await stageBoardTasks(state, forum, join(dir, 'stage'), 'live');
          const park = (await checkTaskCutover(state, forum, stage.directory, 0)).handoff!;
          await activateTaskWriter(state, forum, stage.directory, park.ticket);
          await boardCli(state, ['resume']);
        }
        for (const neutral of [false, true]) {
          const channel = neutral ? '82' : post;
          const root = await f.board.createTask(
            'discord:' + actor,
            channel,
            { action: 'create', channel, recordAfter: channel, text: 'Review range lengths.', needs: [] },
            false
          );
          const choice={model:'review-model',effort:'high'};
          if(neutral){
            const reads=listReads;
            expect(await f.swarm.runs.modelChoices(other,channel,'model','',null)).toEqual([]);
            expect(listReads).toBe(reads);
            expect(await f.swarm.runs.modelChoices(actor,channel,'model','model',null)).toEqual([{name:'Review Model',value:'review-model'}]);
            expect(await f.swarm.runs.modelChoices(actor,channel,'effort','hi',choice.model)).toEqual([{name:'high',value:'high'}]);
            for(const invalid of [{model:'internal-model'},{...choice,effort:'absent'},{effort:'high'}] as Record<string,string>[])
              expect((await phone('review',invalid,actor,channel)).content).toContain('Choose a');
            disconnectStart=true;
          }
          const request=crypto.randomUUID();
          const started = await phone('review',neutral?choice:{},actor,channel,request);
          if(neutral){
            expect(started.content).toContain('Requested model · review-model · high');
            expect((await phone('review',{},actor,channel,request)).content).toContain('different run');
            await wait(()=>!codex.connected);
            await close();codex.epoch='after-model-start';codex.connected=true;f=open();
            expect((await phone('review',choice,actor,channel,request)).content).toContain('Requested model · review-model · high');
          }
          expect(started.content).toContain('**Review run**');
          const run = started.components[0].components
            .find((b: any) => b.data.label === 'Refresh')
            .data.custom_id.split(':')[3];
          expect(started.components[0].components.some((b: any) => b.data.label === 'Join run')).toBe(false);
          if (!neutral) {
            const args = { id: run, path: '.notes', focus: 'Consider the one-line fixture.' };
            const request = crypto.randomUUID();
            expect((await phone('area', args, actor, channel, request)).content).toContain('**Review run**');
            await phone('area', args, actor, channel, request);
            expect(
              (await phone('area', { ...args, path: 'calculator.ts' }, actor, channel, request)).content
            ).toContain('already added');
            expect(
              (
                await phone(
                  'area',
                  { id: run, path: 'calculator.ts', focus: 'Recheck exclusive intervals.' },
                  actor,
                  channel
                )
              ).content
            ).toContain('**Review run**');
          }
          const seen = new Set<string>();
          for (let i = 0; i < (neutral ? 3 : 7); i++) {
            await wait(() => live() && !seen.has(live()!.thread));
            const j = live()!;
            const packet = JSON.parse(readFileSync(join(j.cwd, '.git/discordex-review.json'), 'utf8'));
            expect(packet).toMatchObject({ revision, role: j.role, run });
            expect(seen.has(j.thread)).toBe(false);
            seen.add(j.thread);
            const finding = {
              file: packet.files?.find((p: any) => p.path === 'calculator.ts')?.id ?? 1,
              line: 2,
              severity: 'high',
              observation: 'Exclusive range counts an extra unit.',
              evidence: 'Returns end - start + 1.'
            };
            if (j.role === 'find') {
              if (packet.area === 2) {
                expect(packet.files.map((p: any) => p.path)).toEqual(['.notes']);
                expect(packet.focus).toContain('one-line');
              } else if (packet.area === 3) expect(packet.files.map((p: any) => p.path)).toEqual(['calculator.ts']);
              else expect(packet.files.map((p: any) => p.path)).toEqual(['.notes', 'calculator.ts']);
              await complete(j, {
                findings:
                  packet.area === 2
                    ? []
                    : neutral || packet.area === 3
                      ? [finding]
                      : [
                          finding,
                          { ...finding, observation: 'The same off-by-one again.' },
                          { ...finding, observation: 'Claim about subtraction.' }
                        ]
              });
            } else if (j.role === 'verify') {
              expect(packet.finder.thread).not.toBe(j.thread);
              const dispositions = neutral ? ['rejected'] : ['confirmed', 'duplicate', 'rejected'];
              await complete(j, {
                verdicts: packet.findings.map((_: unknown, n: number) => ({
                  finding: n + 1,
                  disposition: dispositions[n],
                  severity: dispositions[n] === 'confirmed' ? 'medium' : null,
                  reason: 'Independently checked ' + (n + 1)
                }))
              });
            } else {
              expect(j.task).toBe(root.id);
              expect(packet.areas.length).toBe(neutral ? 1 : 3);
              codex.emit('notification', {
                method: 'turn/completed',
                params: {
                  threadId: 'foreign',
                  turn: {
                    id: j.turn,
                    status: 'completed',
                    items: [
                      {
                        id: 'forged',
                        type: 'agentMessage',
                        phase: 'final_answer',
                        text: JSON.stringify({ status: 'completed', summary: 'Unrelated', issues: [] })
                      }
                    ]
                  }
                }
              });
              await close();
              f = open();
              expect(
                f.store.db.query('SELECT 1 FROM board_review_results WHERE run=? AND task=?').get(run, j.task)
              ).toBeNull();
              expect((await phone('report', { id: run }, actor, channel)).files).toBeUndefined();
              await complete(j, {
                issues: neutral ? [] : [{ findings: ['1.1', '3.1'], fix: 'Remove the extra unit.' }]
              });
            }
          }
          await wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='completed'").get(run));
          await close();
          f = open();
          if(neutral){
            expect([...configuredTurns].sort()).toEqual([...seen].sort());
            expect(codex.rejoined.some(thread=>seen.has(thread))).toBe(true);
          } else expect(configuredTurns.size).toBe(0);
          const read = await phone('report', { id: run }, other, channel);
          const report = read.files[0].attachment.toString();
          expect(report).toContain(neutral ? 'No confirmed findings' : '[confirmed] 1.1');
          expect(report).toContain('[rejected]');
          expect(report).toContain('"calculator.ts":2');
          if (!neutral) {
            expect(report).toContain('[duplicate] 1.2');
            expect(report).toContain('Issue 1 · 2 confirmed citations');
            expect(report).toContain('Suggested fix · Remove the extra unit.');
            expect(report).toContain('[confirmed] 3.1 · medium');
            expect(report).toContain('Finder severity · high');
          }
          expect(report).toContain(revision);
          for (const thread of seen) expect(report).toContain('session ' + thread + ' · turn');
          withheld = [...posts.entries()].find(([m]) => m.includes(run))![1];
          expect((await phone('report', { id: run }, other, channel)).files).toBeUndefined();
          expect((await phone('report', { id: run }, actor, '99')).files).toBeUndefined();
          withheld = undefined;
        }
        const stopPost = '83';
        config.swarm!.maxWorkers = 2;
        await f.board.createTask(
          'discord:' + actor,
          stopPost,
          { action: 'create', channel: stopPost, recordAfter: stopPost, text: 'Review to stop', needs: [] },
          false
        );
        const started = await phone('review', {}, actor, stopPost);
        const stopId = started.components[0].components
          .find((b: any) => b.data.label === 'Refresh')
          .data.custom_id.split(':')[3];
        const finders = () =>
          f.store.db
            .query<{ thread: string }, string[]>(
              `
          SELECT w.thread FROM board_run_workers l JOIN board_workers w ON w.id=l.worker
          WHERE l.run=? AND w.stage='sent' AND w.turn IS NOT NULL AND json_extract(w.spec,'$.reviewRole')='find'`
            )
            .all(stopId);
        await wait(() => finders().length === 2);
        const running = finders();
        expect(running[0]!.thread).not.toBe(running[1]!.thread);
        codex.extraTurns.set('worker-unrelated', { id: 'unrelated-turn', status: 'inProgress', items: [] });
        await f.swarm.runs.stop(actor, stopPost, stopId);
        await wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='stopped'").get(stopId));
        expect(codex.interrupt).toBe(2);
        for (const finder of running)
          expect((await codex.request('thread/turns/list', { threadId: finder.thread })).data[0].status).toBe(
            'interrupted'
          );
        expect((await codex.request('thread/turns/list', { threadId: 'worker-unrelated' })).data[0].status).toBe(
          'inProgress'
        );
        expect(f.store.db.query('SELECT 1 FROM board_review_results WHERE run=?').get(stopId)).toBeNull();
        const mismatchPost='84';
        await f.board.createTask('discord:'+actor,mismatchPost,{action:'create',channel:mismatchPost,recordAfter:mismatchPost,text:'Review with the selected model.',needs:[]},false);
        substitute=true;
        const before=codex.inputs;
        const wrong=await phone('review',{model:'review-model',effort:'high'},actor,mismatchPost);
        const wrongId=wrong.components[0].components.find((c:any)=>c.data.label==='Refresh').data.custom_id.split(':')[3];
        await wait(()=>f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='failed'").get(wrongId));
        expect(codex.inputs).toBe(before);
        expect(codex.extraTurns.get('worker-unrelated')?.status).toBe('inProgress');

      } finally {
        await close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    40000
  );

for (const writer of ['source', 'native'] as const)
  test(
    'mobile run budgets attribute concurrent workers, recover meters and isolate interruptions on ' + writer,
    async () => {
      const dir = mkdtempSync('/tmp/dx-budget-'),
        repository = join(dir, 'seed'),
        state = join(dir, 'state');
      mkdirSync(repository);
      mkdirSync(state);
      const git = (...args: string[]) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8' }).trim();
      git('init', '--quiet', '--template=');
      writeFileSync(join(repository, 'a'), 'one\n');
      writeFileSync(join(repository, 'b'), 'two\n');
      git('add', '--all');
      git('-c', 'user.name=Fixture', '-c', 'user.email=test@localhost', 'commit', '-qm', 'seed');
      const forum = '72';
      const config: Config = {
        guildId: '71',
        channelId: '73',
        boardForumId: forum,
        stateDir: state,
        socketPath: '',
        projectRoots: [dir],
        autoDiscover: false,
        allowedUserIds: [actor, other],
        approverUserIds: [actor],
        swarm: {
          repository,
          revision: git('rev-parse', 'HEAD'),
          workspaceRoot: join(dir, 'work'),
          launcherUserIds: [actor],
          maxWorkers: 2,
          timeoutMinutes: 3
        }
      };
      const codex = new Daemon('none'),
        rpc = codex.request.bind(codex);
      let hidden = '',
        posted = 100,
        billing = false,
        goalWrites = 0,
        prices = new Map<string, number>(),
        recovered: number | null = null;
      let priceReads = 0;
      const usage = (thread: string, turn: string, tokens: number) =>
        codex.emit('notification', {
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: thread,
            turnId: turn,
            tokenUsage: { total: { totalTokens: tokens, inputTokens: tokens, outputTokens: 0 } }
          }
        });
      codex.request = async (method, p = {}) => {
        if (method === 'account/usage/read') {
          priceReads++;
          expect(codex.workers.has(p.threadId)).toBe(true);
          if (billing && !prices.has(p.threadId)) prices.set(p.threadId, 5000);
          const native = [...prices.keys()].indexOf(p.threadId) % 2 === 0;
          return {
            summary: { lifetimeTokens: 9999999 },
            threadUsage:
              billing || recovered !== null
                ? {
                    threadId: p.threadId,
                    nativeUsageUsdMicros: billing && native ? prices.get(p.threadId) : null,
                    estimatedUsageUsdMicros: billing ? prices.get(p.threadId) : null,
                    groups: recovered !== null ? [{ totalTokens: recovered }] : []
                  }
                : null
          };
        }
        if (method === 'thread/goal/set' || method === 'thread/goal/clear') goalWrites++;
        const result = await rpc(method, p);
        if (method === 'turn/start') usage(p.threadId, result.turn.id, 2);
        return result;
      };
      const chat: ChatPort = {
        createThread: async (t) => 'session-' + t.id,
        checkThread: async () => {},
        send: async () => crypto.randomUUID(),
        edit: async () => {}
      };
      const open = () => {
        const store = new Store(join(state, 'discordex.sqlite')),
          bridge = new Bridge(config, codex, store, chat, () => {});
        const board = new BoardService(
          store,
          forum,
          () => {},
          config,
          async (m, ch) => m === actor || (m === other && ch !== hidden)
        );
        board.listen(state);
        const swarm = new Swarm(bridge, board, {
          check: async () => {},
          publish: async (_s, begin, check) => {
            await check();
            expect(begin()).toBe(true);
            return String(++posted);
          }
        });
        return { store, bridge, board, swarm };
      };
      let f = open();
      const close = () => closeSwarmFixture(f);
      const phone = async (
        post: string,
        command: string,
        options: Record<string, string | number>,
        member = actor,
        request: string = crypto.randomUUID()
      ) => {
        let response: any;
        const input: any = {
          id: request,
          user: { id: member },
          guildId: '71',
          channelId: post,
          channel: { isThread: () => true, parentId: forum },
          isChatInputCommand: () => true,
          isButton: () => false,
          isStringSelectMenu: () => false,
          isModalSubmit: () => false,
          options: {
            getSubcommand: () => command,
            getInteger: (k: string) => options[k] ?? null,
            getString: (k: string) => options[k] ?? null
          },
          deferReply: async () => {
            input.deferred = true;
          },
          editReply: async (r: any) => {
            response = r;
          }
        };
        await interactRun(input, f.swarm.runs, config, async () => true);
        return response;
      };
      const start = async (post: string, options: Record<string, string | number>, command = 'review') => {
        await f.board.createTask(
          'discord:' + actor,
          post,
          { action: 'create', channel: post, recordAfter: post, text: 'Inspect the fixture.', needs: [] },
          false
        );
        const key = crypto.randomUUID(),
          panel = await phone(post, command, options, actor, key);
        expect(panel.content).toContain('Run budget');
        expect(panel.components[0].components.some((c: any) => c.data.label === 'Join run')).toBe(false);
        const run = panel.components[0].components
          .find((c: any) => c.data.label === 'Refresh')
          .data.custom_id.split(':')[3] as string;
        expect((await phone(post, command, { ...options, 'budget-tokens': 999 }, actor, key)).content).toContain(
          'different run'
        );
        return run;
      };
      const jobs = (run: string) =>
        f.store.db
          .query<
            { id: string; channel: string; thread: string; turn: string; stage: string },
            string[]
          >('SELECT w.id,w.channel,w.thread,w.turn,w.stage FROM board_run_workers l JOIN board_workers w ON w.id=l.worker WHERE l.run=? ORDER BY w.rowid')
          .all(run);
      const wait = async (check: () => unknown) => {
        const until = Date.now() + 18000;
        while (!check()) {
          if (Date.now() > until)
            throw Error(
              JSON.stringify([
                f.store.db.query('SELECT phase,reason FROM board_runs').all(),
                f.store.db.query('SELECT stage,stop FROM board_workers').all()
              ])
            );
          await Bun.sleep(20);
        }
      };
      const stopped = (run: string) =>
        wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='stopped'").get(run));
      try {
        if (writer === 'native') {
          await boardCli(state, ['create', 'seed']);
          await boardCli(state, ['drain']);
          const stage = await stageBoardTasks(state, forum, join(dir, 'stage'), 'live');
          const park = (await checkTaskCutover(state, forum, stage.directory, 0)).handoff!;
          await activateTaskWriter(state, forum, stage.directory, park.ticket);
          await boardCli(state, ['resume']);
        }
        const tokenRun = await start('81', { 'budget-tokens': 100 });
        await wait(() => jobs(tokenRun).filter((w) => w.stage === 'sent' && w.turn).length === 2);
        const [a, b] = jobs(tokenRun);
        const numbers = async (member = actor) =>
          String((await phone('81', 'status', { id: tokenRun }, member)).content);
        expect(await numbers()).toContain('Tokens · 4 / 100');
        usage(a!.thread, a!.turn, 60);
        usage(a!.thread, a!.turn, 50);
        usage(a!.thread, a!.turn, 60);
        usage(b!.thread, 'foreign-turn', 5000);
        usage('foreign-session', b!.turn, 5000);
        expect(await numbers()).toContain('Tokens · 62 / 100');
        usage(b!.thread, b!.turn, 45);
        await stopped(tokenRun);
        expect(jobs(tokenRun).length).toBe(2);
        expect(codex.interrupt).toBe(2);
        usage(a!.thread, a!.turn, 67);
        usage(a!.thread, 'next-user-turn', 9999);
        expect(await numbers()).toContain('112 / 100 · 2/2 measured · 12 over');
        hidden = a!.channel;
        expect(await numbers(other)).toContain('45 / 100 · 1/1 measured');
        hidden = '';
        expect(priceReads).toBe(0);
        const inputs = codex.inputs;
        const denied = await start('82', { 'budget-usd': '0.10', workers: 1 }, 'start');
        await stopped(denied);
        expect(codex.inputs).toBe(inputs);
        expect((await phone('82', 'status', { id: denied })).content).toContain('did not report a dollar meter');
        billing = true;
        prices = new Map();
        const priced = await start('83', { 'budget-usd': '1.00' });
        await wait(() => jobs(priced).filter((w) => w.stage === 'sent' && w.turn).length === 2);
        const [first, second] = jobs(priced);
        prices.set(first!.thread, 605000);
        prices.set(second!.thread, 455000);
        await stopped(priced);
        const paid = await phone('83', 'status', { id: priced });
        expect(
          f.store.db.query('SELECT basis FROM board_run_meter_workers WHERE run=? ORDER BY basis').all(priced)
        ).toEqual([{ basis: 'estimated' }, { basis: 'native' }]);
        expect(paid.content).toContain('$1.05 / $1.00');
        expect(paid.content).toContain('estimated');
        expect(paid.content).toContain('$0.05 over');
        expect(jobs(priced).length).toBe(2);
        billing = false;
        const recover = await start('84', { 'budget-tokens': 100, workers: 1 });
        await wait(() => jobs(recover)[0]?.turn);
        const worker = jobs(recover)[0]!;
        usage(worker.thread, worker.turn, 12);
        await close();
        recovered = 125;
        f = open();
        await stopped(recover);
        expect((await phone('84', 'status', { id: recover })).content).toContain('125 / 100');
        expect(jobs(recover)).toHaveLength(1);
        recovered = null;
        const missing = await start('85', { 'budget-tokens': 100, workers: 1 });
        await wait(() => jobs(missing)[0]?.turn);
        await close();
        f = open();
        await stopped(missing);
        expect((await phone('85', 'status', { id: missing })).content).toContain('could not confirm token usage');
        const under = await start('86', { 'budget-tokens': 100, workers: 1 });
        // Each finder, verifier and reporter has settled its own turn by the time it ends and hands off.
        for (const payload of [{ findings: [] }, { verdicts: [] }, { issues: [] }]) {
          await wait(() => jobs(under).some((w) => w.stage === 'sent' && w.turn));
          const w = jobs(under).find((w) => w.stage === 'sent' && w.turn)!;
          const turn: Turn = (await codex.request('thread/turns/list', { threadId: w.thread })).data[0];
          expect(turn.id).toBe(w.turn);
          usage(w.thread, w.turn, 15);
          turn.items!.push({
            id: 'answer',
            type: 'agentMessage',
            phase: 'final_answer',
            text: JSON.stringify({ status: 'completed', summary: 'Reviewed fixture', ...payload })
          });
          turn.status = 'completed';
          codex.emit('notification', { method: 'turn/completed', params: { threadId: w.thread, turn } });
          await wait(() => jobs(under).find((job) => job.id === w.id)?.stage === 'ended');
          expect(
            f.store.db.query('SELECT tokens,settled FROM board_run_meter_readings WHERE worker=?').get(w.id)
          ).toEqual({ tokens: 15, settled: 1 });
        }
        await wait(() => f.store.db.query("SELECT 1 FROM board_runs WHERE id=? AND phase='completed'").get(under));
        expect((await phone('86', 'status', { id: under })).content).toContain('45 / 100 · 3/3 measured');
        expect(goalWrites).toBe(0);
      } finally {
        await close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    60000
  );

test.each(['question', 'native question', 'bug', 'feature', 'bad citation', 'edited before dispatch', 'edited while running', 'lost source access', 'implement bug', 'native implement bug', 'implement feature', 'review missing failure', 'resume scoped review', 'stale approval'] as const)(
  'Factory issue triage checks the signed report and pinned source for %s', async scenario => {
    const implement = ['implement bug', 'native implement bug', 'implement feature', 'review missing failure', 'resume scoped review', 'stale approval'].includes(scenario);
    const dir = mkdtempSync(join(tmpdir(), 'diswarm-triage-'));
    const state = join(dir, 'state');
    mkdirSync(state);
    const repo = new FixtureRepository(dir, 'alpha', 17, 33);
    const unrelated = new FixtureRepository(dir, 'beta', 18, 34);
    repo.config.triageCheckout = { repository: repo.directory, revision: repo.head };
    const publish = scenario === 'implement bug' || scenario === 'native implement bug' || scenario === 'resume scoped review';
    const forge = publish ? (await import('../scripts/swarm-forge-fixture.js')).issueForge(dir, repo, 7, ['pull', 'comment']) : undefined;
    const cfg: Config = {
      guildId: '6', channelId: 'sessions', boardForumId: '7', stateDir: state, projectRoots: [dir],
      autoDiscover: false, allowedUserIds: [actor, other], approverUserIds: [actor], boardOperatorUserIds: [actor],
      socketPath: '', factory: { repositories: [repo.config, unrelated.config], port: 0 },
      swarm: { repository: unrelated.directory, revision: unrelated.head, workspaceRoot: join(dir, 'workers'),
        launcherUserIds: [actor], timeoutMinutes: 3, maxWorkers: 1, pullRequests: forge?.config }
    };
    const store = new Store(join(state, 'diswarm.sqlite')), codex = new Daemon('none');
    const request = spyOn(codex, 'request');
    const chat: ChatPort = { createThread: async t => t.id + '-session', checkThread: async () => {},
      send: async () => '99', edit: async () => {} };
    const bridge = new Bridge(cfg, codex, store, chat, () => {});
    let canReadSetup = true;
    const board = new BoardService(store, '7', () => {}, cfg, async (_member, channel) => channel !== '81' || canReadSetup);
    const supervisor = new Swarm(bridge, board, undefined, forge);
    const adapter = new DiscordAdapter(cfg, store, board);
    Object.assign(adapter, { swarm: supervisor, bridge });
    board.listen(state);
    const mobile = (member: string, channel: string, command: string, values = {}, button?: string) =>
      scriptedFactoryInteraction(adapter, '6', { id: channel, name: 'Triage setup', parentId: '7', isThread: () => true,
        parent: { type: ChannelType.GuildForum, guildId: '6' } } as any, member, command, values, button, command === 'create' ? '10' + channel : undefined);
    try {
      if (scenario.startsWith('native')) {
        await boardCli(state, ['create', 'seed']);
        await boardCli(state, ['drain']);
        const stage = await stageBoardTasks(state, '7', join(dir, 'stage'), 'live');
        const ticket = (await checkTaskCutover(state, '7', stage.directory, 0)).handoff!.ticket;
        await activateTaskWriter(state, '7', stage.directory, ticket);
        await boardCli(state, ['resume', '--request-id', 'resume-fixture']);
      }
      expect((await mobile(actor, '81', 'create')).content).toBe('Accepted');
      await mobile(actor, '82', 'create');
      const proposal = await mobile(actor, '81', 'onboard', { repository: repo.config.repository, destination: 'triage' });
      expect(proposal.content).toContain(repo.head);
      expect(proposal.content).toContain('Store signed issue descriptions');
      const id = /Proposal `([0-9a-f-]+)`/.exec(proposal.content)![1]!;
      expect((await mobile(actor, '81', '', {}, 'dx:factory:accept:' + id)).content).toContain('approved');
      const time = Date.now() + 2000;
      const event = repo.item(7, time);
      const source = { ...(event.issue as Record<string, unknown>), title: 'What does the fixture contain?', body: 'Look up the fixture name.' };
      const send = (body: string, before?: string, delta = 0) => repo.send(board.factoryPort!, 'issues', {
        ...event, action: before ? 'edited' : 'opened',
        issue: { ...source, body, updated_at: new Date(time + delta).toISOString() },
        ...(before && { changes: { body: { from: before } } })
      });
      expect(await send(source.body)).toBe(204);
      await board.factory!.posts.deliver(async (_step, begin, authorize) => {
        await authorize(); expect(begin()).toBe(true); return '701';
      });
      const settle = async () => {
        for (let i = 0; i < 200 && board.inThread('701')?.state === 'claimed'; i++) await Bun.sleep(20);
        return board.inThread('701')!;
      };
      const preview = () => mobile(actor, '701', 'triage');
      const starterTask = board.inThread('701')!;
      const issueCard = board.taskCard(starterTask);
      expect(issueCard.content).not.toContain(unrelated.head.slice(0, 12));
      const issueButton = issueCard.buttons!.find(b => b.label === 'Triage issue')!;
      const original = await mobile(actor, '701', '', {}, issueButton.id);
      expect(await Promise.resolve().then(() => supervisor.launch(actor, 'bypass', '701', starterTask.id, starterTask.epoch,
        swarmLaunchVersion(cfg.swarm!), 'pair')).then(() => '', e => e.message)).toContain('Factory issue controls');
      expect(original.controls[0]?.label).toBe('Start triage');
      expect((await mobile(other, '701', 'triage')).controls).toHaveLength(0);
      expect((await mobile(actor, '82', 'triage')).controls).toHaveLength(0);
      const late = 'Which name is in the pinned README?';
      expect(await send(late, 'Intermediate wording')).toBe(204);
      expect((await preview()).content).toContain('unambiguous');
      expect(codex.starts).toBe(0);
      expect(await send('Intermediate wording', source.body)).toBe(204);
      expect((await mobile(actor, '701', '', {}, original.controls[0]!.custom_id)).content).toContain('changed');
      expect(codex.starts).toBe(0);
      const card = await preview();
      expect(card.content).toContain(repo.head);
      if (scenario === 'edited before dispatch') {
        const factory = board.factory!;
        const access = factory.triageAccess.bind(factory);
        spyOn(factory, 'triageAccess').mockImplementation(async (...args) => {
          const permitted = await access(...args);
          if (permitted && store.db.query(`SELECT 1 FROM board_workers w JOIN board_requests r
            ON r.request=w.id||'-session' AND r.forum=w.forum WHERE w.stage='bound'`).get())
            expect(await send('Changed before dispatch', late, 2000)).toBe(204);
          return permitted;
        });
      }
      expect((await mobile(actor, '701', '', {}, card.controls[0]!.custom_id)).content).toContain('Started read-only');
      if (scenario === 'edited before dispatch') {
        const task = await settle();
        expect(task.state).toBe('failed');
        expect(task.reason).toContain('changed');
        expect(request.mock.calls.some(([method]) => method === 'turn/start')).toBe(false);
        return;
      }
      await codex.live.promise;
      const dispatch = request.mock.calls.find(([method]) => method === 'turn/start')![1];
      expect(dispatch.input[0].text).toContain(late);
      expect(dispatch.input[0].text).not.toContain(source.body);
      expect(readFileSync(join(dispatch.cwd, 'README.md'), 'utf8')).toBe('alpha fixture\n');
      expect(execFileSync('git', ['-C', dispatch.cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()).toBe(repo.head);
      expect(codex.inputs).toBe(1);
      if (scenario === 'edited while running') expect(await send('Changed after launch', late, 2000)).toBe(204);
      if (scenario === 'lost source access') canReadSetup = false;
      const turn = codex.turns[0]!;
      turn.status = 'completed';
      turn.items!.push({ id: 'answer', type: 'agentMessage', phase: 'final_answer', text: JSON.stringify({
        kind: implement ? (scenario === 'implement feature' ? 'feature' : 'bug') : ['feature', 'bug'].includes(scenario) ? scenario : 'question', status: 'completed',
        summary: 'The README identifies the alpha fixture.', citations: [{ path: 'README.md', line: scenario === 'bad citation' ? 2 : 1 }]
      }) });
      codex.emit('notification', { method: 'turn/completed', params: { threadId: 'owned', turn } });
      const task = await settle();
      if (scenario === 'bad citation' || scenario === 'edited while running' || scenario === 'lost source access') {
        expect(task.state).toBe('failed');
        expect(task.reason).toContain(scenario === 'bad citation' ? 'outside the pinned source' : scenario === 'lost source access' ? 'access' : 'changed');
        expect(task.result).toBeNull();
      } else if (scenario === 'question' || scenario === 'native question') {
        expect(task.state).toBe('completed');
        expect(task.result).toContain('README.md:1');
      } else {
        expect(task.state).toBe('blocked');
        expect(task.question).toContain('README.md:1');
      }
      expect(board.inThread('82')!.state).toBe('ready');
      expect(codex.inputs).toBe(1);
      if (!implement) return;
      if (scenario === 'implement bug' || scenario === 'native implement bug') {
        // Exercise an upgrade of a disposable registry containing only the earlier accepted triage receipt.
        store.db.exec('DROP TABLE board_factory_triaged_issues');
        installIssueWork(store.db);
        expect(store.db.query('SELECT kind FROM board_factory_triaged_issues WHERE task=?').get(task.id)).toEqual({kind:'bug'});
      }
      const choices = { scope: 'Correct the fixture name in the README.', check: 'bun test readme.test.ts' };
      const propose = () => mobile(actor, '701', 'implement', choices);
      expect((await propose()).content).toContain('unblock');
      const unblock = () => {
        const button = boardCard('7', board.inThread('701')!, cfg.swarm).buttons!.find(b => b.label === 'Unblock')!;
        return mobile(actor, '701', '', {}, button.id);
      };
      await unblock();
      const implementButton = board.taskCard(board.inThread('701')!).buttons!.find(b => b.label === 'Implement with review')!;
      const modal = await mobile(actor, '701', '', {}, implementButton.id);
      expect(modal.modalId).toBe(implementButton.id);
      const draft = await mobile(actor, '701', 'issue-form', choices, modal.modalId);
      expect(draft.content).toContain('Everyone who can read this post can download');
      expect(draft.content).toContain(repo.head);
      const token = draft.controls[0]!.custom_id;
      expect((await mobile(other, '701', '', {}, token)).controls).toHaveLength(0);
      expect((await mobile(actor, '82', '', {}, token)).content).toContain('unavailable');
      if (scenario === 'stale approval') {
        expect(await send('Updated issue details', late, 3000)).toBe(204);
        expect((await mobile(actor, '701', '', {}, token)).content).toContain('changed');
        expect(codex.starts).toBe(1);
        return;
      }
      expect((await mobile(actor, '701', '', {}, token)).content).toContain('Accepted implementation');
      const implementation = await codex.reviewStarted.promise;
      expect(implementation).toContain(choices.scope);
      expect(implementation).toContain(choices.check);
      expect((await mobile(actor, '701', '', {}, token)).content).toContain('Accepted implementation');
      const job = (thread: string) => store.db.query<{id:string;spec:string;turn:string},[string]>(
        'SELECT id,spec,turn FROM board_workers WHERE thread=?').get(thread)!;
      const worker = job('reviewer'), first = JSON.parse(worker.spec);
      const finish = (thread: string, turn: Turn, red: boolean, status='completed') => {
        const cwd = JSON.parse(job(thread).spec).cwd;
        if (red) turn.items!.push({ type: 'commandExecution', id: 'before', cwd, command: choices.check, exitCode: 1, status: 'failed' });
        turn.items!.push({ type: 'commandExecution', id: 'after', cwd, command: choices.check, exitCode: 0, status:'completed' });
        turn.items!.push({ type: 'agentMessage', id: 'final', phase:'final_answer', text:JSON.stringify({status,summary:'Checked README in its pinned checkout.'}) });
        turn.status='completed'; codex.emit('notification', {method:'turn/completed',params:{threadId:thread,turn}});
      };
      expect(first.revision).toBe(repo.head); expect(first.readOnly).toBeUndefined();
      writeFileSync(join(first.cwd, 'README.md'), 'Updated fixture name\n');
      const patch = execFileSync('git', ['-C', first.cwd, 'diff', '--binary']);
      writeFileSync(join(first.cwd, candidateFile(worker.id)), patch);
      finish('reviewer', codex.reviewTurns[0]!, scenario !== 'implement feature');
      const review = await codex.resumed.promise;
      expect(review).toContain('Independently check the operator');
      const independent = JSON.parse(job('resumed-reviewer').spec);
      expect(independent.revision).toBe(repo.head);
      expect(first.cwd).not.toBe(independent.cwd);
      expect(readFileSync(join(independent.cwd, reviewerFile(independent.candidate.hash, true)))).toEqual(patch);
      finish('resumed-reviewer', codex.resumedTurns[0]!, scenario !== 'review missing failure' && scenario !== 'implement feature',
        scenario === 'resume scoped review' ? 'blocked' : 'completed');
      let done = await settle();
      if (scenario === 'resume scoped review') {
        expect(done.state).toBe('blocked'); expect(done.review?.hash).toBe(independent.candidate.hash);
        await unblock();
        expect((await mobile(actor, '701', 'resume-review')).content).toContain(independent.candidate.hash);
        await codex.dependentReviewStarted.promise;
        expect(JSON.parse(job('dependent-reviewer').spec).triage).toEqual(independent.triage);
        finish('dependent-reviewer', codex.dependentReviewTurns[0]!, true);
        done = await settle();
      }
      if (scenario === 'review missing failure') {
        expect(done.state).toBe('failed'); expect(done.reason).toContain('failing run');
      } else {
        expect(done.state).toBe('completed'); expect(done.reviewedPatch?.hash).toBe(independent.candidate.hash);
        const notes = (await board.history(0, task.id)).filter(e => e.text?.includes(' regression check · '));
        expect(notes).toHaveLength(2);
        expect(notes.map(n => n.actor)[0]).toBe('swarm:'+worker.id);
        expect(notes[1]!.actor).not.toBe(notes[0]!.actor);
        expect(notes.every(n=>n.text!.includes('Failing run before'))).toBe(scenario !== 'implement feature');
        if (forge) {
          const open = board.taskCard(done).buttons!.find(b => b.label === 'Reviewed pull request')!;
          const preview = await mobile(actor, '701', '', {}, open.id);
          expect(preview.content).toContain(independent.candidate.hash);
          expect(preview.content).toContain(choices.check);
          const confirm = preview.controls[0]!.custom_id;
          expect((await mobile(other, '701', '', {}, confirm)).content).not.toContain('Confirmed the reviewed');
          expect((await mobile(actor, '82', '', {}, confirm)).content).not.toContain('Confirmed the reviewed');
          canReadSetup = false;
          expect((await mobile(actor, '701', '', {}, confirm)).content).not.toContain('Confirmed the reviewed');
          canReadSetup = true;
          expect(forge.requests).toBe(0);
          forge.issue!.id++;
          expect((await mobile(actor, '701', '', {}, confirm)).content).toContain('original open issue');
          expect(forge.git('branch', '--list', 'diswarm/*')).toBe('');
          forge.issue!.id--;
          Object.assign(forge.issue!, { title: source.title, body: 'Changed on GitHub before the webhook arrived.' });
          expect((await mobile(actor, '701', '', {}, confirm)).content).toContain('differs from the report');
          expect(forge.git('branch', '--list', 'diswarm/*')).toBe('');
          forge.issue!.body = late;
          expect((await mobile(actor, '701', '', {}, confirm)).content).toContain('pending');
          expect((await mobile(actor, '701', '', {}, confirm)).content).toContain('pending');
          expect(forge.dropped).toEqual(['pull']);
          const pending = await mobile(actor, '701', 'pull-request');
          expect(pending.content).toContain('pending');
          expect(pending.controls).toHaveLength(0);
          const {IssuePullQueue} = await import('../src/issue-pull-queue.js');
          const restartAfterDelay = async () => {
            await supervisor.issuePulls!.close();
            store.db.query('UPDATE board_issue_pull_approvals SET due=0 WHERE task=?').run(task.id);
            Object.assign(supervisor, {issuePulls:new IssuePullQueue(store.db, '7', board.factory!, supervisor.runs.pulls)});
            const settled = () => store.db.query("SELECT 1 FROM board_issue_pull_approvals WHERE task=? AND (due>0 OR state<>'pending')").get(task.id);
            for (let i=0; i<150 && !settled(); i++) await Bun.sleep(15);
            expect(settled()).toBeTruthy();
          };
          if (scenario === 'implement bug') {
            const parked = spyOn(board.factory!, 'writable').mockReturnValue(false);
            const before = forge.requests;
            try {
              await restartAfterDelay();
              expect(store.db.query('SELECT state FROM board_issue_pull_approvals WHERE task=?').get(task.id)).toEqual({state:'pending'});
              expect(forge.requests).toBe(before);
            } finally { parked.mockRestore(); }
          }
          if (scenario === 'native implement bug') {
            canReadSetup = false;
            await restartAfterDelay();
            expect(forge.snapshot().comments).toHaveLength(0);
            expect(store.db.query('SELECT state FROM board_issue_pull_approvals WHERE task=?').get(task.id)).toEqual({state:'denied'});
            canReadSetup = true;
            expect((await mobile(actor, '701', '', {}, confirm)).content).toContain('pending');
          } else await restartAfterDelay();
          await restartAfterDelay();
          const published = await mobile(actor, '701', '', {}, confirm);
          expect(published.content).toContain('https://github.com/fixture/alpha/pull/1');
          const status = await mobile(actor, '701', '', {}, open.id);
          expect(status.content).toContain('https://github.com/fixture/alpha/pull/1');
          expect(status.controls).toHaveLength(0);
          expect(forge.dropped).toEqual(['pull','comment']);
          const reviewer = job(scenario === 'resume scoped review' ? 'dependent-reviewer' : 'resumed-reviewer');
          const external = forge.readBack('issue-' + task.id, task.id, reviewer.id, reviewer.turn, patch, done.result!);
          expect(external.sha256).toBe(done.reviewedPatch!.hash);
          expect(forge.snapshot().pulls[0]!.body).toContain('Refs fixture/alpha#7');
          await mobile(actor, '701', '', {}, confirm);
          expect((await board.history(0, task.id)).filter(e => e.text?.includes('as a draft pull request'))).toHaveLength(1);
          const {sendPublicationCallbacks} = await import('../scripts/swarm-publication-feedback.js');
          await sendPublicationCallbacks(repo, forge, board.factoryPort!, time + 4000);
          expect((await mobile(actor, '701', 'item', {repository: repo.config.repository, number: 1, view: 'feedback'})).content).toContain('Checked the published candidate');
          expect((await mobile(actor, '82', 'item', {repository: repo.config.repository, number: 1})).content).not.toContain('Checked the published candidate');
          const {exercisePRFollowups} = await import('../scripts/swarm-pr-follow-fixture.js');
          const {PRFollowups} = await import('../src/pr-followups.js');
          let elapsed = 0;
          const followed = await exercisePRFollowups({db:store.db,board,forge,
            press:(ch,cmd,values,button)=>mobile(actor,ch,cmd,values,button),
            loseAcknowledgement:() => {
              const post = board.postLocal.bind(board);
              spyOn(board,'postLocal').mockImplementationOnce(async (...args) => {
                await post(...args);
                throw Error('Fixture lost check-in receipt.');
              });
            },
            restartOverdue:async () => {
              await supervisor.followups!.close();
              elapsed += 11*60000;
              Object.assign(supervisor, {followups:new PRFollowups(store.db,board,board.factory!,forge,() => Date.now()+elapsed)});
            }
          }, {channel:'701',other:'82',task:task.id,number:external.pull,head:external.head},scenario.startsWith('native'));
          expect(followed.entries).toHaveLength(3);
          const stamp = store.db.query<{scope:string;generation:number;number:number},[string]>('SELECT scope,generation,number FROM board_pr_follows WHERE task=?').get(task.id)!;
          expect(await supervisor.followups!.mayDeliver(actor,'701',task.id,stamp)).toBe(true);
          canReadSetup = false;
          expect(await supervisor.followups!.mayDeliver(actor,'701',task.id,stamp)).toBe(false);
        }
      }
    } finally {
      request.mockRestore(); await supervisor.close(); await bridge.stop(); await board.close(); store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 12000);
