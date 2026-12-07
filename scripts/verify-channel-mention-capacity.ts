import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openBoardAuthority } from '../src/board-authority.js';
import { BoardService } from '../src/board-service.js';
import { registryPath } from '../src/install.js';
import { Store } from '../src/store.js';

const count = Number(process.argv[2] ?? 1000);
if (!Number.isSafeInteger(count) || count < 1 || count > 10000)
  throw Error('Supply a roster size between 1 and 10000.');
const owner = '111111111111111111',
  agentOwner = '222222222222222222',
  forum = '333333333333333333',
  name = 'capacity',
  path = 'review';
const human = { member: owner },
  dir = await mkdtemp(join(tmpdir(), 'dx-mention-load-'));
let ownerReads = 0;
const start = () => {
  const store = new Store(registryPath(dir));
  const board = new BoardService(
    store,
    forum,
    () => {},
    { projectRoots: [], boardSpaces: true, boardOperatorUserIds: [owner] },
    async (who) => {
      if (who === agentOwner) ownerReads++;
      return true;
    }
  );
  board.listen(dir);
  return { store, board };
};
let { store, board } = start();
try {
  const { id } = await board.spaces!.create(human, name);
  await board.spaces!.channel(human, name, path, false, 'create');
  await board.spaces!.grant(human, name, path, 'discord:' + owner, 'manager', 'fixture-manager');
  const agents = Array.from({ length: count + 1 }, (_, i) => {
    const credential = randomBytes(32).toString('base64url');
    return { actor: 'agent:' + board.decisions.pair(credential, agentOwner, 'worker-' + i).agent, credential };
  });
  const participants = agents.slice(0, count),
    outside = agents[count]!;
  const native = await openBoardAuthority(join(dir, 'board', 'spaces', forum, id));
  try {
    const post = async (who: string, route: string, body: unknown) => {
      const response = await native.request(who, route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      });
      assert(response.ok, await response.text());
    };
    await post('discord:' + owner, '/grants', {
      principals: [{ kind: 'everyone' }],
      can: { [path]: ['read', 'post'] }
    });
    for (const [i, agent] of participants.entries())
      await post(agent.actor, '/messages', { channel: path, id: 'join-' + i, text: 'Joining', noSync: true });
  } finally {
    await native.close();
  }
  const text = '@agents please review',
    begin = performance.now();
  const publish = () => board.spaces!.post(human, name, path, text, 'address');
  ownerReads = 0;
  const sent = await publish(),
    captureMs = Math.round(performance.now() - begin),
    checks = ownerReads;
  assert.equal(checks, 1);
  const read = async (agent: typeof outside) =>
    (await board.spaces!.mentions({ credential: agent.credential }, name, path)).items;
  for (const agent of [participants[0]!, participants.at(-1)!]) {
    const [notice] = await read(agent);
    assert.deepEqual([notice?.message, notice?.excerpt, notice?.seen], [sent.id, text, false]);
  }
  const receipts = store.db
    .query<
      { recipient: string },
      [string, number]
    >('SELECT recipient FROM board_channel_mentions WHERE space=? AND message=? ORDER BY recipient')
    .all(id, Number(sent.id));
  assert.deepEqual(
    receipts.map((r) => r.recipient),
    participants.map((a) => a.actor).sort()
  );
  assert.deepEqual(await read(outside), []);
  const first = participants[0]!,
    revision = (await read(first))[0]!.version;
  assert.equal(
    (await board.spaces!.openMention({ credential: first.credential }, name, path, sent.id, revision)).text,
    text
  );
  await board.close();
  store.close();
  ({ board, store } = start());
  assert.equal((await publish()).id, sent.id);
  assert.equal((await read(first))[0]?.seen, true);
  assert.deepEqual(await read(outside), []);
  ownerReads = 0;
  const lookupStarted = performance.now(),
    last = participants.at(-1)!;
  const exact = await board.spaces!.candidates(human, name, path, 'worker-' + (count - 1));
  assert.equal(exact.items[0]?.target, last.actor);
  assert(exact.items[0]?.joined);
  const elapsedMs = Math.round(performance.now() - lookupStarted),
    lookupOwnerChecks = ownerReads;
  assert.equal(lookupOwnerChecks, 1);
  assert(!(await board.spaces!.candidates(human, name, path, 'worker-' + count)).items.length);
  const firstPage = await board.spaces!.candidates(human, name, path);
  assert.equal(firstPage.items.length, Math.min(count, 12));
  assert(firstPage.groups.some((g) => g.target === '@agents'));
  if (count > 12) {
    const second = await board.spaces!.candidates(human, name, path, '', firstPage.next!);
    assert(second.items.length && second.items.every((m) => !firstPage.items.some((p) => p.target === m.target)));
  }
  const typedStart = performance.now();
  const typed = await board.spaces!.post(human,name,path,'@worker-'+(count-1)+' and @worker '+count+' please review','typed');
  const typedMs = Math.round(performance.now() - typedStart);
  for (const target of [last, outside]) assert.equal((await read(target))[0]?.message,typed.id);
  const direct = store.db.query<{recipient:string},[string,number]>(
    'SELECT recipient FROM board_channel_mentions WHERE space=? AND message=? ORDER BY recipient'
  ).all(id,Number(typed.id));
  assert.deepEqual(direct.map(d=>d.recipient), [last.actor, outside.actor].sort());
  console.log(
    JSON.stringify({
      participants: count,
      typed: {elapsedMs:typedMs, recipients:direct.length, addressedUnjoined:true},
      uniqueRecipients: receipts.length,
      messageCharacters: text.length,
      ownerAccessChecks: checks,
      captureMs,
      picker: { lookupOwnerChecks, elapsedMs, unjoinedExcluded: true, firstPage: firstPage.items.length },
      stableReplay: true,
      unjoinedExcluded: true
    })
  );
} finally {
  await board.close();
  store.close();
  await rm(dir, { recursive: true, force: true });
}
