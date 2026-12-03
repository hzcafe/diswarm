import { registryPath } from '../src/install.js';
// Run the unmodified upstream CLI against a disposable Discordex Board using a real enrolled worker.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService, boardCli } from '../src/board-service.js';
import { openBoardConnection } from '../src/board-connect.js';
import { Store } from '../src/store.js';
const dir = await mkdtemp(join(tmpdir(), 'dx-protocol-'));
const owner = '100000000000000000',
  forum = '200000000000000000',
  name = 'Conformance',
  lane = 'conformance';
const store = new Store(registryPath(dir));
const board = new BoardService(
  store,
  forum,
  () => {},
  { projectRoots: [], boardSpaces: true, boardOperatorUserIds: [owner] },
  async (id) => id === owner
);
try {
  board.listen(dir);
  const key = join(dir, 'worker.key');
  const { agent } = JSON.parse(await boardCli(dir, ['pair', owner, 'protocol-test', '--credential-file', key]));
  await board.spaces!.create({ member: owner }, name);
  await board.spaces!.grant({ member: owner }, name, '*', 'agent:' + agent, 'writer', 'test-grant');
  const mode = process.argv[2] ?? 'worker';
  const withRules = process.argv[3] === '--posting-rules';
  if (!['worker', 'integration'].includes(mode) || process.argv.length > 4 || (process.argv[3] && !withRules))
    throw new Error('Use worker or integration, optionally followed by --posting-rules.');
  if (withRules) {
    await board.spaces!.applyRule(
      { member: owner },
      name,
      lane,
      0,
      {
        id: 'draft',
        source: 'all',
        prefix: '[unpublished-conformance-draft]',
        action: 'reject',
        value: 'Finish the draft.'
      },
      'conformance-rule'
    );
  }
  if (mode === 'integration')
    await board.spaces!.install(
      { member: owner },
      name,
      { agent, channel: lane, key: 'conformance', platform: 'conformance', destination: 'conformance:*' },
      'enable-connector'
    );
  const connection = await openBoardConnection(
    dir,
    name,
    lane,
    key,
    mode === 'integration' ? 'conformance' : undefined
  );
  try {
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, '../node_modules/@vercel/board/dist/cli.mjs'), 'conformance', '--json'],
      {
        env: { PATH: process.env.PATH, HOME: dir, BOARD_URL: connection.url, BOARD_TOKEN: connection.token },
        cwd: dir,
        stdout: 'inherit',
        stderr: 'inherit'
      }
    );
    process.exitCode = await child.exited;
  } finally {
    await connection.close();
  }
} finally {
  await board.close();
  store.close();
  await rm(dir, { recursive: true, force: true });
}
