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

export async function verifyForumReferences({ board, store, config, rest, post, owner, name, task, agent, patch }: {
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
  const spaces = board.spaces!;
    const reader = { member: owner };
    const target = 'agent:' + agent;
  const source = 'notes/start-' + task.slice(0, 8);
    const destination = 'notes/review-' + task.slice(0, 8);
  const marker = 'Private channel reference ' + task;
    const sha256 = createHash('sha256').update(patch).digest('hex');
  const key = join(config.stateDir, 'replacement-agent.key');
  const cli = credentialCommands(boardCommands(config.stateDir), key, 'space');
  for (const p of [source, destination]) await spaces.channel({ reader, name, path: p, privateChannel: true, request: 'ref-' + p });
  const sourceGrant = await spaces.grant({ reader, name, pattern: source, target, rights: 'reader', request: 'ref-source' });
  const destGrant = await spaces.grant({ reader, name, pattern: destination, target, rights: 'writer', request: 'ref-dest' });
  const { id: root } = await spaces.post({ reader, name, path: destination, text: marker + ' reviewed file', request: 'ref-root' });
  const c = await openBoardConnection(config.stateDir, name, destination, key);
  let file: string; let message: string;
  try {
    const headers = { authorization: 'Bearer ' + c.token };
    const upload = await fetch(c.url + '/attachments', {
      method: 'POST',
      headers: { ...headers, 'x-board-filename': 'reviewed-reference.patch' },
      body: Buffer.from(patch)
    });
    assert(upload.ok);
    file = (await upload.json()).attachment.id;
    const send = await fetch(c.url + '/messages', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        re: root,
        text: marker + ' ' + sha256,
        attachments: [file],
        noSync: true,
        id: 'ref-reply'
      })
    });
    assert(send.ok);
    message = (await send.json()).message.id;
  } finally {
    await c.close();
  }
  const body = marker + ' #' + destination + ' and [reviewed patch](#msg/' + message + ')';
  const { id } = await spaces.post({ reader, name, path: source, text: body, request: 'ref-post' });
  const phone = chatDevice({
    invoke: (i) => interactSpaces(i, board, config),
    guild: config.guildId,
    forum: config.boardForumId!,
    channel: post,
    owner,
  });
  const src = await phone({ command: 'space', strings: { board: name, path: source } });
  const original = await phone({ select: src.control('Open a message'), values: ['0'] });
  const choices = await phone({ button: original.control('Links in message') });
  const select = choices.control('Open a linked destination');
  const channel = await phone({ select, values: ['0'] });
  assert(channel.content.includes(destination));
  const back = await phone({ button: channel.control('Source message') });
  assert.equal(back.embeds[0]!.description, body);
  const reply = await phone({ select, values: ['1'] });
  const download = await phone({ select: reply.control('Download a file'), values: ['0'] });
  assert.deepEqual(Buffer.from(download.files[0]!.attachment), patch);
  const links = (await cli('references', name, source, id)).items;
  assert.deepEqual(
    links.map((r: { path: string; message?: string }) => [r.path, r.message]),
    [
      [destination, undefined],
      [destination, message]
    ]
  );
  const followed = await cli('open-reference', name, source, id, links[1].key);
  assert.equal(followed.message.id, message);
  assert.equal(followed.message.attachments[0].id, file);
  await spaces.revoke({ reader, name, id: destGrant.id, request: 'ref-withdraw-dest' });
  assert.equal((await cli('message', name, source, id)).text, body);
  assert.deepEqual((await cli('references', name, source, id)).items, []);
  await assert.rejects(cli('open-reference', name, source, id, links[0].key), /unavailable/);
  await spaces.grant({ reader, name, pattern: destination, target, rights: 'reader', request: 'ref-restore-dest' });
  await spaces.revoke({ reader, name, id: sourceGrant.id, request: 'ref-withdraw-source' });
  assert.equal((await cli('message', name, destination, message)).attachments[0].id, file);
  await assert.rejects(cli('open-reference', name, source, id, links[1].key), /unavailable/);
  assert(!JSON.stringify(board.tasks.events(0, task)).includes(marker));
  assert.equal(
    store.db.query<{ n: number }, [string]>('SELECT count(*) n FROM outbox WHERE instr(payload,?)').get(marker)!.n,
    0
  );
  const checkedPosts = await verifyPrivateForumBodies(rest, post, [marker]);
  return {
    task,
    post,
    board: name,
    source,
    destination,
    target,
    id,
    message,
    file,
    sha256,
    bytes: patch.length,
    checkedPosts,
    workerReference: links[1].key
  };
}
