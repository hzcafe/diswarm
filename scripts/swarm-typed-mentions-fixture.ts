import { boardCommands, credentialCommands } from './board-cli-fixture.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { REST } from 'discord.js';
import type { Config } from '../src/config.js';
import type { Store } from '../src/store.js';
import { type BoardService } from '../src/board-service.js';
import { openBoardConnection } from '../src/board-connect.js';
import { boardPrincipal } from '../src/board-authority.js';
import { interactSpaces } from '../src/discord-spaces.js';
import { chatDevice, verifyPrivateForumBodies } from './swarm-chat-fixture.js';

export async function verifyForumTypedMentions({ board, store, config, rest, post, owner, name, task, agent, patch }: {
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
    const lane = 'names/review-' + task.slice(0, 8);
  const phone = chatDevice({
    invoke: (i) => interactSpaces(i, board, config),
    guild: config.guildId,
    forum: config.boardForumId!,
    channel: post,
    owner,
  });
  const key = join(config.stateDir, 'replacement-agent.key');
  const cli = credentialCommands(boardCommands(config.stateDir), key, 'space');
  const marker = 'Private typed mention ' + task;
    const target = 'agent:' + agent;
  const workerName = store.db
    .query<{ name: string }, string[]>('SELECT name FROM board_agents WHERE forum=? AND agent=?')
    .get(config.boardForumId!, agent)!.name;
  const hash = createHash('sha256').update(patch).digest('hex');
  await spaces.channel({ reader, name, path: lane, privateChannel: true, request: 'names-review' });
  const grant = await spaces.grant({ reader, name, pattern: lane, target, rights: 'writer', request: 'names-worker' });
  assert.deepEqual((await spaces.candidates({ reader, name, path: lane, search: workerName })).items, []);
  const channel = await phone({ command: 'space', strings: { board: name, path: lane } });
  const compose = await phone({ button: channel.control('Write') });
  const send = () =>
    phone({
      submit: compose.modal!.custom_id,
      id: 'typed-worker-post',
      fields: { body: marker + ' @' + workerName + ' ' + hash }
    });
  await send();
  await send();
  const notices = (await cli('mentions', name, lane)).items;
  assert.equal(notices.length, 1);
  const received = notices[0];
  const original = await cli('read-mention', name, lane, received.message, String(received.version));
  assert(original.text.includes('@[' + boardPrincipal(target) + ']') && original.text.includes(hash));
  const [ownerName] = await board.directoryNames('actor', owner);
  assert(ownerName, 'A current guild display name is needed for the return mention.');
  const conn = await openBoardConnection(config.stateDir, name, lane, key);
  let message: string; let file: string;
  try {
    const headers = { authorization: 'Bearer ' + conn.token };
    const upload = await fetch(conn.url + '/attachments', {
      method: 'POST',
      headers: { ...headers, 'x-board-filename': 'typed-review.patch' },
      body: Buffer.from(patch)
    });
    assert.equal(upload.status, 201);
    file = (await upload.json()).attachment.id;
    const r = await fetch(conn.url + '/messages', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        re: received.message,
        id: 'typed-answer',
        text: marker + ' @' + ownerName + ' reviewed patch',
        attachments: [file],
        noSync: true
      })
    });
    const answer = await r.json();
    assert(r.ok, JSON.stringify(answer.error));
    assert(
      answer.mentions.some(
        (m: { actor: { id: string } | null }) => m.actor?.id === boardPrincipal('discord:' + owner)
      )
    );
    message = answer.message.id;
  } finally {
    await conn.close();
  }
  const panel = await spaces.mentions({ reader, name, path: lane });
  assert.deepEqual(
    panel.items.map((m) => m.message),
    [message]
  );
  assert.deepEqual(Buffer.from((await spaces.download({ reader, name, path: lane, messageId: message, fileId: file })).bytes), patch);
  await spaces.revoke({ reader, name, id: grant.id, request: 'names-withdraw' });
  await assert.rejects(cli('mentions', name, lane), /unavailable/);
  await send();
  const rows = (await spaces.history({ reader, name, path: lane })).items;
  assert.deepEqual(
    rows.map((m) => m.id),
    [received.message, message]
  );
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
    lane,
    target,
    workerName,
    received: received.message,
    version: received.version,
    message,
    file,
    sha256: hash,
    bytes: patch.length,
    checkedPosts
  };
}
