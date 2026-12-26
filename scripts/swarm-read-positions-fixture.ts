import { boardCommands, credentialCommands } from './board-cli-fixture.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { REST } from 'discord.js';
import { type BoardService } from '../src/board-service.js';
import { openBoardConnection } from '../src/board-connect.js';
import type { Config } from '../src/config.js';
import type { Store } from '../src/store.js';
import { interactSpaces } from '../src/discord-spaces.js';
import { chatDevice, verifyPrivateForumBodies } from './swarm-chat-fixture.js';

export async function verifyForumReadPositions({ board, store, config, rest, post, owner, name, task, agent, patch }: {
  board: BoardService;
  store: Store;
  config: Config;
  rest: REST;
  post: string;
  owner: string;
  name: string;
  task: string;
  agent: string;
  patch: Buffer;
}) {
  const s = board.spaces!;
    const reader = { member: owner };
    const target = 'agent:' + agent;
    const path = 'reads/' + task.slice(0, 8);
  const marker = 'Private read positions ' + task;
    const key = join(config.stateDir, 'replacement-agent.key');
  const cli = credentialCommands(boardCommands(config.stateDir), key, 'space');
  await s.channel({ reader, name, path, privateChannel: true, request: 'read-channel' });
  const grant = await s.grant({ reader, name, pattern: path, target, rights: 'writer', request: 'read-writer' });
  const root = (await s.post({ reader, name, path, text: marker, request: 'read-root' })).id;
  const worker = await cli('unread', name, path);
  assert.equal(worker.unread, 1);
  const c = await openBoardConnection(config.stateDir, name, path, key);
  let file: string; let attachmentMessage: string; let latest: string;
  try {
    const auth = { authorization: 'Bearer ' + c.token };
    const send = async (body: object) => {
      const r = await fetch(c.url + '/messages', {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, noSync: true })
      });
      assert(r.ok);
      return (await r.json()).message.id as string;
    };
    const upload = await fetch(c.url + '/attachments', {
      method: 'POST',
      headers: { ...auth, 'x-board-filename': 'reviewed.patch' },
      body: Buffer.from(patch)
    });
    assert(upload.ok);
    file = (await upload.json()).attachment.id;
    attachmentMessage = await send({ re: root, text: marker + ' reviewed candidate', attachments: [file] });
    await send({ channel: path, text: marker + ' ready' });
    const phone = chatDevice({
      invoke: (i) => interactSpaces(i, board, config),
      guild: config.guildId,
      forum: config.boardForumId!,
      channel: post,
      owner,
    });
    const page = await phone({ command: 'space', strings: { board: name, path } });
    const info = await phone({ button: page.control('Channel info') });
    const inbox = await phone({ button: info.control('Unread') });
    assert(inbox.content.includes('1 new post · 1 for me'));
    await send({ channel: path, text: marker + ' arrived after channel snapshot' });
    const channel = await phone({ button: inbox.control('Mark channel read') });
    assert(channel.content.includes('1 new post · 1 for me'));
    const thread = await phone({ select: channel.control('Open an unread thread'), values: ['0'] });
    latest = await send({ re: root, text: marker + ' arrived after thread snapshot' });
    const done = await phone({ button: thread.control('Mark thread read') });
    assert(done.content.includes('1 reply for me'));
  } finally {
    await c.close();
  }
  assert.equal((await cli('unread', name, path)).unread, 1);
  assert.equal((await cli('mark-read', name, worker.receipt)).channels, 1);
  assert.equal((await cli('unread', name, path)).unread, 0);
  await assert.rejects(s.markRead(reader, name, worker.receipt), /unavailable/);
  const pending = await s.unread({ reader, name, path });
  assert.deepEqual([pending.unread, pending.forMe, pending.threads], [1, 1, 1]);
  assert((await s.download({ reader, name, path, messageId: attachmentMessage, fileId: file, post })).bytes.equals(patch));
  await s.revoke({ reader, name, id: grant.id, request: 'read-revoke' });
  await assert.rejects(cli('unread', name, path), /unavailable/);
  await assert.rejects(cli('mark-read', name, worker.receipt), /unavailable/);
  assert(!JSON.stringify(board.tasks.events(0, task)).includes(marker));
  assert.equal(
    store.db.query<{ n: number }, [string]>('SELECT count(*) n FROM outbox WHERE instr(payload,?)').get(marker)!.n,
    0
  );
  return {
    task,
    post,
    board: name,
    path,
    target,
    root,
    file,
    attachmentMessage,
    latest,
    ownerReceipt: pending.receipt,
    workerReceipt: worker.receipt,
    bytes: patch.length,
    sha256: createHash('sha256').update(patch).digest('hex'),
    checkedPosts: await verifyPrivateForumBodies(rest, post, [marker])
  };
}
