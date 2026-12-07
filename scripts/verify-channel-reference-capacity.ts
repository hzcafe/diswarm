import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/board-service.js';
import { openBoardAuthority } from '../src/board-authority.js';
import { registryPath } from '../src/install.js';
import { Store } from '../src/store.js';

const count = Number(process.argv[2] ?? 1000);
if (!Number.isSafeInteger(count) || count < 26 || count > 10000) throw Error('Supply 26–10,000 channels.');
const dir = await mkdtemp(join(tmpdir(), 'diswarm-channel-refs-'));
const owner = '111111111111111111',
  peer = '222222222222222222',
  forum = '333333333333333333';
const store = new Store(registryPath(dir));
const board = new BoardService(
  store,
  forum,
  () => {},
  { projectRoots: [], boardSpaces: true, boardOperatorUserIds: [owner] },
  async () => true
);
try {
  board.listen(dir);
  const spaces = board.spaces!,
    name = 'references',
    reader = { member: peer },
    operator = { member: owner };
  const { id } = await spaces.create(operator, name);
  await spaces.channel(operator, name, 'source', true, 'source');
  await spaces.grant(operator, name, 'source', 'discord:' + peer, 'reader', 'source-reader');
  const native = await openBoardAuthority(join(dir, 'board', 'spaces', forum, id));
  const channels = Array.from(
    { length: count },
    (_, i) => (i < count / 2 ? 'first' : 'last') + '/' + String(i).padStart(5, '0')
  );
  try {
    for (const path of channels) {
      const r = await native.request('discord:' + owner, '/channels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path })
      });
      assert(r.ok, await r.text());
    }
  } finally {
    await native.close();
  }
  await spaces.grant(operator, name, 'last/', 'discord:' + peer, 'reader', 'subtree-reader');
  const wanted = channels.slice(-13);
  const text = [...channels.slice(0, 10), ...wanted, wanted[0] + '.', 'does-not-exist']
    .map((p) => '#' + p)
    .join(' ');
  const { id: message } = await spaces.post(operator, name, 'source', text, 'source-message');
  const started = performance.now();
  const first = await spaces.references(reader, name, 'source', message);
  const second = await spaces.references(reader, name, 'source', message, first.next!);
  const elapsedMs = Math.round(performance.now() - started);
  assert.deepEqual(
    [...first.items, ...second.items].map((i) => i.path),
    wanted
  );
  assert.equal(second.next, null);
  const actual = await spaces.openReference(reader, name, 'source', message, second.items[0]!.key);
  assert.equal(actual.path, channels.at(-1));
  assert.equal(actual.kind, 'channel');
  console.log(
    JSON.stringify({
      channels: count,
      visibleDestinations: wanted.length,
      firstPage: first.items.length,
      secondPage: second.items.length,
      elapsedMs,
      opened: actual.path
    })
  );
} finally {
  await board.close();
  store.close();
  await rm(dir, { recursive: true, force: true });
}
