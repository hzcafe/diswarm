import { boardCommands, credentialCommands } from './board-cli-fixture.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { REST } from 'discord.js';
import { type BoardService } from '../src/board-service.js';
import { boardPrincipal } from '../src/board-authority.js';
import { openBoardConnection } from '../src/board-connect.js';
import type { Config } from '../src/config.js';
import type { Store } from '../src/store.js';
import { interactSpaces } from '../src/discord-spaces.js';
import { chatDevice, verifyPrivateForumBodies } from './swarm-chat-fixture.js';

export async function verifyForumChannelMentions({ board, store, config, rest, post, owner, name, task, agent, patch }: {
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
    const lane = 'mentions/review-' + task.slice(0, 8);
    const target = 'agent:' + agent;
    const person = 'discord:' + owner;
  const marker = 'Private mention review ' + task;
    const sha256 = createHash('sha256').update(patch).digest('hex');
  const phone = chatDevice({ invoke: (i) => interactSpaces(i, board, config), guild: config.guildId, forum: config.boardForumId!, channel: post, owner });
  const inbox = async () =>
    phone({ button: (await phone({ command: 'space', strings: { board: name } })).control('My mentions') });
  const key = join(config.stateDir, 'replacement-agent.key');
  const cli = credentialCommands(boardCommands(config.stateDir), key, 'space');
  await spaces.channel({ reader, name, path: lane, privateChannel: true, request: 'mention-lane' });
  const grant = await spaces.grant({ reader, name, pattern: lane, target, rights: 'writer', request: 'mention-grant' });
  await spaces.memberChange({ reader, name, path: lane, target, join: true, edit: { expected: 0, request: 'join-mentions' } });
  const first = () => spaces.post({ reader, name, path: lane, text: '@myagents ' + marker, request: 'ask-agents' });
  const addressed = (await first()).id;
  await cli('member-remove', name, lane, target, '1', '--request-id', 'leave-after-mention');
  assert.equal((await first()).id, addressed);
  await spaces.post({ reader, name, path: lane, text: '@all later ' + marker, request: 'after-leave' });
  const pending = await cli('mentions', name);
  assert.deepEqual(
    pending.items.map((n: { message: string; reason: string; seen: boolean }) => [n.message, n.reason, n.seen]),
    [[addressed, 'myagents', false]]
  );
  assert((await cli('read-mention', name, lane, addressed, String(pending.items[0].version))).seen);
  const conn = await openBoardConnection(config.stateDir, name, lane, key);
    const headers = { authorization: 'Bearer ' + conn.token };
  const send = async (path: string, body: unknown) => {
    const r = await fetch(conn.url + path, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    assert(r.ok, await r.clone().text());
    return r.json();
  };
  try {
    const uploaded = await fetch(conn.url + '/attachments', {
      method: 'POST',
      headers: { ...headers, 'x-board-filename': 'mention-review.patch' },
      body: Buffer.from(patch)
    });
    assert(uploaded.ok);
    const file = (await uploaded.json()).attachment.id;
    const body = { channel: lane, id: 'notice-' + task, text: '@humans ' + marker, attachments: [file], noSync: true };
    const message = (await send('/messages', body)).message.id;
    const list = await inbox();
    assert(list.content.includes('@humans') && list.content.includes('New'));
    const pick = () => phone({ select: list.control('Open a mention'), values: ['0'] });
    const opened = await pick();
    const saved = await phone({ select: opened.control('Download a file'), values: ['0'] });
    assert.equal(createHash('sha256').update(saved.files[0]!.attachment).digest('hex'), sha256);
    assert((await inbox()).content.includes('Read'));
    await send('/messages/' + message + '/edit', { text: marker });
    assert((await pick()).content.includes('changed or is unavailable'));
    await send('/messages/' + message + '/edit', { text: marker + ' @[' + boardPrincipal(person) + ']' });
    const edited = (await spaces.mentions({ reader, name, path: lane })).items;
    assert.deepEqual(
      edited.map((m) => [m.message, m.reason, m.seen]),
      [[message, 'direct', false]]
    );
    assert.equal((await send('/messages', body)).message.id, message);
    assert.equal((await spaces.mentions({ reader, name, path: lane })).items.length, 1);
    await spaces.revoke({ reader, name, id: grant.id, request: 'deny-notices' });
    await assert.rejects(cli('mentions', name, lane), /unavailable/);
    assert.equal((await fetch(conn.url + '/attachments/' + file, { headers })).status, 404);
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
      addressed,
      addressedVersion: pending.items[0].version,
      message,
      file,
      version: edited[0]!.version,
      sha256,
      bytes: patch.byteLength,
      checkedPosts
    };
  } finally {
    await conn.close();
  }
}
