import { expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BoardService } from '../src/board-service.js';
import { Store } from '../src/store.js';

test('board run supervises a foreground command, fences cancellation and returns the real exit outcome', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-worker-')); const config = join(dir, 'config.json');
  const user = '123456789012345678'; const forum = '223456789012345678';
  writeFileSync(config, JSON.stringify({ guildId: user, channelId: '323456789012345678', sessionForumId: forum, boardForumId: forum,
    stateDir: dir, allowedUserIds: [user], approverUserIds: [user] }));
  const store = new Store(':memory:'); const board = new BoardService({ store, forum, flush: () => {} });
  const root = (text: string) => board.act('discord:' + user, text, { action: 'create', text, needs: [] });
  const start = (...args: string[]) => Bun.spawn([process.execPath, resolve(import.meta.dir, '../src/cli.ts'), 'board', 'run', '--profile', 'worker', ...args],
    { cwd: dir, env: { ...process.env, DISCORDEX_CONFIG: config, DISCORDEX_DISCORD_TOKEN: 'fixture-only' }, stdout: 'pipe', stderr: 'pipe' });
  const hold = [process.execPath, '-e', 'Bun.serve({ unix: "./worker-" + process.pid + ".sock", fetch: () => new Response() }); console.log(process.pid)'];
  try {
    board.listen(dir);
    const pass = root('Run tests');
    const command = start('--ready', '--from', pass.owner, '--result', 'Checked', '--', process.execPath, '-e',
      'console.log([process.env.BOARD_TASK,process.env.BOARD_PROFILE,process.env.DISCORDEX_DISCORD_TOKEN].join(","))');
    expect(await command.exited).toBe(0);
    expect((await new Response(command.stdout).text()).trim()).toBe(pass.id + ',worker,');
    expect(board.tasks.get(pass.id)).toMatchObject({ state: 'completed', result: 'Checked' });
    const failed = root('Build');
    expect(await start(failed.id, '--', process.execPath, '-e', 'process.exit(7)').exited).toBe(7);
    expect(board.tasks.get(failed.id)).toMatchObject({ state: 'failed', reason: 'Exited with code 7' });
    const missing = root('Missing tool');
    expect(await start(missing.id, '--', join(dir, 'missing')).exited).toBe(1);
    expect(board.tasks.get(missing.id).state).toBe('ready');

    const renewed = Promise.withResolvers<void>();
    const control = board.workerControl.bind(board);
    const shortLease = spyOn(board, 'workerControl').mockImplementation(async (args) => {
      const task = await control(args);
      if (args.action === 'renew') renewed.resolve();
      return args.action === 'claim' ? { ...task, until: Date.now() + 900 } : task;
    });
    const stopActive = async (action: string) => {
      const task = root(action);
      const worker = start(task.id, '--', ...hold);
      const reader = worker.stdout.getReader();
      try {
        const pid = Number(new TextDecoder().decode((await reader.read()).value).trim());
        expect(pid).toBeGreaterThan(0);
        if (action === 'cancel') board.act(task.owner, 'cancel-active', { action: 'cancel', id: task.id, reason: 'Stop this run' });
        else {
          await renewed.promise;
          expect(board.tasks.events(0, task.id).some(e => e.type === 'task.renewed')).toBe(true);
          worker.kill('SIGTERM');
        }
        expect(await worker.exited).toBe(action === 'cancel' ? 1 : 143);
        expect(board.tasks.get(task.id).state).toBe(action === 'cancel' ? 'canceled' : 'ready');
        expect(() => process.kill(pid, 0)).toThrow('ESRCH');
      } finally { if (worker.exitCode === null) worker.kill('SIGTERM'); reader.releaseLock(); }
    };
    for (const action of ['interrupt', 'cancel']) await stopActive(action);
    shortLease.mockRestore();
  } finally { await board.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});
