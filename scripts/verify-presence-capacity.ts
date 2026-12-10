import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService, boardCli } from '../src/board-service.js';
import { Store } from '../src/store.js';
import { registryPath } from '../src/install.js';

const count = 1000,
  owners = ['111111111111111111', '222222222222222222'],
  operator = '333333333333333333',
  forum = '444444444444444444';
const dir = await mkdtemp(join(tmpdir(), 'dx-presence-load-'));
const store = new Store(registryPath(dir));
const board = new BoardService(
  store,
  forum,
  () => {},
  { projectRoots: [], boardNotes: false, boardOperatorUserIds: [operator] },
  async () => true
);
const agents: { id: string; owner: string; key: string }[] = [];
const workers: Promise<'closed' | 'received'>[] = [];
const stop = new AbortController();
async function list(member: string) {
  const ids = new Set<string>();
  let pos: number | null = 0;
  while (pos !== null) {
    const page = await board.presence.list(member, pos);
    for (const a of page.items) {
      assert(!ids.has(a.agent));
      ids.add(a.agent);
    }
    pos = page.next;
  }
  return ids;
}
try {
  board.listen(dir);
  const start = performance.now();
  for (let begin = 0; begin < count; begin += 20) {
    agents.push(
      ...(await Promise.all(
        Array.from({ length: 20 }, async (_, i) => {
          const index = begin + i,
            key = join(dir, 'agent-' + index + '.key'),
            owner = owners[index % owners.length]!;
          const { agent: id } = JSON.parse(
            await boardCli(dir, ['pair', owner, 'worker-' + index, '--credential-file', key])
          );
          await board.chats.toggle(owner, id, 0, true, 'enable-' + index);
          return { id, owner, key };
        })
      ))
    );
  }
  assert.deepEqual(await list(operator), new Set(agents.map((a) => a.id)));
  for (const owner of owners)
    assert.deepEqual(await list(owner), new Set(agents.filter((a) => a.owner === owner).map((a) => a.id)));
  const enrolledMs = Math.round(performance.now() - start);
  const waitsStart = performance.now();
  for (const agent of agents) {
    workers.push(
      boardCli(dir, ['chat-wait', '0', '--wait-seconds', '240', '--credential-file', agent.key], stop.signal).then(
        (raw) => {
          const result = JSON.parse(raw);
          assert.equal(agent.id, agents[0]!.id);
          assert.equal(result.items.length, 1);
          assert.equal(result.items[0].body, 'Scoped wake');
          return 'received' as const;
        },
        (error) => {
          if (!stop.signal.aborted) throw error;
          return 'closed' as const;
        }
      )
    );
  }
  const settled = Promise.all(workers);
  // Surface an early failure in the loop below, including a transport that fails to create all the simultaneous requests.
  const failure = settled.then(() => {
    throw Error('All waits completed before the scoped wake');
  });
  void failure.catch(() => {});
  const deadline = performance.now() + 120_000;
  let pending = agents;
  do {
    const statuses = await Promise.all(pending.map((a) => board.presence.detail(a.owner, a.id)));
    pending = pending.filter((_, i) => !statuses[i]!.poll?.held);
    if (pending.length) {
      assert(performance.now() < deadline, count - pending.length + ' of ' + count + ' socket waits registered');
      await Promise.race([Bun.sleep(50), failure]);
    }
  } while (pending.length);
  const registeredMs = Math.round(performance.now() - waitsStart);
  const healthStart = performance.now();
  const hostHealth = JSON.parse(await boardCli(dir, ['health']));
  const operatorHealth = JSON.parse(await boardCli(dir, ['health', operator]));
  const healthMs = Math.round(performance.now() - healthStart);
  assert.equal(hostHealth.host.waits, count);
  assert.equal(operatorHealth.visibleHeldAgents, 0);
  assert(!('host' in operatorHealth));

  const sample = agents[0]!,
    deliveredStart = performance.now();
  await board.chats.send({ member: sample.owner }, sample.id, 1, 'sample-wake', 'Scoped wake');
  assert.equal(await workers[0], 'received');
  const deliveryMs = Math.round(performance.now() - deliveredStart);
  const after = await Promise.all(agents.map((a) => board.presence.detail(a.owner, a.id)));
  assert.equal(after.filter((s) => s.poll?.held).length, count - 1);
  assert.equal(after.filter((s) => s.poll?.waiting).length, 1);
  assert.equal((await board.presence.detail(operator, sample.id)).poll, null);
  assert.equal(JSON.parse(await boardCli(dir, ['health'])).host.waits, count - 1);
  stop.abort();
  const result = await settled;
  assert.equal(result.filter((x) => x === 'received').length, 1);
  board.presence.flush();
  assert.equal(store.db.query<{ n: number }, []>('SELECT count(*) AS n FROM board_agent_presence').get()!.n, count);
  console.log(
    JSON.stringify({
      enrollments: count,
      owners: owners.length,
      visiblePerOwner: count / owners.length,
      simultaneousWaits: count,
      health: { hostWaits: hostHealth.host.waits, operatorVisible: operatorHealth.visibleHeldAgents, healthMs },
      matchingWakes: 1,
      otherWaitsStillHeld: count - 1,
      savedAgents: count,
      enrolledMs,
      registeredMs,
      deliveryMs
    })
  );
} finally {
  stop.abort();
  await Promise.allSettled(workers);
  await board.close();
  store.close();
  await rm(dir, { recursive: true, force: true });
}
