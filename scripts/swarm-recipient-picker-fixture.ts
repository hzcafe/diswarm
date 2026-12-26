import { boardCommands, credentialCommands } from './board-cli-fixture.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { REST } from 'discord.js';
import type { Config } from '../src/config.js';
import type { Store } from '../src/store.js';
import { type BoardService } from '../src/board-service.js';
import { boardPrincipal } from '../src/board-authority.js';
import { openBoardConnection } from '../src/board-connect.js';
import { interactSpaces } from '../src/discord-spaces.js';
import { chatDevice, verifyPrivateForumBodies } from './swarm-chat-fixture.js';

export async function verifyForumRecipientPicker({ board, store, config, rest, post, owner, name, task, agent, patch }: {
  board: BoardService;
  store: Store;
  config: Config;
  rest: REST;
  post: string;
  owner: string;
  name: string;
  task: string;
  agent: string;
  patch: Uint8Array;
}) {
  const spaces = board.spaces!;
    const reader = { member: owner };
    const lane = 'picker/review-' + task.slice(0, 8);
    const target = 'agent:' + agent;
    const person = 'discord:' + owner;
  const phone = chatDevice({ invoke: (i) => interactSpaces(i, board, config), guild: config.guildId, forum: config.boardForumId!, channel: post, owner });
  const key = join(config.stateDir, 'replacement-agent.key');
  const cli = credentialCommands(boardCommands(config.stateDir), key, 'space');
  const marker = 'Private picker ' + task;
    const sha256 = createHash('sha256').update(patch).digest('hex');
  await spaces.channel({ reader, name, path: lane, privateChannel: true, request: 'picker-lane' });
  const grant = await spaces.grant({ reader, name, pattern: lane, target, rights: 'writer', request: 'picker-grant' });
  const workerName = store.db
    .query<{ name: string }, string[]>('SELECT name FROM board_agents WHERE forum=? AND agent=?')
    .get(config.boardForumId!, agent)!.name;
  assert.deepEqual((await spaces.candidates({ reader, name, path: lane, search: workerName })).items, []);
  await spaces.memberChange({ reader, name, path: lane, target, join: true, edit: { expected: 0, request: 'picker-join' } });
  const channel = await phone({ command: 'space', strings: { board: name, path: lane } });
  const list = await phone({ button: channel.control('Mention someone') });
  const firstSearch = await phone({ button: list.control('Search recipients') });
  const results = await phone({ submit: firstSearch.modal!.custom_id, fields: { query: workerName } });
  const pick = await phone({ select: results.control('Choose a recipient'), values: ['0'] });
  assert(pick.content.includes(workerName));
  const compose = await phone({ button: pick.control('Write message') });
  const send = () =>
    phone({ submit: compose.modal!.custom_id, id: 'known-picker-submit', fields: { body: marker + ' ' + sha256 } });
  await send();
  const [received] = (await cli('mentions', name, lane)).items;
  assert.equal(received.reason, 'direct');
  const original = await cli('read-mention', name, lane, received.message, String(received.version));
  assert(original.text.includes(marker) && original.text.includes('@[' + boardPrincipal(target) + ']'));
  const conn = await openBoardConnection(config.stateDir, name, lane, key);
  let file: string; let message: string;
  try {
    const headers = { authorization: 'Bearer ' + conn.token };
    const upload = await fetch(conn.url + '/attachments', {
      method: 'POST',
      headers: { ...headers, 'x-board-filename': 'recipient-review.patch' },
      body: Buffer.from(patch)
    });
    assert(upload.ok);
    file = (await upload.json()).attachment.id;
    const share = await fetch(conn.url + '/messages', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: lane,
        id: 'picker-file',
        text: marker + ' reviewed file',
        attachments: [file],
        noSync: true
      })
    });
    assert(share.ok);
    message = (await share.json()).message.id;
  } finally {
    await conn.close();
  }
  const lookup = await cli('candidates', name, lane, owner);
  assert.deepEqual(
    lookup.items.map((m: { target: string }) => m.target),
    [person]
  );
  const answer = await cli(
    'mention',
    name,
    lane,
    person,
    marker + ' file #' + message,
    '--request-id',
    'picker-answer'
  );
  assert.equal((await spaces.mentions({ reader, name, path: lane })).items[0]?.message, answer.id);
  const actual = (await spaces.download({ reader, name, path: lane, messageId: message, fileId: file })).bytes;
  assert.equal(createHash('sha256').update(actual).digest('hex'), sha256);
  await spaces.memberChange({ reader, name, path: lane, target, join: false, edit: { expected: 1, request: 'picker-left' } });
  const stale = await phone({
    submit: compose.modal!.custom_id,
    id: 'new-stale-picker',
    fields: { body: marker + ' stale' }
  });
  assert(stale.content.includes('recipient is unavailable'), stale.content);
  await send();
  assert.deepEqual(
    (await cli('mentions', name, lane)).items.map((m: { message: string }) => m.message),
    [received.message]
  );
  assert.deepEqual(
    (await spaces.history({ reader, name, path: lane })).items.map((m) => m.id),
    [received.message, message, answer.id]
  );
  await spaces.revoke({ reader, name, id: grant.id, request: 'withdraw-picker' });
  await assert.rejects(cli('candidates', name, lane, owner), /unavailable/);
  assert(!JSON.stringify(board.tasks.events(0, task)).includes(marker));
  assert.equal(
    store.db.query<{ n: number }, [string]>('SELECT count(*) AS n FROM outbox WHERE instr(payload,?)').get(marker)!.n,
    0
  );
  const checkedPosts = await verifyPrivateForumBodies(rest, post, [marker]);
  return {
    task,
    post,
    board: name,
    lane,
    target,
    person,
    workerName,
    received: received.message,
    version: received.version,
    answer: answer.id,
    message,
    file,
    sha256,
    bytes: actual.length,
    checkedPosts
  };
}
