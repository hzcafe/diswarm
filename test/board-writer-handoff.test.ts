import type { MobileReply } from './board-navigation-fixture.js';
import { boardCommands } from '../scripts/board-cli-fixture.js';
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { TaskBoard } from '../src/board.js';
import { cp, mkdir, mkdtemp, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { DiscordAdapter } from '../src/discord.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { leaseTimer } from '../src/board-lease-clock.js';
import { runBoardWorker } from '../src/board-worker.js';
import { BoardInbox } from '../src/board-inbox.js';
import { BoardService, boardCli } from '../src/board-service.js';
import { stageBoardTasks } from '../src/board-task-stage.js';
import { recoverBoardTasks } from '../src/board-task-recovery.js';
import { openBoardAuthority } from '../src/board-authority.js';
import { activateTaskWriter, checkTaskCutover } from '../src/board-task-cutover.js';
import { releaseWriter } from '../src/board-writer-park.js';
import { Store } from '../src/store.js';
import type { Config } from '../src/config.js';
import type { ClientUser, Interaction, ThreadChannel } from 'discord.js';

function button(page: MobileReply, label: string) {
  const [row] = page.components;
  if (!row) throw new Error('No button row');
  return row.toJSON().components.find((b) => b.label === label)?.custom_id;
}

type Entry = Record<string, unknown>;
type FakeMessage = {
  id: string;
  author: { id: string };
  components: unknown;
  attachments: Map<string, unknown>;
  edit: (update: { components: unknown }) => Promise<FakeMessage>;
};

test('a live checkpoint parks only its source, survives restart, and catches up a Discord deletion on release', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dx-cutover-'));
    const state = join(root, 'state');
    const path = join(state, 'discordex.sqlite');
  const settings: Partial<Config> = {
    guildId: '3',
    channelId: '4',
    boardForumId: '7',
    allowedUserIds: ['8'],
    approverUserIds: ['8'],
    stateDir: state
  };
  const config = settings as Config;
  let store = new Store(path, 'test');
    let board = new BoardService({ store, forum: '7', flush: () => {} });
  const seen: string[] = [];
  const connect = () =>
    new BoardInbox(
      board,
      store,
      config,
      {
        channel: async () => {
          const fake = {
            messages: {
              fetch: async (query: { message?: string }) => {
                if (query.message) {
                  seen.push(query.message);
                  throw Object.assign(new Error('Unknown message'), { code: 10008, status: 404 });
                }
                return new Map();
              }
            }
          };
          return fake as unknown as ThreadChannel;
        },
        downloadSlot: (work) => work()
      }
    );
  let inbox = connect();
  try {
    board.listen(state);
    const task = board.act('discord:8', 'original', {
      action: 'create',
      text: 'Review',
      needs: [],
      channel: '90',
      recordAfter: '100'
    });
    board.post({ actor: 'discord:8', request: 'discord-message:101:0', input: { id: '101' }, id: task.id, entry: {
      text: 'Known original',
      source: { channel: '90', message: '101' }
    } });
    for (const row of store.outgoing()) store.delivered(row, '105');
    expect(board.admission('operator', 'drain', true).draining).toBe(true);

    // A live WAL transaction spans both source reads. Its uncommitted delivery is invisible.
    const other = new Database(path, { strict: true });
    let stage;
    try {
      other.exec('BEGIN IMMEDIATE');
      other.query("UPDATE outbox SET pending=1,attempts=42 WHERE channel='90'").run();
      stage = await stageBoardTasks(state, '7', join(root, 'stages'), 'live');
      expect((await checkTaskCutover(state, '7', stage.directory)).ready).toBe(true);
      other.exec('ROLLBACK');
    } finally {
      other.close();
    }
    const ready = await checkTaskCutover(state, '7', stage.directory);
    expect(ready).toMatchObject({ ready: true, generation: 0, verifiedCopies: 1, nativeVerified: true, blockers: [] });
    const parked = await checkTaskCutover(state, '7', stage.directory, ready.generation);
    expect(parked).toMatchObject({ parked: true, handoff: { state: 'parked', generation: 1 } });
    const ticket = parked.handoff!.ticket;
    expect((await checkTaskCutover(state, '7', stage.directory, 0)).handoff?.ticket).toBe(ticket);
    await expect(boardCli(state, ['create', 'second task'])).rejects.toThrow('parked');
    expect(() => board.post({ actor: 'discord:8', request: 'later', input: {}, id: task.id, entry: { text: 'premature' } })).toThrow('parked');
    expect(() => store.db.query("UPDATE outbox SET pending=1 WHERE channel='90'").run()).toThrow('parked');
    const key = 'board-inbox:7:90:100';
    expect(() => store.setMeta(key, '200')).toThrow('parked');
    store.enqueue('unrelated', 'another-thread', { content: 'Ordinary approval' });
    const row = store.outgoing().find((r) => r.key === 'unrelated')!;
    store.delivered(row, '678');
    expect(store.messageId('unrelated')).toBe('678');
    const second = new BoardService({ store, forum: '9', flush: () => {} });
    expect(second.act('discord:8', 'independent', { action: 'create', text: 'Another forum', needs: [] }).state).toBe(
      'ready'
    );
    await second.close();
    await inbox.remove('90', '101');
    expect(board.tasks.source('90', '101')?.type).toBe('message.replied');
    expect(await checkTaskCutover(state, '7', stage.directory)).toMatchObject({
      ready: false,
      ingress: 1,
      blockers: ['pending-ingress']
    });
    expect(await checkTaskCutover(state, '7', stage.directory, 0)).toMatchObject({
      ready: false, parked: true, handoff: { ticket, generation: 1 }, blockers: ['pending-ingress']
    });
    await inbox.close();
    await board.close();
    store.close();
    store = new Store(path, 'test');
    board = new BoardService({ store, forum: '7', flush: () => {} });
    inbox = connect();
    board.listen(state);
    expect(JSON.parse(await boardCli(state, ['operations']))).toMatchObject({ writer: 'parked', generation: 1 });
    expect(() => releaseWriter(store.db, '7', 'another-ticket')).toThrow('ticket');
    expect(releaseWriter(store.db, '7', ticket)).toMatchObject({ generation: 2, state: 'released' });
    expect(releaseWriter(store.db, '7', ticket).generation).toBe(2);
    await expect(checkTaskCutover(state, '7', stage.directory, 0)).resolves.toMatchObject({ parked: false });
    await inbox.checkHandoff();
    expect(seen).toEqual(['101']);
    expect(board.tasks.source('90', '101')?.type).toBe('message.deleted');
    expect(board.tasks.admission().draining).toBe(true);
    expect((await checkTaskCutover(state, '7', stage.directory)).blockers).toContain('source-changed');
    const next = await stageBoardTasks(state, '7', join(root, 'stages'), 'live');
    await expect(checkTaskCutover(state, '7', next.directory, 0)).rejects.toThrow('generation');
    const again = await checkTaskCutover(state, '7', next.directory, 2);
    expect(again.handoff?.generation).toBe(3);
    expect(() => releaseWriter(store.db, '7', ticket)).toThrow('ticket');
    releaseWriter(store.db, '7', again.handoff!.ticket);
  } finally {
    await inbox.close();
    await board.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

test('cutover refuses an unsigned target, unresolved Discord copies, and changes outside the event cursor', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dx-check-'));
    const state = join(root, 'state');
  const store = new Store(join(state, 'discordex.sqlite'));
    const board = new BoardService({ store, forum: '7', flush: () => {} });
  try {
    const task = board.act('local:11+owner', 'root', {
      action: 'create',
      text: 'Anchor',
      needs: [],
      channel: '90',
      recordAfter: '100'
    });
    board.post({ actor: 'local:11+owner', request: 'note', input: {}, id: task.id, entry: { text: 'Awaiting confirmation' } });
    for (const row of store.outgoing()) store.delivered(row, 'unconfirmed-fixture-id');
    board.admission('operator', 'drain', true);
    const stage = await stageBoardTasks(state, '7', join(root, 'stages'), 'live');
    const report = await checkTaskCutover(state, '7', stage.directory, 0);
    expect(report).toMatchObject({
      ready: false,
      parked: false,
      nativeVerified: true,
      blockers: ['unverified-discussion']
    });
    expect(report.unresolved).toHaveLength(1);
    const signature = join(stage.directory, 'publication.json');
      const original = await readFile(signature, 'utf8');
    await writeFile(signature, JSON.stringify({ ...JSON.parse(original), signature: '0'.repeat(64) }));
    await expect(checkTaskCutover(state, '7', stage.directory, 0)).rejects.toThrow('audience');
    await writeFile(signature, original);
    store.setMeta('board-inbox:7:90:100', '150');
    const stale = await checkTaskCutover(state, '7', stage.directory, 0);
    expect(stale.sourceCursor).toBe(report.sourceCursor);
    expect(stale).toMatchObject({ ready: false, parked: false, nativeVerified: false, blockers: ['source-changed'] });
    expect(board.writerHandoff()).toBeUndefined();
  } finally {
    await board.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}, 15000);

test('a native change recovers into a detached registry while the parked source stays fenced', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dx-park-recover-'));
    const state = join(root, 'state');
  const store = new Store(join(state, 'discordex.sqlite'));
    const board = new BoardService({ store, forum: '7', flush: () => {} });
  let closed = false;
  try {
    board.act('local:11+owner', 'base', { action: 'create', text: 'Original', needs: [] });
    board.admission('operator', 'drain', true);
    const stage = await stageBoardTasks(state, '7', join(root, 'stages'), 'live');
    const checked = await checkTaskCutover(state, '7', stage.directory, 0);
    expect(checked.parked).toBe(true);
    const writer = join(root, 'fork');
    await cp(join(stage.directory, 'upstream'), writer, { recursive: true });
    const native = await openBoardAuthority(writer);
    try {
      const response = await native.request('local:11+owner', '/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'new-after-park',
          channel: 'tasks/7',
          text: 'Only in the native journal',
          noSync: true
        })
      });
      expect(response.ok).toBe(true);
    } finally {
      await native.close();
    }
    await board.close();
    store.close();
    closed = true;
    const result = await recoverBoardTasks({ backup: state, stage: stage.directory, changed: writer, output: join(root, 'recover') });
    expect((await recoverBoardTasks({ backup: state, stage: stage.directory, changed: writer, output: join(root, 'recover') })).reused).toBe(true);
    const detached = new Store(join(result.directory, 'discordex.sqlite'));
      const restored = new BoardService({ store: detached, forum: '7', flush: () => {} });
    try {
      expect(restored.tasks.list().map((t) => t.text)).toContain('Only in the native journal');
      expect(restored.writerHandoff()?.state).toBe('released');
      expect(
        restored.act('local:11+owner', 'after', { action: 'create', text: 'Writable restored ledger', needs: [] }).state
      ).toBe('ready');
    } finally {
      await restored.close();
      detached.close();
    }
    const original = new Store(join(state, 'discordex.sqlite'));
      const old = new BoardService({ store: original, forum: '7', flush: () => {} });
    try {
      expect(old.writerHandoff()).toEqual(checked.handoff!);
      expect(old.tasks.list()).toHaveLength(1);
      expect(() =>
        old.act('local:11+owner', 'forbidden', { action: 'create', text: 'Stale writer', needs: [] })
      ).toThrow('parked');
    } finally {
      await old.close();
      original.close();
    }
  } finally {
    if (!closed) {
      await board.close();
      store.close();
    }
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test('a source change committed while the native stage is being read prevents the CLI from parking the source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dx-check-overlap-'));
    const state = join(root, 'state');
    const scratch = join(root, 'scratch');
  const store = new Store(join(state, 'discordex.sqlite'));
    const board = new BoardService({ store, forum: '70000000000000000', flush: () => {} });
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    for (let n = 0; n < 16; n++)
      {board.act('local:11+owner', 'r-' + n, { action: 'create', text: 'Work ' + n, needs: [] });}
    board.admission('operator', 'drain', true);
    const staged = await stageBoardTasks(state, '70000000000000000', join(root, 'stages'), 'live');
    const config = join(root, 'config.json');
    await writeFile(
      config,
      JSON.stringify({
        guildId: '30000000000000000',
        channelId: '40000000000000000',
        sessionForumId: '70000000000000000',
        boardForumId: '70000000000000000',
        allowedUserIds: ['80000000000000000'],
        approverUserIds: ['80000000000000000'],
        stateDir: state
      })
    );
    await mkdir(scratch);
    const processCheck = Bun.spawn(
      [process.execPath, join(import.meta.dir, '../src/cli.ts'), 'board', 'park-source', staged.directory, '0'],
      {
        env: { ...process.env, DISCORDEX_CONFIG: config, TMPDIR: scratch },
        stdout: 'pipe',
        stderr: 'pipe'
      }
    );
    child = processCheck;
    const deadline = Date.now() + 12000;
    let verification = false;
    while (!verification && processCheck.exitCode === null && Date.now() < deadline) {
      const cutovers = (await readdir(scratch)).filter((p) => p.startsWith('discordex-cutover-'));
      for (const p of cutovers) {
        const entries = await readdir(join(scratch, p)).catch((): string[] => []);
        verification = entries.some((item) => item.startsWith('verification-'));
      }
      if (!verification) await Bun.sleep(5);
    }
    expect(verification).toBeTruthy();
    store.setMeta('board-inbox:70000000000000000:90:100', '125');
    const [code, out, err] = await Promise.all([
      processCheck.exited,
      new Response(processCheck.stdout).text(),
      new Response(processCheck.stderr).text()
    ]);
    expect(err).toBe('');
    expect(code).toBe(2);
    const report = JSON.parse(out);
    expect(report).toMatchObject({ ready: false, parked: false, nativeVerified: true });
    expect(report.blockers).toContain('source-changed');
    expect(board.writerHandoff()).toBeUndefined();
  } finally {
    if (child && child.exitCode === null) {
      child.kill();
      await child.exited;
    }
    await board.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test('managed owner controls use stable IDs, reconcile a lost reply and preserve the source fence through rollback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dx-managed-'));
    const state = join(root, 'state');
  const path = join(state, 'discordex.sqlite');
  let store = new Store(path);
    let board = new BoardService({ store, forum: '7', flush: () => {} });
    const life = { closed: false };
  const open = () => {
    store = new Store(path);
    board = new BoardService({ store, forum: '7', flush: () => {} });
    board.listen(state);
    life.closed = false;
  };
  const close = async () => {
    await board.close();
    store.close();
    life.closed = true;
  };
  const run = boardCommands(state);
  try {
    board.listen(state);
    const task = await run('create', 'Owner task', '--request-id', 'original');
    const discordTask = board.act('discord:8', 'post', {
      action: 'create',
      text: 'Linked task',
      needs: [],
      channel: '90',
      recordAfter: '100'
    });
    for (const row of store.outgoing()) store.delivered(row, '101');
    await run('claim', task.id);
    await run('release', task.id, '1');
    await run('claim', task.id);
    await run('fail', task.id, '2', 'Needs another try');
    await run('drain');
    const stage = await stageBoardTasks(state, '7', join(root, 'stages'), 'live');
    const parked = (await checkTaskCutover(state, '7', stage.directory, 0)).handoff!;
    await expect(activateTaskWriter(state, '7', stage.directory, 'wrong')).rejects.toThrow('ticket');
    const [activated, raced] = await Promise.all([
      activateTaskWriter(state, '7', stage.directory, parked.ticket),
      activateTaskWriter(state, '7', stage.directory, parked.ticket)
    ]);
    expect(activated).toEqual(raced);
    expect(await readdir(join(state, 'board', 'task-writers', '7'))).toEqual([activated.directory!]);
    expect(activated).toMatchObject({ state: 'native', generation: 2 });
    expect((await checkTaskCutover(state, '7', stage.directory)).blockers).toContain('writer-transferred');
    await expect(stageBoardTasks(state, '7', join(root, 'stages'), 'live')).rejects.toThrow('transferred');
    expect(await activateTaskWriter(state, '7', stage.directory, parked.ticket)).toEqual(activated);
    expect(() => releaseWriter(store.db, '7', parked.ticket)).toThrow('transferred');
    expect((await run('show', task.id)).epoch).toBe(2);
    await expect(run('reopen', task.id, '--profile', 'outsider')).rejects.toThrow('creator');
    expect((await run('list')).some((t: { id: string }) => t.id === task.id)).toBe(true);
    const reopen = await run('reopen', task.id, '--request-id', 'once');
    expect(reopen).toMatchObject({ id: task.id, state: 'ready', epoch: 2 });
    expect(board.tasks.get(task.id).state).toBe('failed');
    expect(await run('reopen', task.id, '--request-id', 'once')).toEqual(reopen);

    // Fail between the native commit and the Discordex receipt. Restart with the same on-disk state.
    store.db.exec(
      "CREATE TRIGGER drop_ack BEFORE UPDATE OF response ON board_managed_requests BEGIN SELECT RAISE(ABORT,'dropped reply'); END"
    );
    await expect(run('cancel', task.id, 'Retired', '--request-id', 'done')).rejects.toThrow('dropped reply');
    store.db.exec('DROP TRIGGER drop_ack');
    await close();
    open();
    const canceled = await run('cancel', task.id, 'Retired', '--request-id', 'done');
    expect(canceled).toMatchObject({ id: task.id, state: 'canceled', reason: 'Retired' });
    expect(await run('show', task.id)).toEqual(canceled);
    await expect(run('cancel', task.id, 'Changed', '--request-id', 'done')).rejects.toThrow('another action');
    expect(await run('reopen', task.id, '--request-id', 'once')).toEqual(reopen);
    const command = {
      action: 'cancel' as const,
      id: discordTask.id,
      expectedEpoch: 0,
      expectedState: 'ready',
      reason: 'Withdrawn'
    };
    await expect(board.ownerControl('discord:8', 'stale', { ...command, expectedState: 'failed' })).rejects.toThrow(
      'out of date'
    );
    const adapterSettings: Partial<Config> = { guildId: '3', boardForumId: '7', channelId: '4', allowedUserIds: ['8', '9'] };
    const adapter = new DiscordAdapter(adapterSettings as Config, store);
    const edits: string[] = [];
      const replies: string[] = [];
    const control = {
      id: 'interaction',
      guildId: '3',
      channelId: '90',
      channel: { id: '90', isThread: () => true, parentId: '7' },
      user: { id: '8' },
      isChatInputCommand: () => false,
      isButton: () => false,
      isModalSubmit: () => true,
      isFromMessage: () => true,
      customId: 'dx:board:cancel:' + discordTask.id + ':0:ready',
      fields: { getTextInputValue: () => command.reason },
      deferUpdate: async () => {},
      followUp: async (message: { content: string }) => {
        replies.push(message.content);
      },
      reply: async (message: { content: string }) => {
        replies.push(message.content);
      }
    };
    const interact = (input: typeof control | Omit<typeof control, 'user'> & { user: { id: string } }) =>
      adapter['interact'](input as unknown as Interaction);
    try {
      adapter['board'] = board;
      adapter.edit = async (channel, message, payload) => {
        expect([channel, payload.boardTask?.forum]).toEqual(['90', '7']);
        expect(JSON.stringify(payload)).toContain('Withdrawn');
        edits.push(message);
        if (edits.length === 1) throw new Error('connection lost');
        return {};
      };
      await interact({ ...control, channelId: '91' });
      await interact({ ...control, user: { id: '9' } });
      expect(replies).toEqual(['This control belongs to another task', 'Only the task creator can cancel it']);
      await interact(control);
      expect(replies.at(-1)).toContain('queued for retry');
      expect((await run('operations')).managed).toEqual({ requests: 0, pendingCards: 1, retryingCards: 1 });
      store.db.exec('UPDATE board_managed_views SET retry_at=0');
      await adapter.deliverNativeCards();
      await interact(control);
      expect(edits).toEqual(['101', '101']);
      expect((await run('operations')).managed.pendingCards).toBe(0);
    } finally {
      adapter['board'] = undefined;
      await adapter.close();
    }
    const nativeDb = join(state, 'board', 'task-writers', '7', activated.directory!, 'upstream', 'local.db');
    const savedDb = await readFile(nativeDb);
    try {
      await writeFile(nativeDb, await readFile(join(stage.directory, 'upstream', 'local.db')));
      await expect(run('show', task.id)).rejects.toThrow('verified checkpoint');
    } finally {
      await writeFile(nativeDb, savedDb);
    }
    expect(() => board.post({ actor: 'discord:8', request: 'stale source', input: {}, id: task.id, entry: { text: 'legacy write' } })).toThrow('parked');
    store.enqueue('session-status', 'other-channel', { content: 'Unrelated session' });

    const sealed = await run('seal-native', parked.ticket);
    expect(sealed).toMatchObject({ state: 'sealed', generation: 3 });
    expect(await run('seal-native', parked.ticket)).toEqual(sealed);
    await expect(run('show', task.id)).rejects.toThrow('sealed');
    await close();
    await expect(
      recoverBoardTasks({ backup: state, stage: sealed.stage, changed: join(stage.directory, 'upstream'), output: join(root, 'recovery') })
    ).rejects.toThrow('transferred');
    const recovered = await recoverBoardTasks({ backup: state, stage: sealed.stage, changed: sealed.writer, output: join(root, 'recovery') });
    const restoredStore = new Store(join(recovered.directory, 'discordex.sqlite'));
    const restored = new BoardService({ store: restoredStore, forum: '7', flush: () => {} });
    try {
      restored.listen(recovered.directory);
      expect(restored.tasks.get(task.id).state).toBe('canceled');
      expect(restored.tasks.get(discordTask.id).state).toBe('canceled');
      expect(restoredStore.outgoing().some((row) => row.key === 'session-status')).toBe(true);
      expect(JSON.parse(await boardCli(recovered.directory, ['reopen', task.id, '--request-id', 'once']))).toEqual(
        reopen
      );
      const lifecycle = restored.tasks.events(0, task.id);
      expect(lifecycle.filter((e) => e.type === 'task.canceled')).toHaveLength(1);
      expect(lifecycle.filter((e) => e.type === 'task.reopened')).toHaveLength(1);
    } finally {
      await restored.close();
      restoredStore.close();
    }
  } finally {
    if (!life.closed) await close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

test('native workers retain their epochs and receipts across restart, expiry, dependency release and detached recovery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dx-managed-leases-'));
    const state = join(root, 'state');
    const path = join(state, 'discordex.sqlite');
  let store = new Store(path);
    let board = new BoardService({ store, forum: '7', flush: () => {} });
    let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await board.close();
      store.close();
    }
  };
  const restart = async () => {
    await close();
    store = new Store(path);
    board = new BoardService({ store, forum: '7', flush: () => {} });
    board.listen(state);
    closed = false;
  };
  const run = boardCommands(state);
  const now = Date.now;
  try {
    board.listen(state);
    const t = await run('create', 'Implement');
      const owner = t.owner;
    const dependency = board.act(owner, 'dependent', {
      action: 'create',
      text: 'Publish',
      labels: { lane: 'publish' },
      needs: [t.id],
      channel: '90',
      recordAfter: '10'
    });
    const unrelated = await run('create', 'Unrelated');
    const untouched = board.act(owner, 'same-source-payload', {
      action: 'create',
      text: 'Keep its original controls',
      channel: '93',
      needs: []
    });
    for (const row of store.outgoing()) store.delivered(row, row.channel === '93' ? '102' : '101');
    // Leave legacy epoch 1 on a ready task. Native staging starts it at epoch 0.
    await run('claim', t.id);
    await run('release', t.id, '1');
    await run('drain');
    const stage = await stageBoardTasks(state, '7', join(root, 'stages'), 'live');
    const parked = (await checkTaskCutover(state, '7', stage.directory, 0)).handoff!;
    await activateTaskWriter(state, '7', stage.directory, parked.ticket);
    await expect(run('claim', t.id)).rejects.toThrow('draining');
    const resumed = await run('resume', '1', '--request-id', 'open');
    expect(resumed.status).toMatchObject({ draining: false, revision: 2 });
    await expect(run('claim', dependency.id)).rejects.toThrow('waiting');
    const race = await Promise.allSettled(
      ['one', 'two'].map((actor) => run('claim', t.id, '--profile', actor, '--request-id', 'take'))
    );
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const winner = race[0]!.status === 'fulfilled' ? 'one' : 'two';
      const loser = winner === 'one' ? 'two' : 'one';
    const claim = await run('claim', t.id, '--profile', winner, '--request-id', 'take');
    expect(claim).toMatchObject({ epoch: 2, state: 'claimed', holder: 'local:' + process.getuid!() + '+' + winner });
    const initialHistory = await run('history', t.id);
    const claimEntry = initialHistory.at(-1);
    expect(claimEntry).toMatchObject({ type: 'task.claimed', epoch: 2, actor: claim.holder });
    expect(claimEntry).not.toHaveProperty('proof');
    const otherBoard = new TaskBoard(store, '88', () => {});
    const otherTask = otherBoard.execute(owner, 'elsewhere', { action: 'create', text: 'Other forum work', needs: [] });
    expect(otherTask.cursor).toBeGreaterThan(claimEntry.seq);
    await expect(run('complete', t.id, '2', 'wrong', '--profile', loser)).rejects.toThrow('no longer yours');
    await restart();
    expect(await run('show', t.id)).toEqual(claim);
    expect(await run('history', t.id)).toEqual(initialHistory);
    const nextEntry = run('wait', String(claimEntry.seq), t.id);
    const renewed = await run('renew', t.id, '2', '--profile', winner, '--request-id', 'extend');
    const [renewal] = await nextEntry;
    expect(renewal).toMatchObject({ type: 'task.renewed', actor: claim.holder, until: renewed.until });
    expect(renewal.seq).toBeGreaterThan(otherTask.cursor);
    expect(renewed.until).toBeGreaterThan(claim.until);
    expect(await run('renew', t.id, '2', '--profile', winner, '--request-id', 'extend')).toEqual(renewed);
    expect((await run('operations')).activeClaims).toBe(1);
    await run('drain', '2');
    await expect(run('seal-native', parked.ticket)).rejects.toThrow('outstanding claims');
    // Both the native clock and Discordex see the advanced wall time. The task and journal stay on disk.
    Date.now = () => renewed.until + 5;
    store.db.exec(
      "CREATE TRIGGER lose_expiry BEFORE UPDATE OF response ON board_managed_requests WHEN json_extract(NEW.command,'$.action')='expire' BEGIN SELECT RAISE(ABORT,'lost expiry ack'); END"
    );
    await expect(run('show', t.id)).rejects.toThrow('lost expiry ack');
    store.db.exec('DROP TRIGGER lose_expiry');
    await restart();
    // The cold timer reconciles its missing receipt with no client polling the Board API.
    const idleDeadline = performance.now() + 4000;
    while (!store.db.query('SELECT 1 FROM board_managed_alarms WHERE digest IS NOT NULL').get()) {
      if (performance.now() > idleDeadline) throw new Error('The idle lease timer did not recover.');
      await Bun.sleep(10);
    }
    expect(await run('show', t.id)).toMatchObject({ state: 'ready', epoch: 2, holder: null });
    expect((await run('operations')).drained).toBe(true);
    await expect(run('renew', t.id, '2', '--profile', winner)).rejects.toThrow('no longer yours');
    Date.now = now;
    await run('resume');
    const after = await run('claim', t.id, '--profile', loser);
    expect(after.epoch).toBe(3);
    const before = await run('fail', t.id, '3', 'retry', '--profile', loser);
    expect(before.state).toBe('failed');
    await run('reopen', t.id);
    await run('claim', t.id, '--profile', loser);
    // A dependent becomes ready in the same native append. Neither card can be lost when the host response fails.
    store.db.exec(
      "CREATE TRIGGER lose_done BEFORE UPDATE OF response ON board_managed_requests WHEN json_extract(NEW.command,'$.action')='complete' BEGIN SELECT RAISE(ABORT,'lost completion ack'); END"
    );
    await expect(run('complete', t.id, '4', 'verified', '--profile', loser, '--request-id', 'finish')).rejects.toThrow(
      'lost completion ack'
    );
    store.db.exec('DROP TRIGGER lose_done');
    await restart();
    const waiting = run(
      'claim',
      '--ready',
      '--from',
      owner,
      '--label',
      'lane=publish',
      '--wait-seconds',
      '5',
      '--profile',
      'publisher',
      '--request-id',
      'pick'
    );
    const completed = await run('complete', t.id, '4', 'verified', '--profile', loser, '--request-id', 'finish');
    expect(completed).toMatchObject({ state: 'completed', epoch: 4, holder: after.holder, result: 'verified' });
    const picked = await waiting;
    expect(picked).toMatchObject({ id: dependency.id, state: 'claimed', epoch: 1, needs: [t.id] });
    expect(
      await run(
        'claim',
        '--ready',
        '--from',
        owner,
        '--label',
        'lane=publish',
        '--profile',
        'publisher',
        '--request-id',
        'pick'
      )
    ).toEqual(picked);
    await run('release', dependency.id, '1', '--profile', 'publisher');
    expect((await run('list', '--state', 'ready', '--label', 'lane=publish')).map((v: { id: string }) => v.id)).toEqual(
      [dependency.id]
    );
    const edits: string[] = [];
    await board.deliverNativeCards(async (task, id) => {
      edits.push(task.state + ' ' + id);
    });
    while (
      await board.deliverNativeCards(async (task, id) => {
        edits.push(task.state + ' ' + id);
      })
    ) {}
    expect(edits.toSorted()).toEqual(['ready 101', 'ready 102']);
    expect(board.tasks.get(t.id).state).toBe('ready');
    expect(board.tasks.get(dependency.id).state).toBe('waiting');
    const lease = await run('claim', unrelated.id);
    expect((await run('release', unrelated.id, String(lease.epoch))).state).toBe('ready');
    const history = await run('history', unrelated.id);
    const release = history.at(-1);
    expect(release).toMatchObject({ type: 'task.released', actor: lease.holder });
    await close();
    // Older transfers have accepted lifecycle receipts without a corresponding history entry.
    const legacy = new Database(path);
    try {
      expect(legacy.query('DELETE FROM board_events WHERE seq=? AND root=?').run(release.seq, unrelated.id).changes).toBe(1);
    } finally {
      legacy.close();
    }
    await restart();
    expect(await run('history', unrelated.id)).toEqual([...history.slice(0, -1), { ...release, seq: expect.any(Number) }]);
    const beforeRollback = await run('history', t.id);
    const dependentHistory = await run('history', dependency.id);
    expect(dependentHistory.filter((e: Entry) => e.type === 'task.ready')).toMatchObject([{ actor: 'board' }]);
    expect(beforeRollback.at(-1)).toMatchObject({ type: 'task.completed', result: 'verified', actor: after.holder });
    const forumPage = await run('wait', String(claimEntry.seq));
    expect(forumPage.some((e: Entry) => e.root === otherTask.id)).toBe(false);
    expect(
      forumPage.every(
        (e: Entry) =>
          e.nativeEvent === undefined &&
          e.nativePosition === undefined &&
          e.token === undefined &&
          e.proof === undefined
      )
    ).toBe(true);
    await run('drain');
    const sealed = await run('seal-native', parked.ticket);
    await close();
    const corrupt = join(root, 'bad-clock');
    await cp(sealed.writer, corrupt, { recursive: true });
    const corruptDb = new Database(join(corrupt, 'local.db'));
    corruptDb.exec("UPDATE a2_events SET created_at=created_at+1 WHERE event_type='lease.due'");
    corruptDb.close();
    await expect(recoverBoardTasks({ backup: state, stage: sealed.stage, changed: corrupt, output: join(root, 'recover') })).rejects.toThrow('lease clock');
    const damagedHistory = join(root, 'bad-history');
    await cp(state, damagedHistory, { recursive: true });
    const damagedRegistry = new Database(join(damagedHistory, 'discordex.sqlite'));
    expect(
      damagedRegistry
        .query(
          "UPDATE board_events SET fact=json_set(fact,'$.result','changed after read') WHERE forum LIKE 'native-history:%' AND root=? AND json_extract(fact,'$.type')='task.completed'"
        )
        .run(t.id).changes
    ).toBe(1);
    damagedRegistry.close();
    await expect(recoverBoardTasks({ backup: damagedHistory, stage: sealed.stage, changed: sealed.writer, output: join(root, 'recover') })).rejects.toThrow(
      'previously delivered cursor'
    );
    const recovered = await recoverBoardTasks({ backup: state, stage: sealed.stage, changed: sealed.writer, output: join(root, 'recover') });
    store = new Store(join(recovered.directory, 'discordex.sqlite'));
    board = new BoardService({ store, forum: '7', flush: () => {} });
    closed = false;
    board.listen(recovered.directory);
    expect(board.tasks.events(0, t.id)).toEqual(beforeRollback);
    expect(board.tasks.events(0, dependency.id)).toEqual(dependentHistory);
    expect(board.tasks.events(claimEntry.seq, t.id)[0]).toEqual(renewal);
    expect(new TaskBoard(store, '88', () => {}).get(otherTask.id)).toEqual(otherTask);
    expect(board.tasks.get(t.id)).toMatchObject({ state: 'completed', holder: after.holder, epoch: 4 });
    expect(board.tasks.get(dependency.id).state).toBe('ready');
    expect(board.tasks.events(0, t.id).filter((e) => e.type === 'task.expired')).toHaveLength(1);
    expect(board.tasks.events(0, t.id).filter((e) => e.type === 'task.completed')).toHaveLength(1);
    expect(
      JSON.parse(
        await boardCli(recovered.directory, [
          'complete',
          t.id,
          '4',
          'verified',
          '--profile',
          loser,
          '--request-id',
          'finish'
        ])
      )
    ).toEqual(completed);
    expect(
      JSON.parse(
        await boardCli(recovered.directory, [
          'claim',
          '--ready',
          '--from',
          owner,
          '--label',
          'lane=publish',
          '--profile',
          'publisher',
          '--request-id',
          'pick'
        ])
      )
    ).toEqual(picked);
    expect(board.tasks.admission().revision).toBe(5);
    expect(store.outgoing().find((row) => row.key === 'board:7:' + untouched.id + ':93')?.message).toBe('102');
  } finally {
    Date.now = now;
    await close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

test('managed workers recheck the assigned Discord audience on queue selection, renewal, monitoring and receipt replay', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dx-managed-audience-'));
    const state = join(dir, 'state');
    const store = new Store(join(state, 'discordex.sqlite'));
  const allowed = new Set(['90', '92']);
  const board = new BoardService({
    store,
    forum: '7',
    flush: () => {},
    config: undefined,
    discordAccess: async (member, channel) => member === '888888888888888888' && allowed.has(channel)
  });
  const run = boardCommands(state);
  try {
    board.listen(state);
    const path = join(dir, 'agent.key');
      const other = join(dir, 'other.key');
    const { agent } = await run('pair', '888888888888888888', 'worker', '--credential-file', path);
    await run('pair', '888888888888888888', 'worker', '--credential-file', other);
    const assigned = (channel: string) => {
      const t = board.act('discord:888888888888888888', 'root' + channel, {
        action: 'create',
        text: 'Work ' + channel,
        labels: { lane: 'test' },
        channel,
        recordAfter: '10',
        needs: []
      });
      return board.act('discord:888888888888888888', 'assign' + channel, {
        action: 'assign',
        id: t.id,
        assignee: 'agent:' + agent
      });
    };
    const hidden = assigned('91');
      const visible = assigned('90');
      const second = assigned('92');
    for (const row of store.outgoing()) store.delivered(row, '110');
    await run('drain');
    const stage = await stageBoardTasks(state, '7', join(dir, 'stages'), 'live');
    const park = (await checkTaskCutover(state, '7', stage.directory, 0)).handoff!;
    await activateTaskWriter(state, '7', stage.directory, park.ticket);
    await run('resume');
    const mine = (...args: string[]) => run(...args, '--credential-file', path);
    await expect(run('claim', visible.id, '--credential-file', other)).rejects.toThrow('unavailable');
    await expect(mine('show', hidden.id)).rejects.toThrow('unavailable');
    await expect(mine('history', hidden.id)).rejects.toThrow('unavailable');
    const take = await mine('claim', '--ready', '--label', 'lane=test', '--request-id', 'pick');
    expect(take).toMatchObject({ id: visible.id, holder: 'agent:' + agent });
    expect(await mine('renew', visible.id, '1')).toMatchObject({ id: visible.id, holder: take.holder });
    allowed.delete('90');
    await expect(mine('history', visible.id)).rejects.toThrow('unavailable');
    await expect(mine('claim', '--ready', '--label', 'lane=test', '--request-id', 'pick')).rejects.toThrow(
      'unavailable'
    );
    await expect(mine('complete', visible.id, '1')).rejects.toThrow('unavailable');
    await expect(mine('watch-lease', visible.id, '1')).rejects.toThrow('unavailable');
    allowed.add('90');
    const tail = (await mine('history', visible.id)).at(-1);
    expect(tail.type).toBe('task.renewed');
    // Observe the read crossing a lease settlement. The same worker still owns the assignment in the same post.
    const entered = Promise.withResolvers<void>(); const resume = Promise.withResolvers<void>();
    const history = board.history.bind(board);
    board.history = async (...args) => {
      if (args[0] === tail.seq && args[1] === visible.id) {
        entered.resolve();
        await resume.promise;
      }
      return history(...args);
    };
    const change = mine('wait', String(tail.seq), visible.id);
    await entered.promise;
    try { await mine('complete', visible.id, '1', 'done'); }
    finally { resume.resolve(); }
    expect(await change).toMatchObject([{ type: 'task.completed', actor: take.holder, result: 'done' }]);
    expect(
      await runBoardWorker(state, [
        '--ready',
        '--label',
        'lane=test',
        '--credential-file',
        path,
        '--result',
        'exited',
        '--',
        process.execPath,
        '-e',
        'process.exit(process.env.BOARD_TASK===process.argv[1]?0:1)',
        second.id
      ])
    ).toBe(0);
    expect(await mine('show', second.id)).toMatchObject({ state: 'completed', result: 'exited', holder: take.holder });
    expect(board.tasks.get(second.id).state).toBe('ready');
    await run('drain');
    const sealed = await run('seal-native', park.ticket);
    const recovered = await recoverBoardTasks({ backup: state, stage: sealed.stage, changed: sealed.writer, output: join(dir, 'rollback') });
    const cold = new Store(join(recovered.directory, 'discordex.sqlite'));
      const restored = new BoardService({ store: cold, forum: '7', flush: () => {} });
    try {
      expect(restored.tasks.get(second.id)).toMatchObject({ state: 'completed', holder: 'agent:' + agent });
    } finally {
      await restored.close();
      cold.close();
    }
  } finally {
    await board.close();
    store.close();
    await rm(dir, { force: true, recursive: true });
  }
}, 30000);

