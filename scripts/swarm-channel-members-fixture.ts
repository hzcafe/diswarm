import { boardCommands, credentialCommands } from './board-cli-fixture.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { REST } from 'discord.js';
import { type BoardService } from '../src/board-service.js';
import { openBoardConnection } from '../src/board-connect.js';
import { interactSpaces } from '../src/discord-spaces.js';
import type { Config } from '../src/config.js';
import type { Store } from '../src/store.js';
import { chatDevice, verifyPrivateForumBodies } from './swarm-chat-fixture.js';

export async function verifyForumChannelMembers({ board, store, config, rest, post, owner, name, task, agent, patch }: {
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
  const viewer = { member: owner };
    const spaces = board.spaces!;
    const lane = 'members/review-' + task.slice(0, 8);
    const target = 'agent:' + agent;
    const creator = 'discord:' + owner;
  const phone = chatDevice({ invoke: (i) => interactSpaces(i, board, config), guild: config.guildId, forum: config.boardForumId!, channel: post, owner });
  const open = async () => {
    const channel = await phone({ command: 'space', strings: { board: name, path: lane } });
    const info = await phone({ button: channel.control('Channel info') });
    return phone({ button: info.control('Members') });
  };
  const key = join(config.stateDir, 'replacement-agent.key');
  const cli = credentialCommands(boardCommands(config.stateDir), key, 'space');
  await spaces.channel({ reader: viewer, name, path: lane, privateChannel: true, request: 'member-lane' });
  const grant = await spaces.grant({ reader: viewer, name, pattern: lane, target, rights: 'writer', request: 'participate' });
  const conn = await openBoardConnection(config.stateDir, name, lane, key);
  const headers = { authorization: 'Bearer ' + conn.token };
    const marker = 'Private member evidence ' + task;
  const sha256 = createHash('sha256').update(patch).digest('hex');
  const send = async (body: unknown) => {
    const response = await fetch(conn.url + '/messages', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    assert(response.ok, await response.clone().text());
    return (await response.json()).message.id as string;
  };
  try {
    assert.deepEqual(
      (await cli('members', name, lane)).items.map((m: { actor: string }) => m.actor),
      [creator]
    );
    const upload = await fetch(conn.url + '/attachments', {
      method: 'POST',
      headers: { ...headers, 'x-board-filename': 'review.patch' },
      body: Buffer.from(patch)
    });
    assert(upload.ok);
    const file = (await upload.json()).attachment.id;
    assert.equal((await cli('members', name, lane)).self.joined, false);
    const body = { channel: lane, text: marker, id: 'membership-' + task, attachments: [file], noSync: true };
    const message = await send(body);
    const first = (await cli('members', name, lane)).items.find((m: { actor: string }) => m.actor === target);
    assert(first && first.version === 1 && first.addedBy === target);
    const remove = async () => {
      const current = await open();
      assert(current.content.includes(agent));
      return phone({ select: current.control('Remove a member'), values: ['0'] });
    };
    const preview = await remove();
    const removed = await phone({ button: preview.control('Confirm removal') });
    assert(!removed.content.includes(agent));
    assert.equal(await send(body), message);
    assert.deepEqual((await cli('members', name, lane)).self, { actor: target, joined: false, version: 2 });
    const fresh = await send({
      channel: lane,
      text: marker + ' follow-up',
      id: 'membership-next-' + task,
      noSync: true
    });
    assert((await phone({ button: preview.control('Confirm removal') })).content.includes('Membership changed'));
    const v3 = (await cli('members', name, lane)).self;
    assert(v3.joined && v3.version === 3);
    const leave = () => cli('member-remove', name, lane, target, '3', '--request-id', 'leave-after-review');
    assert.equal((await leave()).version, 4);
    assert.equal((await leave()).version, 4);
    const add = await phone({ button: (await open()).control('Add member') });
    const confirm = await phone({ submit: add.modal!.custom_id, fields: { target } });
    const invited = await phone({ button: confirm.control('Confirm add') });
    assert(invited.content.includes(agent));
    const roster = await cli('members', name, lane);
    assert(
      roster.items.some(
        (m: { actor: string; addedBy: string; version: number }) =>
          m.actor === target && m.version === 5 && m.addedBy === creator
      )
    );
    const downloaded = await fetch(conn.url + '/attachments/' + file, { headers });
    assert(
      downloaded.ok &&
        createHash('sha256')
          .update(new Uint8Array(await downloaded.arrayBuffer()))
          .digest('hex') === sha256
    );
    await spaces.revoke({ reader: viewer, name, id: grant.id, request: 'withdraw-member-access' });
    assert(!(await open()).content.includes(agent));
    await assert.rejects(cli('members', name, lane), /unavailable/);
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
      agent,
      target,
      creator,
      message,
      fresh,
      file,
      bytes: patch.byteLength,
      sha256,
      version: 5,
      firstAddedAt: first.addedAt,
      checkedPosts
    };
  } finally {
    await conn.close();
  }
}
