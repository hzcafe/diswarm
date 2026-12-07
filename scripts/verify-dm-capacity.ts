import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService, boardSocketRequest } from '../src/board-service.js';
import { Store } from '../src/store.js';

const dir = await mkdtemp(join(tmpdir(), 'dx-dm-capacity-')),
  store = new Store(join(dir, 'board.sqlite'));
const owner = '111111111111111111',
  member = '222222222222222222';
const measureAccess = process.argv[2] === '--agent-access';
let checks = 0;
const board = new BoardService(
  store,
  'pilot',
  () => {},
  {
    projectRoots: [],
    boardDirectMessages: true,
    boardOperatorUserIds: measureAccess ? [member] : [],
    allowedUserIds: [owner, member]
  },
  async () => {
    checks++;
    return true;
  }
);
try {
  const dm = board.directMessages!,
    total = 1000;
  const actors: { agent: string; token: string; pair: string }[] = [];
  for (let i = 0; i < total; i++) {
    const token = randomBytes(32).toString('base64url'),
      { agent } = board.decisions.pair(token, owner, 'worker-' + i);
    await dm.permission(owner, agent, { expected: 0, enabled: true, request: 'enable-' + i });
    const pair = await dm.open({ member }, 'agent:' + agent);
    assert(pair.kind === 'dm');
    const v = await dm.view({ credential: token }, pair.id);
    await dm.send({ credential: token }, pair.id, v.version, 'message-' + i, 'Ready');
    actors.push({ agent, token, pair: pair.id });
  }
  checks = 0;
  const started = performance.now(),
    inspect = await dm.prepareAttention(member),
    snapshot = inspect(),
    elapsedMs = Math.round(performance.now() - started),
    forumChecks = checks;
  assert.equal(snapshot.unread, total);
  assert.equal(snapshot.positions.length, total);
  assert.equal(forumChecks, 2);
  const first = actors[0]!,
    last = actors.at(-1)!;
  await dm.permission(owner, first.agent, { expected: 1, enabled: false, request: 'revoke' });
  const v = await dm.view({ credential: last.token }, last.pair);
  await dm.send({ credential: last.token }, last.pair, v.version, 'later', 'Arrived after capture');
  const marked = store.db.transaction(() => inspect(true).unread).immediate();
  assert.equal(marked, total - 1);
  assert.equal((await dm.prepareAttention(member))().unread, 1);
  await dm.permission(owner, first.agent, { expected: 2, enabled: true, request: 'restore' });
  assert.equal((await dm.prepareAttention(member))().unread, 2);
  let suspension;
  if (measureAccess) {
    board.listen(dir);
    const wait = (token: string, pair: string) =>
      boardSocketRequest(
        dir,
        token,
        { args: ['dm', 'wait', pair, '0'], profile: 'capacity', request: crypto.randomUUID(), waitSeconds: 20 },
        undefined,
        true
      ).then((r) => r.json());
    const workers = actors.slice(1, 33);
    const peerWaits: Promise<string>[] = [];
    for (const worker of workers) {
      const pair = await dm.open({ credential: worker.token }, 'agent:' + last.agent);
      assert(pair.kind === 'dm');
      peerWaits.push(
        wait(worker.token, pair.id).then(
          () => 'unexpected data',
          (error: Error) => error.message
        )
      );
    }
    const unaffected = wait(first.token, first.pair);
    const deadline = performance.now() + 10_000;
    while (board.health.hostLoad().waits !== workers.length + 1) {
      assert(performance.now() < deadline, 'All peer and control waits must be outstanding together');
      await Bun.sleep(10);
    }
    const preview = await board.agentAccess.preview(member, last.agent, 'suspend', 'Capacity fixture');
    const at = performance.now();
    await board.agentAccess.confirm(member, preview.panel, 'pause-one');
    for (const error of await Promise.all(peerWaits)) assert.match(error, /unavailable/i);
    const wakeMs = Math.round(performance.now() - at);
    assert.equal(board.health.hostLoad().waits, 1);
    const view = await dm.view({ member }, first.pair);
    await dm.send({ member }, first.pair, view.version, 'control-reply', 'Still connected');
    const received = await unaffected;
    assert.equal(received.items[0].body, 'Still connected');
    suspension = { peerWaits: workers.length, denied: workers.length, unrelatedDelivered: 1, wakeMs };
  }
  console.log(JSON.stringify({ pairs: total, forumChecks, elapsedMs, marked, unreadAfterRestore: 2, suspension }));
} finally {
  await board.close();
  store.close();
  await rm(dir, { recursive: true, force: true });
}