test('lease alarms reconstructed after an interrupted native arm match the published local scheduler envelope', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dx-native-clock-'));
    const captured: unknown[] = [];
  const native = await openBoardAuthority(dir, {
    canAct: async () => true,
    enqueueTask(task) {
      if (task.contract !== 'board-leases') return false;
      captured.push(task);
      return true;
    }
  });
  const post = async (path: string, body: object) => {
    const r = await native.request('local:0+owner', path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    expect(r.ok).toBe(true);
    return r.json();
  };
  try {
    const { task } = await post('/tasks', { channel: 'tasks/7', text: 'Clock', noSync: true });
    const { claim } = await post('/tasks/' + task.id + '/claim', { lease: 30 });
    const renewed = await post('/tasks/' + task.id + '/renew', { epoch: claim.epoch, token: claim.token, lease: 60 });
    expect(captured).toEqual(
      [claim.until, renewed.until].map((until) =>
        leaseTimer({
          action: 'expire',
          id: 'local-task',
          native: Number(task.id),
          epoch: claim.epoch,
          at: Date.parse(until)
        })
      )
    );
  } finally {
    await native.close();
    await rm(dir, { force: true, recursive: true });
  }
});

test('a waiting native runner wakes on final prerequisite completion and stops its real child on owner cancellation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dx-idle-worker-'));
    const state = join(dir, 'state');
  const store = new Store(join(state, 'discordex.sqlite'));
    const board = new BoardService({ store, forum: '7', flush: () => {} });
  const run = boardCommands(state);
  const marker = join(dir, 'child.pid');
  let child: Promise<number> | undefined; let childTask: string | undefined;
  try {
    board.listen(state);
    const prerequisite = await run('create', 'Dependency');
    const task = await run('create', 'Stop the worker', prerequisite.id, '--for', 'recipient', '--label', 'lane=idle');
    await run('drain');
    const stage = await stageBoardTasks(state, '7', join(dir, 'stages'), 'live');
    const park = (await checkTaskCutover(state, '7', stage.directory, 0)).handoff!;
    await activateTaskWriter(state, '7', stage.directory, park.ticket);
    await run('resume');
    childTask = task.id;
    child = runBoardWorker(state, [
      '--ready',
      '--profile',
      'recipient',
      '--wait-seconds',
      '10',
      '--label',
      'lane=idle',
      '--',
      process.execPath,
      '-e',
      'await Bun.write(process.argv[1],String(process.pid));await Bun.sleep(20000)',
      marker
    ]);
    void child.catch(() => {});
    const taken = await run('claim', prerequisite.id);
    await run('complete', prerequisite.id, String(taken.epoch), 'done');
    const deadline = performance.now() + 4000;
    let pid = 0;
    while (!pid) {
      if (performance.now() > deadline) throw new Error('The waiting worker did not start');
      pid = Number(await readFile(marker, 'utf8').catch(() => ''));
      if (!pid) await Bun.sleep(10);
    }
    await run('cancel', task.id, 'Operator canceled');
    await expect(child).rejects.toThrow('Worker lost its claim');
    expect(() => process.kill(pid, 0)).toThrow('ESRCH');
    await run('drain');
    const sealed = await run('seal-native', park.ticket);
    const back = await recoverBoardTasks({ backup: state, stage: sealed.stage, changed: sealed.writer, output: join(dir, 'recover') });
    const cold = new Store(join(back.directory, 'discordex.sqlite'));
      const restored = new BoardService({ store: cold, forum: '7', flush: () => {} });
    try {
      expect(restored.tasks.get(task.id)).toMatchObject({
        state: 'canceled',
        assignee: 'local:' + process.getuid!() + '+recipient'
      });
    } finally {
      await restored.close();
      cold.close();
    }
  } finally {
    if (child && childTask) await run('cancel', childTask, 'Cleanup').catch(() => {});
    await child?.catch(() => {});
    await board.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

test('mobile history pages the current post and rechecks its audience on each native page', async () => {
  const { fixture, alice, bob } = await import('./board-navigation-fixture.js');
  const f = fixture();
  const mobile = (post: string, token?: string) => f.mobile('', '', { token, member: bob, channel: post, command: 'history' });
  try {
    const task = f.root('Review work', '90');
    const privateEntry = f.post(task.id, { text: 'Earlier private discussion' });
    f.board.tasks.unlink('90');
    f.board.act('discord:' + alice, 'relink', { action: 'link', id: task.id, channel: '91', recordAfter: '101' });
    for (let i = 1; i <= 105; i++) f.post(task.id, { text: 'Visible update ' + i });
    const first = await mobile('91');
    expect(first.flags).toBe(64);
    expect(first.content).toContain('Visible update 105');
    const next = button(first, 'Older');
    expect(next?.length).toBeLessThanOrEqual(100);
    const older = await mobile('91', next);
    expect(older.content).toContain('Visible update 97');
    expect(older.content).not.toContain('Visible update 98');
    expect((await mobile('91', button(older, 'Latest'))).content).toBe(first.content);
    const host = await f.run('history', task.id);
    expect(host).toHaveLength(100);
    expect(host.some((e: Entry) => e.text === 'Earlier private discussion')).toBe(true);
    const rest = await f.run('history', task.id, String(host.at(-1).seq));
    expect(rest.at(-1).text).toBe('Visible update 105');
    const oldest = await f.board.postHistory({
      member: bob,
      channel: '91',
      id: task.id,
      boundary: '101',
      before: f.board.tasks.discussionBoundary(f.board.tasks.get(task.id)) + 1
    });
    expect(JSON.stringify(oldest.entries)).not.toContain('Earlier private discussion');
    const inspect = (seq: number) => f.mobile(String(seq), '', { member: bob, channel: '91', command: 'history' });
    expect((await inspect(privateEntry)).content).toBe('That entry is unavailable in this task post.');
    const source = { channel: '91', message: '9901' };
    const original = 'Original version\n' + 'unchanged characters '.repeat(115);
    const posted = f.post(task.id, { text: original, source });
    const edited = f.post(task.id, { text: 'Corrected version', source: { ...source, editedAt: 12345 } });
    f.board.tasks.removeMessage(source.channel, source.message);
    const full = await inspect(posted);
    expect(full.files![0]!.attachment.toString()).toBe(original);
    expect((await inspect(edited)).content).toContain('Corrected version');
    expect((await mobile('91')).content).toContain('deleted');
    expect((await mobile('90', next)).content).toContain('current task post');
    f.board.tasks.unlink('91');
    f.board.act('discord:' + alice, 'same-post-new-adoption', {
      action: 'link',
      id: task.id,
      channel: '91',
      recordAfter: '777'
    });
    expect((await mobile('91', next)).content).toContain('current task post');
  } finally {
    await f.close();
  }

  const native = fixture();
  const stages = await mkdtemp(join(tmpdir(), 'dx-history-stage-'));
  try {
    const task = native.root('Native page', '95');
    for (const row of native.store.outgoing()) native.store.delivered(row, '201');
    await native.run('drain');
    const stage = await stageBoardTasks(native.dir, '7', stages, 'live');
    const park = (await checkTaskCutover(native.dir, '7', stage.directory, 0)).handoff!;
    await activateTaskWriter(native.dir, '7', stage.directory, park.ticket);
    await native.run('resume');
    const lease = await native.run('claim', task.id, '--profile', 'reader');
    await native.run('complete', task.id, String(lease.epoch), 'Reviewed commit', '--profile', 'reader');
    await native.restart();
    const page = await native.mobile('', '', { member: bob, channel: '95', command: 'history' });
    expect(page.flags).toBe(64);
    expect(page.content).toContain('Reviewed commit');
    expect(page.content).toContain(lease.holder);
    expect(page.allowedMentions).toEqual({ parse: [] });
    let checks = 0;
    native.access(async () => ++checks === 1);
    const denied = await native.mobile('', '', { member: bob, channel: '95', command: 'history' });
    expect(checks).toBe(2);
    expect(denied.content).toBe('This task post is unavailable.');
  } finally {
    await native.close();
    await rm(stages, { recursive: true, force: true });
  }
}, 30000);

test('native creation returns the original task and claim after a lost response and restores new dependency graphs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dx-native-create-'));
    const state = join(root, 'state');
  let dir = state;
    let store = new Store(join(dir, 'discordex.sqlite'));
    let board = new BoardService({ store, forum: '7', flush: () => {} });
  const run = boardCommands(() => dir);
  const reopen = async (next = dir) => {
    await board.close();
    store.close();
    dir = next;
    store = new Store(join(dir, 'discordex.sqlite'));
    board = new BoardService({ store, forum: '7', flush: () => {} });
    board.listen(dir);
  };
  try {
    board.listen(dir);
    const source = await run('create', 'Source prerequisite');
    await run('drain');
    const stage = await stageBoardTasks(state, '7', join(root, 'stage'), 'live');
    const park = (await checkTaskCutover(state, '7', stage.directory, 0)).handoff!;
    await activateTaskWriter(state, '7', stage.directory, park.ticket);
    const waiting = await run(
      'create',
      'Wait for source',
      source.id,
      '--label',
      'lane=work',
      '--for',
      'worker',
      '--request-id',
      'dependency'
    );
    expect(waiting).toMatchObject({
      state: 'waiting',
      needs: [source.id],
      labels: { lane: 'work' },
      assignee: 'local:' + process.getuid!() + '+worker'
    });
    const take = [
      'create',
      'Open and claim',
      '--claim',
      '--for',
      'default',
      '--label',
      'lane=atomic',
      '--request-id',
      'once'
    ];
    const profile = source.owner.split('+')[1];
    take[take.indexOf('default')] = profile;
    await expect(run(...take)).rejects.toThrow('draining');
    await run('resume');
    await expect(run('create', 'Unclaimable', waiting.id, '--claim')).rejects.toThrow('waiting');
    await expect(run('create', 'Assigned elsewhere', '--claim', '--for', 'worker')).rejects.toThrow('another actor');
    store.db.exec(
      "CREATE TRIGGER lose_create BEFORE UPDATE OF response ON board_managed_requests WHEN json_extract(NEW.command,'$.action')='create' BEGIN SELECT RAISE(ABORT,'lost create receipt'); END"
    );
    await expect(run(...take)).rejects.toThrow('lost create receipt');
    expect(store.db.query('SELECT count(*) AS n FROM board_managed_requests WHERE response IS NULL').get()).toEqual({
      n: 1
    });
    store.db.exec('DROP TRIGGER lose_create');
    await reopen();
    const [first, again] = await Promise.all([run(...take), run(...take)]);
    expect(first).toEqual(again);
    expect(first).toMatchObject({ state: 'claimed', epoch: 1, assignee: source.owner, holder: source.owner });
    await expect(run('create', 'Other text', '--request-id', 'once')).rejects.toThrow('another action');
    expect(await run('list', '--label', 'lane=atomic')).toEqual([first]);
    const dependent = await run('create', 'Final verification', first.id, waiting.id, '--label', 'lane=verify');
    await run('renew', first.id, '1');
    await run('complete', first.id, '1', 'accepted');
    expect(await run(...take)).toEqual(first);
    expect((await run('show', dependent.id)).state).toBe('waiting');
    const baseClaim = await run('claim', source.id);
    await run('complete', source.id, String(baseClaim.epoch), 'done');
    const worker = await run('claim', '--ready', '--label', 'lane=work', '--profile', 'worker');
    expect(worker.id).toBe(waiting.id);
    await run('complete', waiting.id, '1', 'ready', '--profile', 'worker');
    expect(await run('list', '--state', 'ready', '--label', 'lane=verify')).toMatchObject([{ id: dependent.id }]);
    const did = await run('create', 'After completion', first.id, '--claim', '--request-id', 'after');
    expect(did.state).toBe('claimed');
    await run('release', did.id, '1');
    const ids = [source.id, waiting.id, first.id, dependent.id, did.id];
    const views = await Promise.all(ids.map((id) => run('show', id)));
    const pages = await Promise.all(ids.map((id) => run('history', id)));
    expect(pages[2].filter((e: Entry) => e.type === 'message.posted')).toHaveLength(1);
    expect(pages[2].filter((e: Entry) => e.type === 'task.claimed')).toHaveLength(1);
    expect(() => board.tasks.get(first.id)).toThrow();
    await run('drain');
    const sealed = await run('seal-native', park.ticket);
    const recovered = await recoverBoardTasks({ backup: state, stage: sealed.stage, changed: sealed.writer, output: join(root, 'rollback') });
    await reopen(recovered.directory);
    expect(await Promise.all(ids.map((id) => run('history', id)))).toEqual(pages);
    expect(await Promise.all(ids.map((id) => run('show', id)))).toEqual(views);
    expect(await run(...take)).toEqual(first);
    const stagedAgain = await stageBoardTasks(dir, '7', join(root, 'stage-rollback'), 'live');
    expect(stagedAgain.tasks).toBe(ids.length);
  } finally {
    await board.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

test('a native Discord creation adopts its first card after a lost send and preserves the assigned post on rollback', async () => {
  const { ChannelType } = await import('discord.js');
  const dir = await mkdtemp(join(tmpdir(), 'dx-native-post-'));
    const state = join(dir, 'live');
    const member = '888888888888888888';
  const settings: Partial<Config> = { guildId: '6', boardForumId: '7', allowedUserIds: [member], stateDir: state };
  const config = settings as Config;
  const run = boardCommands(state);
  let allowed = true;
    let store = new Store(join(state, 'discordex.sqlite'));
  const start = () => {
    const board = new BoardService({
      store,
      forum: '7',
      flush: () => {},
      config: undefined,
      discordAccess: async (user, post) => allowed && user === member && post === '90'
    });
    board.listen(state);
    const adapter = new DiscordAdapter(config, store, board);
    return { board, adapter };
  };
  let { board, adapter } = start();
  const messages = new Map<string, FakeMessage>();
  const stored = (id: string) => {
    const message = messages.get(id);
    if (!message) throw new Error('No message ' + id);
    return message;
  };
  let sends = 0;
    let edits = 0;
  const forum = { type: ChannelType.GuildForum, guildId: '6', availableTags: [] };
  const thread = {
    id: '90',
    guildId: '6',
    isThread: () => true,
    parentId: '7',
    parent: forum,
    appliedTags: [],
    name: 'New forum task',
    send: async (payload: { components: unknown }) => {
      sends++;
      messages.set('200', {
        id: '200',
        author: { id: '99' },
        components: payload.components,
        attachments: new Map(),
        edit: async (update: { components: unknown }) => {
          edits++;
          stored('200').components = update.components;
          return stored('200');
        }
      });
      throw new Error('simulated acknowledgement loss');
    },
    messages: {
      fetch: async (query: { message?: string }) => (query.message ? messages.get(query.message) : messages),
      edit: async (id: string, update: { components: unknown }) => {
        edits++;
        stored(id).components = update.components;
        return stored(id);
      }
    }
  };
  const bot = { id: '99' };
  const fetchThread = async () => thread;
  const configure = () => {
    adapter.client.user = bot as unknown as ClientUser;
    adapter.client.channels.fetch = fetchThread as unknown as typeof adapter.client.channels.fetch;
  };
  try {
    configure();
    const path = join(dir, 'worker.key');
      const sibling = join(dir, 'sibling.key');
    const { agent } = await run('pair', member, 'first', '--credential-file', path);
    const replacement = await run('pair', member, 'second', '--credential-file', sibling);
    await run('create', 'Stage seed');
    await run('drain');
    const stage = await stageBoardTasks(state, '7', join(dir, 'stage'), 'live');
    const park = (await checkTaskCutover(state, '7', stage.directory, 0)).handoff!;
    await activateTaskWriter(state, '7', stage.directory, park.ticket);
    let reply = '';
    const interaction = (id: string) => ({
      id,
      guildId: '6',
      commandName: 'diswarm',
      user: { id: member },
      channelId: '90',
      channel: thread,
      isChatInputCommand: () => true,
      isButton: () => false,
      isModalSubmit: () => false,
      options: {
        getSubcommandGroup: () => 'task',
        getSubcommand: () => 'create',
        getString: (k: string) => (k === 'for' ? 'agent:' + agent : k === 'labels' ? 'lane=review' : null),
        getBoolean: () => false
      },
      deferReply: async () => {},
      editReply: async (value: string | { content: string }) => {
        reply = typeof value === 'string' ? value : value.content;
      }
    });
    const invoke = (id: string) => adapter['interact'](interaction(id) as unknown as Interaction);
    allowed = false;
    await invoke('100');
    expect(reply).toContain('unavailable');
    expect(board.inThread('90')).toBeUndefined();
    allowed = true;
    await invoke('100');
    expect(reply).toBe('Accepted');
    const task = board.inThread('90')!;
    expect(task).toMatchObject({
      channel: '90',
      recordAfter: '100',
      assignmentScope: { channel: '90', recordAfter: '100', task: task.id }
    });
    await invoke('100');
    expect(board.inThread('90')!.id).toBe(task.id);
    await invoke('101');
    expect(reply).toContain('already has a task');
    await expect(run('seal-native', park.ticket)).rejects.toThrow('Confirm the new Discord');
    allowed = false;
    await expect(adapter.deliverNativeCards()).rejects.toThrow('unavailable to its creator');
    expect(sends).toBe(0);
    allowed = true;
    store.db.exec('UPDATE board_managed_views SET retry_at=0');
    await expect(adapter.deliverNativeCards()).rejects.toThrow('acknowledgement loss');
    expect(sends).toBe(1);
    await adapter.close();
    store.close();
    store = new Store(join(state, 'discordex.sqlite'));
    ({ board, adapter } = start());
    configure();
    store.db.exec('UPDATE board_managed_views SET retry_at=0');
    await adapter.deliverNativeCards();
    expect(sends).toBe(1);
    expect(edits).toBe(1);
    await run('resume');
    const mine = (...args: string[]) => run(...args, '--credential-file', path);
    await expect(run('history', task.id, '--credential-file', sibling)).rejects.toThrow('unavailable');
    const lease = await mine('claim', '--ready', '--label', 'lane=review');
    expect(lease).toMatchObject({ id: task.id, holder: 'agent:' + agent });
    allowed = false;
    await expect(mine('complete', task.id, '1', 'done')).rejects.toThrow('unavailable');
    allowed = true;
    const pick = async (id: string, revision: number, target: string) => {
      let response = '';
      const report = async (payload: { content: string }) => {
        response = payload.content;
      };
      const select = {
        ...interaction(id),
        isChatInputCommand: () => false,
        isStringSelectMenu: () => true,
        customId: ['dx', 'assign', 'pick', task.id, task.recordAfter, revision].join(':'),
        values: [target],
        deferUpdate: async () => {},
        editReply: report,
        followUp: report,
        reply: report
      };
      await adapter['interact'](select as unknown as Interaction);
      return response;
    };
    const target = 'agent:' + replacement.agent;
    const revision = task.assignmentRevision!;
    allowed = false;
    expect(await pick('102', revision, target)).toContain('unavailable');
    allowed = true;
    store.db.exec(
      "CREATE TRIGGER lost_assignment BEFORE UPDATE OF response ON board_managed_requests WHEN json_extract(NEW.command,'$.action')='assign' BEGIN SELECT RAISE(ABORT,'lost assignment receipt'); END"
    );
    expect(await pick('102', revision, target)).toContain('lost assignment receipt');
    store.db.exec('DROP TRIGGER lost_assignment');
    await adapter.close();
    store.close();
    store = new Store(join(state, 'discordex.sqlite'));
    ({ board, adapter } = start());
    configure();
    expect(await pick('102', revision, target)).toContain('Assigned to ' + target);
    const changed = await run('show', task.id);
    expect(changed).toMatchObject({
      holder: lease.holder,
      epoch: lease.epoch,
      until: lease.until,
      leaseScope: lease.leaseScope,
      assignee: target
    });
    expect(await pick('103', revision, 'pool')).toContain('assignment changed');
    expect(await pick('104', changed.assignmentRevision, target)).toContain('Assigned to ' + target);
    const next = (...args: string[]) => run(...args, '--credential-file', sibling);
    expect((await next('show', task.id)).holder).toBe(lease.holder);
    await expect(next('renew', task.id, '1')).rejects.toThrow('no longer yours');
    expect((await mine('renew', task.id, '1')).holder).toBe(lease.holder);
    expect((await mine('release', task.id, '1')).state).toBe('ready');
    await expect(mine('history', task.id)).rejects.toThrow('unavailable');
    const second = await next('claim', '--ready', '--label', 'lane=review');
    expect(second).toMatchObject({ id: task.id, epoch: 2, holder: target });
    await next('complete', task.id, '2', 'done');
    expect((await board.postHistory({ member, channel: '90' })).entries[0]).toMatchObject({
      type: 'task.completed',
      result: 'done'
    });
    await adapter.deliverNativeCards();
    expect(JSON.stringify(stored('200').components)).toContain('done');
    const history = await next('history', task.id);
    expect(history.filter((e: Entry) => e.type === 'task.assigned' && e.assignee === target)).toHaveLength(1);
    await run('drain');
    await adapter.deliverNativeCards();
    const sealed = await run('seal-native', park.ticket);
    await adapter.close();
    store.close();
    const restored = await recoverBoardTasks({ backup: state, stage: sealed.stage, changed: sealed.writer, output: join(dir, 'restored') });
    store = new Store(join(restored.directory, 'discordex.sqlite'));
    board = new BoardService({ store, forum: '7', flush: () => {} });
    adapter = new DiscordAdapter(config, store, board);
    expect(board.inThread('90')).toMatchObject({
      id: task.id,
      assignmentScope: task.assignmentScope,
      state: 'completed'
    });
    expect(board.tasks.events(0, task.id, { currentDiscussion: true })).toEqual(history);
    expect(store.outgoing().find((row) => row.key === 'board:7:' + task.id + ':90')?.message).toBe('200');
  } finally {
    await adapter.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

test('native reassignment of staged tasks keeps the original lease principal, versions, and no-op receipts through rollback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dx-native-assignment-'));
  const state = join(root, 'state');
  let store = new Store(join(state, 'discordex.sqlite'));
    let board = new BoardService({ store, forum: '7', flush: () => {} });
  let dir = state;
  const run = boardCommands(() => dir);
  try {
    board.listen(state);
    const staged = await run('create', 'A staged pool task');
    await run('drain');
    const stage = await stageBoardTasks(state, '7', join(root, 'stage'), 'live');
    const park = (await checkTaskCutover(state, '7', stage.directory, 0)).handoff!;
    await activateTaskWriter(state, '7', stage.directory, park.ticket);
    await run('resume');
    const lease = await run('claim', staged.id);
    const request = ['assign', staged.id, staged.owner, '--version', '0', '--request-id', 'reserve'];
    const current = await run(...request);
    expect(current).toMatchObject({ holder: lease.holder, until: lease.until, epoch: 1, assignee: staged.owner });
    const noop = [
      'assign',
      staged.id,
      staged.owner,
      '--version',
      String(current.assignmentRevision),
      '--request-id',
      'unchanged'
    ];
    expect(await run(...noop)).toEqual(current);
    await run('renew', staged.id, '1');
    const replace = await run('assign', staged.id, 'reviewer', '--version', String(current.assignmentRevision));
    expect(replace.holder).toBe(staged.owner);
    await expect(run('assign', staged.id, 'reviewer', '--profile', 'stranger')).rejects.toThrow('creator');
    await expect(run('assign', staged.id, 'other', '--version', String(current.assignmentRevision))).rejects.toThrow(
      'assignment changed'
    );
    await expect(run('assign', staged.id, 'other', '--request-id', 'unchanged')).rejects.toThrow('another action');
    await run('release', staged.id, '1');
    expect((await run('claim', '--ready', '--profile', 'reviewer')).id).toBe(staged.id);
    const cleared = await run('assign', staged.id, '--pool', '--version', String(replace.assignmentRevision));
    expect(cleared.assignee).toBeUndefined();
    expect((await run('complete', staged.id, '2', 'verified', '--profile', 'reviewer')).holder).toBe(replace.assignee);
    await expect(run('assign', staged.id, '--pool', '--request-id', 'too-late')).rejects.toThrow('completed');
    const entries = await run('history', staged.id);
    expect(entries.filter((e: Entry) => e.type === 'task.assigned').map((e: Entry) => e.seq)).toEqual([
      current.assignmentRevision,
      replace.assignmentRevision,
      cleared.assignmentRevision
    ]);
    await run('drain');
    const sealed = await run('seal-native', park.ticket);
    await board.close();
    store.close();
    const restored = await recoverBoardTasks({ backup: state, stage: sealed.stage, changed: sealed.writer, output: join(root, 'restored') });
    dir = restored.directory;
    store = new Store(join(dir, 'discordex.sqlite'));
    board = new BoardService({ store, forum: '7', flush: () => {} });
    board.listen(dir);
    expect(await run('history', staged.id)).toEqual(entries);
    expect(await run(...request)).toEqual(current);
    expect(await run(...noop)).toEqual(current);
  } finally {
    await board.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

test('reselecting a plan agent in its own adopted post transfers only the Discord delegation across a restart and rollback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dx-native-scope-'));
    const state = join(root, 'state');
    const member = '888888888888888888';
  const actor = 'discord:' + member;
  let dir = state;
    let store = new Store(join(state, 'discordex.sqlite'));
  let allowed = new Set(['900', '920']);
  const open = () =>
    new BoardService({
      store,
      forum: '7',
      flush: () => {},
      config: undefined,
      discordAccess: async (user, post) => user === member && allowed.has(post)
    });
  let board = open();
  const run = boardCommands(() => dir);
  const credential = join(root, 'worker.key');
  const mine = (...args: string[]) => run(...args, '--credential-file', credential);
  try {
    board.listen(state);
    const { agent } = await run('pair', member, 'plan-worker', '--credential-file', credential);
    const parent = board.act(actor, 'parent', {
      action: 'create',
      text: 'Plan',
      needs: [],
      channel: '900',
      recordAfter: '901'
    });
    const scope = { task: parent.id, channel: '900', recordAfter: '901' };
    const draft = board.plans.preview(actor, 'plan', scope, [{ key: 'child', text: 'Verify', for: 'agent:' + agent }]);
    const child = (await board.plans.applyDraft(actor, 'plan', '900', draft.version)).tasks[0]!.id;
    const linked = board.act(actor, 'child', { action: 'link', id: child, channel: '920', recordAfter: '921' });
    expect(linked.assignmentScope).toEqual(scope);
    let message = 1000;
    for (const out of store.outgoing()) store.delivered(out, String(++message));
    await run('drain');
    const stage = await stageBoardTasks(state, '7', join(root, 'stage'), 'live');
    const park = (await checkTaskCutover(state, '7', stage.directory, 0)).handoff!;
    await activateTaskWriter(state, '7', stage.directory, park.ticket);
    await run('resume');
    const lease = await mine('claim', child);
    expect(lease.leaseScope).toEqual(scope);
    const update = {
      action: 'assign' as const,
      id: child,
      assignee: 'agent:' + agent,
      expectedRevision: linked.assignmentRevision
    };
    const confirm = () => board.ownerControl(actor, 'transfer', update);
    const result = await confirm();
    const currentScope = { task: child, channel: '920', recordAfter: '921' };
    expect(result).toMatchObject({
      leaseScope: scope,
      assignmentScope: currentScope,
      epoch: lease.epoch,
      until: lease.until
    });
    await board.close();
    store.close();
    store = new Store(join(state, 'discordex.sqlite'));
    board = open();
    board.listen(state);
    expect(await confirm()).toEqual(result);
    await mine('release', child, '1');
    allowed = new Set(['920']);
    expect((await mine('show', child)).assignmentScope).toEqual(currentScope);
    await mine('claim', child);
    await mine('complete', child, '2', 'ok');
    const entries = await run('history', child);
    const change = entries.filter((e: Entry) => e.seq === result.assignmentRevision);
    expect(change).toMatchObject([{ type: 'task.assigned', scope: currentScope }]);
    await run('drain');
    const sealed = await run('seal-native', park.ticket);
    await board.close();
    store.close();
    const saved = await recoverBoardTasks({ backup: dir, stage: sealed.stage, changed: sealed.writer, output: join(root, 'restored') });
    const tampered = join(root, 'tampered');
    await cp(dir, tampered, { recursive: true });
    const changed = new Database(join(tampered, 'discordex.sqlite'));
    try {
      changed
        .query(
          "UPDATE board_managed_requests SET response=json_set(response,'$.assignmentScope.channel','999') WHERE request='transfer'"
        )
        .run();
    } finally {
      changed.close();
    }
    await expect(recoverBoardTasks({ backup: tampered, stage: sealed.stage, changed: sealed.writer, output: join(root, 'rejected') })).rejects.toThrow(
      'original post or owner request'
    );
    dir = saved.directory;
    store = new Store(join(dir, 'discordex.sqlite'));
    board = open();
    board.listen(dir);
    expect(await run('history', child)).toEqual(entries);
    expect((await mine('show', child)).assignmentScope).toEqual(currentScope);
    expect(await confirm()).toEqual(result);
  } finally {
    await board.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

test('a native task publishes its worker evidence once, reads the real bytes, and restores its discussion and Discord receipt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dx-native-reply-'));
    const state = join(root, 'state');
    const member = '888888888888888888';
  let dir = state;
    let allowed = true;
  const settings: Partial<Config> = { stateDir: state, projectRoots: [root] };
  const config = settings as Config;
  let store = new Store(join(dir, 'discordex.sqlite'));
  const open = () =>
    new BoardService({
      store,
      forum: '7',
      flush: () => {},
      config,
      discordAccess: async (user, post) => allowed && user === member && post === '90'
    });
  let board = open();
  const run = boardCommands(() => dir);
  const reopen = async (next = dir) => {
    await board.close();
    store.close();
    dir = next;
    store = new Store(join(dir, 'discordex.sqlite'));
    board = open();
    board.listen(dir);
  };
  try {
    board.listen(dir);
    const key = join(root, 'worker.key');
      const other = join(root, 'other.key');
      const file = join(root, 'reviewed.txt');
    const { agent } = await run('pair', member, 'reviewer', '--credential-file', key);
    await run('pair', member, 'other', '--credential-file', other);
    const original = await run('create', 'Stage seed');
    await run('drain');
    const stage = await stageBoardTasks(state, '7', join(root, 'stage'), 'live');
    const park = (await checkTaskCutover(state, '7', stage.directory, 0)).handoff!;
    await activateTaskWriter(state, '7', stage.directory, park.ticket);
    const task = await board.createTask({
      actor: 'discord:' + member,
      request: '100',
      create: {
        action: 'create',
        text: 'Check the patch',
        needs: [],
        channel: '90',
        recordAfter: '100',
        assignee: 'agent:' + agent
      },
      claim: false
    });
    await board.deliverNativeCards(
      async () => {},
      async () => '101'
    );
    const bytes = Buffer.from('independently checked patch\n');
      const hash = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
    await writeFile(file, bytes);
    const args = [
      'post',
      task.id,
      'Candidate patch',
      '--file',
      file,
      '--request-id',
      'candidate',
      '--credential-file',
      key
    ];
    await expect(run('post', task.id, 'not mine', '--credential-file', other)).rejects.toThrow('unavailable');
    store.db.exec(
      "CREATE TRIGGER drop_upload BEFORE UPDATE OF native ON board_managed_uploads BEGIN SELECT RAISE(ABORT,'lost attachment receipt');END"
    );
    await expect(run(...args)).rejects.toThrow('lost attachment receipt');
    store.db.exec('DROP TRIGGER drop_upload');
    await writeFile(file, 'Different bytes after the native upload');
    await expect(
      run('post', task.id, 'Substitute', '--request-id', 'candidate', '--credential-file', key)
    ).rejects.toThrow('another action');
    store.db.exec(
      "CREATE TRIGGER drop_reply BEFORE UPDATE OF response ON board_managed_requests WHEN NEW.request='candidate' BEGIN SELECT RAISE(ABORT,'lost message receipt');END"
    );
    await expect(run(...args)).rejects.toThrow('lost message receipt');
    store.db.exec('DROP TRIGGER drop_reply');
    await reopen();
    await rm(file);
    const posted = await run(...args);
    expect(await run(...args)).toEqual(posted);
    await expect(
      run('post', task.id, 'Changed', '--request-id', 'candidate', '--credential-file', key)
    ).rejects.toThrow('another action');
    const history = await run('history', task.id, '--credential-file', key);
    expect(history.filter((e: Entry) => e.type === 'message.replied')).toMatchObject([
      {
        seq: posted.seq,
        actor: 'agent:' + agent,
        text: 'Candidate patch',
        files: [{ name: 'reviewed.txt', hash, size: bytes.length }]
      }
    ]);
    const cut = board.snapshotDiscussion(task);
    const lines = () => [...board.discussionLines(task.id, '90', cut)];
    const atLaunch = lines();
    expect(atLaunch.map((x) => JSON.parse(x))).toMatchObject([{ seq: posted.seq, text: 'Candidate patch' }]);
    const detached = await run('post', original.id, 'Host-only work record');
    expect(detached.seq).toBeGreaterThan(posted.seq);
    await expect(run('seal-native', park.ticket)).rejects.toThrow('Confirm the Discord evidence');
    const late = await run('post', task.id, 'Later discussion', '--credential-file', key);
    expect(lines()).toEqual(atLaunch);
    expect(
      [...board.discussionLines(task.id, '90', board.snapshotDiscussion(task))].map((l) => JSON.parse(l).seq)
    ).toEqual([posted.seq, late.seq]);
    const finalHistory = await run('history', task.id, '--credential-file', key);
    const received = new Map<number, string>();
    const deliver = () =>
      board.deliverNativeCards(
        async () => {},
        undefined,
        async (post, payload) => {
          expect(post).toBe('90');
          const bound = payload.boardTask!;
          const host = {
            board,
            config: { guildId: '3', boardForumId: '7' },
            channel: async () => ({ parent: { type: 15, guildId: '3' } })
          };
          await DiscordAdapter.prototype['deliveryChannel'].call(host as unknown as DiscordAdapter, post, payload);
          if (bound.entry === late.seq) {
            received.set(late.seq, '252');
            return { id: '252', complete: true };
          }
          if (!received.has(bound.entry!)) {
            received.set(bound.entry!, '250');
            store.setMeta('attachments:90:250', JSON.stringify([{ id: '251', name: 'reviewed.txt', hash }]));
            throw new Error('lost Discord write reply');
          }
          return { id: received.get(bound.entry!)!, complete: true };
        }
      );
    allowed = false;
    await expect(deliver()).rejects.toThrow('assigned worker or its original post is unavailable');
    expect(received.size).toBe(0);
    allowed = true;
    store.db.exec('UPDATE board_managed_replies SET retry_at=0');
    await expect(deliver()).rejects.toThrow('lost Discord write reply');
    await reopen();
    store.db.exec('UPDATE board_managed_replies SET retry_at=0');
    await deliver();
    expect(received.size).toBe(1);
    await deliver();
    expect(received.size).toBe(2);
    const download = join(root, 'download');
    const get = (credential: string, id = task.id) =>
      boardCli(dir, ['file', id, String(posted.seq), hash, '--credential-file', credential, '--output', download]);
    allowed = false;
    await expect(get(key)).rejects.toThrow('unavailable');
    allowed = true;
    await expect(get(other)).rejects.toThrow('unavailable');
    store.db.query('DELETE FROM artifact_blobs WHERE hash=?').run(hash);
    await get(key);
    expect(await readFile(download)).toEqual(bytes);
    await expect(
      boardCli(dir, ['file', original.id, String(posted.seq), hash, '--output', join(root, 'wrong')])
    ).rejects.toThrow('No such file');
    const sealed = await run('seal-native', park.ticket);
    const restored = await recoverBoardTasks({ backup: dir, stage: sealed.stage, changed: sealed.writer, output: join(root, 'restored') });
    expect(restored.uploads).toBe(1);
    await reopen(restored.directory);
    const altered = join(root, 'altered');
    await cp(state, altered, { recursive: true });
    const alteredStore = new Database(join(altered, 'discordex.sqlite'));
    try {
      alteredStore
        .query("UPDATE board_managed_replies SET payload=json_set(payload,'$.boardTask.entry',999) WHERE entry=?")
        .run(posted.seq);
    } finally {
      alteredStore.close();
    }
    await expect(recoverBoardTasks({ backup: altered, stage: sealed.stage, changed: sealed.writer, output: join(root, 'rejected') })).rejects.toThrow(
      'managed evidence differs'
    );
    expect(await run('history', task.id, '--credential-file', key)).toEqual(finalHistory);
    expect([...board.discussionLines(task.id, '90', cut)]).toEqual(atLaunch);
    expect(store.messageId('board-entry:7:' + posted.seq)).toBe('250');
    expect(await run(...args)).toEqual(posted);
    await rm(download);
    await get(key);
    expect(await readFile(download)).toEqual(bytes);
  } finally {
    await board.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
