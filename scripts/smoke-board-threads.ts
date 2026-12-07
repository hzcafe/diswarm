import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fixture, alice, config } from '../test/board-navigation-fixture.js';
import { openBoardConnection } from '../src/board-connect.js';
import { profilePhone } from './swarm-profile-fixture.js';

const f = fixture(undefined, { boardSpaces: true, boardOperatorUserIds: [alice] });
const member = { member: alice },
  name = 'long',
  path = 'work',
  key = join(f.dir, 'writer.key');
try {
  const id = (await f.run('pair', alice, 'thread-worker', '--credential-file', key)).agent;
  const spaces = f.board.spaces!;
  await spaces.create(member, name);
  await spaces.channel(member, name, path, true, 'long-test');
  await spaces.grant(member, name, path, 'agent:' + id, 'writer', 'writer');
  const root = await spaces.post(member, name, path, 'A discussion with 300 replies', 'topic');
  const sdk = await openBoardConnection(f.dir, name, path, key);
  let last = root.id;
  try {
    for (let i = 1; i <= 300; i++) {
      const answer = await fetch(sdk.url + '/messages', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + sdk.token, 'content-type': 'application/json' },
        body: JSON.stringify({ re: i % 10 === 0 ? last : root.id, text: 'Reply ' + String(i), noSync: true })
      });
      assert.equal(answer.status, 201);
      last = (await answer.json()).message.id;
    }
  } finally {
    await sdk.close();
  }
  await f.restart();
  const device = profilePhone(() => f.board, config, '81', alice);
  const page = await device({ command: 'space', strings: { board: name, path } });
  const list = await device({ button: page.control('Threads') });
  const first = await device({ select: list.control('Choose a thread'), values: ['0'] });
  assert.equal(first.embeds[1].description, 'Reply 1');
  const start = performance.now();
  const tail = await device({ button: first.control('Latest replies') });
  const elapsed = Math.round(performance.now() - start);
  assert.deepEqual(
    tail.embeds.slice(1).map((e: any) => e.description),
    ['Reply 298', 'Reply 299', 'Reply 300']
  );
  assert(tail.content.includes('300 replies · 2 participants'));
  const worker = await f.run('space', 'thread', name, path, last, '--cursor', 'latest', '--credential-file', key);
  assert.equal(worker.items.at(-1).id, last);
  assert.equal(worker.parent, worker.items[1].id);
  console.log(
    JSON.stringify({
      replies: 300,
      participants: 2,
      latestReply: 'Reply 300',
      emitted: tail.embeds.length,
      buttonMs: elapsed,
      workerParentMatches: true
    })
  );
} finally {
  await f.close();
}
