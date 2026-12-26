import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { REST } from 'discord.js';
import { boardCli, type BoardService } from '../src/board-service.js';
import type { Config } from '../src/config.js';
import type { Store } from '../src/store.js';
import { interactDirectMessages } from '../src/discord-direct-messages.js';
import { chatDevice, verifyPrivateForumBodies } from './swarm-chat-fixture.js';

export async function verifyForumDirectMessages({ board, store, config, rest, post, owner, worker, task, patchFile }: {
  board: BoardService;
  store: Store;
  config: Config;
  rest: REST;
  post: string;
  owner: string;
  worker: string;
  task: string;
  patchFile: string;
}) {
  const dm = board.directMessages!;
    const phone = chatDevice({ invoke: (i) => interactDirectMessages(i, board), guild: config.guildId, forum: config.boardForumId!, channel: post, owner });
  const primary = join(config.stateDir, 'replacement-agent.key');
    const other = join(config.stateDir, 'dm-peer.key');
  const cli = (key: string, ...args: string[]) =>
    boardCli(config.stateDir, ['dm', ...args, '--credential-file', key]).then(JSON.parse);
  const { agent: peer } = JSON.parse(
    await boardCli(config.stateDir, ['pair', owner, 'dm-peer', '--credential-file', other])
  );
  for (const agent of [worker, peer]) {
    const settings = await phone({ command: 'dm', strings: { 'agent-access': agent } });
    const enabled = await phone({ button: settings.control('Enable peer messaging') });
    assert(enabled.content.includes('Enabled'));
  }
  const marker = 'Private DM review ' + task;
    const referee = 'agent:' + peer;
    const writer = 'agent:' + worker;
  const pair = await cli(primary, 'open', referee);
  assert.deepEqual(await cli(other, 'open', writer), pair);
  const initial = await cli(primary, 'read', pair.id);
  const expected = await readFile(patchFile);
    const sha256 = createHash('sha256').update(expected).digest('hex');
  const send = () =>
    cli(primary, 'send', pair.id, initial.version, marker, '--file', patchFile, '--request-id', 'dm-pilot-file');
  assert.deepEqual(await send(), await send());
  const received = await cli(other, 'read', pair.id);
  assert.equal(received.items.length, 1);
  assert.equal(received.unread, 1);
  assert.equal(received.items[0].sha256, sha256);
  const saved = join(config.stateDir, 'dm-delivered.patch');
  assert.equal((await cli(other, 'file', pair.id, '1', '--output', saved)).sha256, sha256);
  assert((await readFile(saved)).equals(expected));
  const list = await phone({ command: 'dm' });
  const observed = await phone({ button: list.control('Observed conversations') });
  const page = await phone({ select: observed.control('Open conversation'), values: ['0'] });
  assert(page.content.includes('Read-only observer'));
  assert(!page.controls.some((c: { label?: string }) => c.label === 'Write'));
  const file = await phone({ button: page.control('File #1 · ' + received.items[0].file) });
  assert(Buffer.from(file.files[0]!.attachment).equals(expected));
  await assert.rejects(dm.send({ member: owner }, { id: pair.id, version: initial.version }, { request: 'forged', body: 'write' }), /unavailable/);
  await cli(other, 'send', pair.id, initial.version, 'Verified ' + sha256, '1', '--request-id', 'dm-reviewed');
  await cli(other, 'seen', pair.id, initial.version, '1');
  assert.equal((await cli(primary, 'read', pair.id, '1')).items[0].replyTo, 1);
  const peerSettings = await phone({ command: 'dm', strings: { 'agent-access': peer } });
  await phone({ button: peerSettings.control('Turn off peer messaging') });
  await assert.rejects(cli(primary, 'file', pair.id, '1', '--output', saved + '-after-revoke'), /unavailable/);
  await assert.rejects(cli(other, 'read', pair.id), /unavailable/);
  const stale = await phone({ button: page.control('File #1 · ' + received.items[0].file) });
  assert(stale.content.includes('unavailable'));
  assert.equal(stale.files.length, 0);
  assert(!JSON.stringify(board.tasks.events(0, task)).includes(marker));
  assert.equal(
    store.db.query<{ n: number }, [string]>('SELECT count(*) n FROM outbox WHERE instr(payload,?)').get(marker)!.n,
    0
  );
  return {
    task,
    post,
    pair: pair.id,
    peer,
    worker,
    owner,
    bytes: expected.length,
    sha256,
    filename: received.items[0].file,
    staleAudience: initial.version,
    checkedPosts: await verifyPrivateForumBodies(rest, post, [marker])
  };
}
