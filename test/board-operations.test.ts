import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boardCli, BoardService } from '../src/board-service.js';
import { interactOperations } from '../src/discord-operations.js';
import { Store } from '../src/store.js';
import type { Config } from '../src/config.js';

test('a forum drain survives restart, fences new work and preserves admitted retries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dx-drain-'));
  const db = join(dir, 'discordex.sqlite');
  let store = new Store(db);
    let board = new BoardService({ store, forum: '7', flush: () => {} });
  const run = (...args: string[]) => boardCli(dir, [...args, '--profile', 'operator']).then(JSON.parse);
  try {
    board.listen(dir);
    const task = await run('create', 'First task');
    const claim = await run('claim', task.id, '--request-id', 'hold-first');
    const waiting = run('claim', '--ready', '--wait').then(
      () => '',
      (e) => e.message
    );
    const drain = await run('drain', '0', '--request-id', 'drain-1');
    expect(drain.status).toMatchObject({ draining: true, drained: false, revision: 1, activeClaims: 1 });
    expect(await waiting).toContain('draining');
    expect(await run('claim', task.id, '--request-id', 'hold-first')).toEqual(claim);
    await expect(run('create', 'Rejected root', '--claim')).rejects.toThrow('draining');
    expect(await run('list')).toHaveLength(1);
    await expect(run('resume', '0')).rejects.toThrow('changed');
    await board.close();
    store.close();
    store = new Store(db);
    board = new BoardService({ store, forum: '7', flush: () => {} });
    board.listen(dir);
    const next = await run('create', 'Queued during drain');
    await expect(run('claim', next.id)).rejects.toThrow('draining');
    const superseded = run('drain', '--wait').then(
      () => '',
      (e) => e.message
    );
    await run('renew', task.id, String(claim.epoch));
    await run('resume', '1');
    expect(await superseded).toContain('superseded');
    const replay = await run('drain', '0', '--request-id', 'drain-1');
    expect(replay.receipt).toEqual(drain.receipt);
    expect(replay.status).toMatchObject({ draining: false, revision: 2 });
    await run('drain', '2');
    const drained = run('drain', '3', '--wait');
    await run('release', task.id, String(claim.epoch));
    expect(await drained).toMatchObject({ drained: true, revision: 3, activeClaims: 0, workers: [] });
    await run('resume', '3');
    expect(await run('claim', next.id)).toMatchObject({ state: 'claimed' });
  } finally {
    await board.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('the private operations panel checks the operator, destination, audience and button revision', async () => {
  const store = new Store(':memory:');
  let writable = true;
  const board = new BoardService({
    store,
    forum: '7',
    flush: () => {},
    config: undefined,
    discordAccess: async (_member, _forum, mode) => mode === 'read' || writable
  });
  const partialConfig: Partial<Config> = { guildId: '6', boardForumId: '7', boardOperatorUserIds: ['10', '11'] };
  const config = partialConfig as Config;
  const click = async (member: string, customId: string, channelId = '7') => {
    let content = '';
    const reply = async (v: { content: string }) => {
      content = v.content;
    };
    await interactOperations(
      {
        id: crypto.randomUUID(),
        user: { id: member },
        guildId: '6',
        channelId,
        isChatInputCommand: () => false,
        isButton: () => true,
        customId,
        reply,
        editReply: reply,
        deferUpdate: async () => {}
      } as unknown as Parameters<typeof interactOperations>[0],
      board,
      config
    );
    return content;
  };
  try {
    expect(await click('12', 'dx:ops:drain:7:0:12')).toContain('configured operator');
    expect(await click('10', 'dx:ops:drain:7:0:11')).toContain('own');
    expect(await click('10', 'dx:ops:drain:7:0:10', '8')).toContain('task forum');
    writable = false;
    expect(await click('10', 'dx:ops:drain:7:0:10')).toContain('write access');
    writable = true;
    board.act('discord:11', 'root', { action: 'create', text: 'Pending card', channel: '8', needs: [] });
    expect(await click('10', 'dx:ops:drain:7:0:10')).toContain('Drained');
    expect(board.operations().deliveries).toEqual({ pending: 1, blocked: 0 });
    expect(await click('11', 'dx:ops:resume:7:0:11')).toContain('changed');
    expect(await click('11', 'dx:ops:resume:7:1:11')).toContain('Accepting claims');
  } finally {
    await board.close();
    store.close();
  }
});
