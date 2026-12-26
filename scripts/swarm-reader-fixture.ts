import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { boardPrincipal } from '../src/board-authority.js';
import { openBoardConnection } from '../src/board-connect.js';
import { boardCli, type BoardService } from '../src/board-service.js';
import type { Config } from '../src/config.js';
import { interactAgentAccess } from '../src/discord-agent-access.js';
import { chatDevice } from './swarm-chat-fixture.js';

export async function verifyReaderAgent({ board, config, post, operator, space, path, pair, senderKey, patch, channelFile }: {
  board: BoardService;
  config: Config;
  post: string;
  operator: string;
  space: string;
  path: string;
  pair: string;
  senderKey: string;
  patch: Buffer;
  channelFile?: { reply: string; file: string };
}) {
  const cli = (key: string, ...args: string[]) =>
    boardCli(config.stateDir, [...args, '--credential-file', key]).then(JSON.parse);
  const phone = chatDevice({
    invoke: async (i) => {
      if (i.isChatInputCommand() || i.isButton()) await interactAgentAccess(i, board);
    },
    guild: config.guildId,
    forum: board.tasks.forum,
    channel: post,
    owner: operator,
  });
  const key = join(config.stateDir, 'reader-agent.key');
    const sibling = join(config.stateDir, 'ordinary-observer-sibling.key');
  const { agent } = await cli(key, 'pair', operator, 'archive-reader');
  const ordinary = await cli(sibling, 'pair', operator, 'ordinary-sibling');
  const sha256 = createHash('sha256').update(patch).digest('hex');
  const before = await cli(senderKey, 'dm', 'read', pair);
  assert(!before.readers.includes('agent:' + agent));
  await assert.rejects(cli(key, 'space', 'history', space, path), /unavailable/i);
  const preview = await phone({ command: 'agent-access', agent, strings: { action: 'make-reader' } });
  assert(preview.content.includes('private history'));
  const confirm = preview.control('Designate read-only observer');
  await phone({ button: confirm });
  assert((await phone({ button: confirm })).content.includes('Read-only observer'));
  const observer = await cli(key, 'dm', 'read', pair);
  assert.equal(observer.participant, false);
  assert(observer.readers.includes('agent:' + agent) && !observer.readers.includes('agent:' + ordinary.agent));
  assert((await cli(key, 'dm', 'list')).items.some((row: { id: string }) => row.id === pair));
  assert.notEqual(observer.version, before.version);
  await assert.rejects(cli(senderKey, 'dm', 'send', pair, before.version, 'stale composer'), /audience/);
  const output = join(config.stateDir, 'observer-read-back.patch');
  const file = await cli(key, 'dm', 'file', pair, '1', '--output', output);
  assert.equal(file.sha256, sha256);
  assert((await readFile(output)).equals(patch));
  if (channelFile) {
    const copy = output + '.channel';
    await cli(key, 'space', 'file', space, path, channelFile.reply, channelFile.file, '--output', copy);
    assert((await readFile(copy)).equals(patch));
  }
  const entries = await cli(key, 'space', 'history', space, path);
  assert(entries.items.some((m: { text: string }) => m.text.includes(sha256)));
  await assert.rejects(cli(sibling, 'space', 'history', space, path), /unavailable/i);
  await assert.rejects(cli(sibling, 'dm', 'read', pair), /unavailable/i);
  await assert.rejects(cli(key, 'dm', 'open', 'discord:' + operator), /unavailable/i);
  await assert.rejects(cli(key, 'dm', 'send', pair, observer.version, 'reader write'), /unavailable/i);
  await assert.rejects(cli(key, 'inbox', 'list'), /credential|unavailable/i);
  await assert.rejects(cli(key, 'chat-read'), /unavailable/i);
  await assert.rejects(cli(key, 'space', 'post', space, path, 'reader write'), /unavailable/i);
  const connection = await openBoardConnection(config.stateDir, space, path, key);
  try {
    const sdk = (route: string, options: Omit<RequestInit, 'headers'> & { headers?: Record<string, string> } = {}) =>
      fetch(connection.url + route, {
        ...options,
        headers: {
          authorization: 'Bearer ' + connection.token,
          'content-type': 'application/json',
          ...options.headers
        }
      });
    const info = await sdk('/me');
    assert(info.ok);
    const me = await info.json();
    assert.equal(me.actor, boardPrincipal('agent:' + agent));
    assert.deepEqual(me.can, { [path]: ['read'] });
    const narrow = await sdk('/me', { headers: { 'x-board-can': '*=post' } });
    assert(
      !narrow.ok ||
        !Object.values((await narrow.json()).can)
          .flat()
          .includes('read')
    );
    assert(
      !(
        await sdk('/messages', {
          method: 'POST',
          body: JSON.stringify({ channel: path, text: 'forbidden write' })
        })
      ).ok
    );
    const last = Math.max(0, ...observer.items.map((item: { position: number }) => item.position));
    const wait = cli(key, 'dm', 'wait', pair, String(last), '--wait-seconds', '10').then(
      () => false,
      () => true
    );
    for (let i = 0; !JSON.parse(await boardCli(config.stateDir, ['health'])).host.waits; i++) {
      if (i === 100) throw new Error('Reader did not park on its conversation.');
      await Bun.sleep(25);
    }
    const restore = await phone({ command: 'agent-access', agent, strings: { action: 'restore-worker' } });
    await phone({ button: restore.control('Restore worker role') });
    assert(await wait);
    await assert.rejects(
      cli(senderKey, 'dm', 'send', pair, before.version, 'composer predating the role'),
      /audience/
    );
    assert(!(await sdk('/channels')).ok);
    await assert.rejects(cli(key, 'dm', 'file', pair, '1', '--output', output + '.withdrawn'), /unavailable/i);
    await assert.rejects(cli(key, 'space', 'history', space, path), /unavailable/i);
  } finally {
    await connection.close();
  }
  return {
    agent,
    ordinary: ordinary.agent,
    owner: operator,
    post,
    space,
    path,
    pair,
    sha256,
    bytes: patch.length,
    privateHistoryRead: true,
    namedChannelFile: channelFile?.file,
    staleComposerRejected: true,
    sdkWriteDenied: true,
    personalInboxDenied: true,
    siblingDenied: true,
    waitEndedOnWithdrawal: true,
    accessWithdrawn: true
  };
}
