import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type BoardService, boardCli } from '../src/board-service.js';
import { openBoardConnection } from '../src/board-connect.js';
import { interactGuests } from '../src/discord-guests.js';
import type { Config } from '../src/config.js';
import { chatDevice } from './swarm-chat-fixture.js';

export async function verifyForumGuests({ board, config, post, manager, owner, proof, candidate }: {
  board: BoardService;
  config: Config;
  post: string;
  manager: string;
  owner: string;
  proof: {
    task: string;
    board: string;
    path: string;
    protocol?: { reply: string; file: string };
    reviewedPatchSha256: string;
  };
  candidate: Buffer;
}) {
  assert(proof.protocol);
  const { board: name, path, protocol } = proof;
    const second = 'guest-retained';
    const hidden = 'guest-hidden';
  const spaces = board.spaces!;
    const founder = { member: manager };
    const guest = { member: owner };
  const key = join(config.stateDir, 'guest-worker.key');
    const sibling = join(config.stateDir, 'guest-sibling.key');
  const cli = (file: string, ...args: string[]) =>
    boardCli(config.stateDir, [...args, '--credential-file', file]).then(JSON.parse);
  const first = await cli(key, 'pair', owner, 'guest-worker');
    const other = await cli(sibling, 'pair', owner, 'guest-sibling');
  const actor = 'agent:' + first.agent;
    const member = 'discord:' + owner;
  const phone = (id: string) =>
    chatDevice({
      invoke: async (input) => {
        if (input.isButton() || input.isChatInputCommand()) await interactGuests(input, board);
      },
      guild: config.guildId,
      forum: board.tasks.forum,
      channel: post,
      owner: id,
    });
  const change = async ({ id, target, action, label, lane }: {
    id: string;
    target: string;
    action: string;
    label: string;
    lane?: string;
  }) => {
    const ui = phone(id);
    const card = await ui({
      command: 'guest',
      strings: {
        board: name,
        action,
        ...(target.startsWith('agent:') ? { agent: target.slice(6) } : { member: target.slice(8) }),
        ...(lane ? { path: lane } : {})
      }
    });
    const button = card.control(label);
    assert((await ui({ button })).embeds[0]?.description!.includes('Confirmed'));
    return button;
  };
  await spaces.channel({ reader: founder, name, path: second, privateChannel: false, request: 'guest-retained-channel' });
  await spaces.channel({ reader: founder, name, path: hidden, privateChannel: false, request: 'guest-hidden-channel' });
  await spaces.post({ reader: founder, name, path: hidden, text: 'Uninvited fixture lane', request: 'guest-hidden-message' });
  await spaces.grant({ reader: founder, name, pattern: '*', target: member, rights: 'writer', request: 'guest-member-before' });
  await spaces.grant({ reader: founder, name, pattern: '*', target: actor, rights: 'writer', request: 'guest-agent-before' });
  await change({ id: manager, target: member, action: 'restrict', label: 'Designate guest' });
  assert.deepEqual((await spaces.list(guest)).items, []);
  assert.deepEqual((await cli(key, 'space', 'list')).items, []);
  for (const lane of [path, second]) {
    await change({ id: manager, target: member, action: 'invite-write', label: 'Invite to write', lane });
    await change({ id: owner, target: actor, action: 'invite-write', label: 'Invite to write', lane });
  }
  assert.deepEqual((await cli(key, 'space', 'channels', name)).items.toSorted(), [path, second].toSorted());
  assert.deepEqual((await cli(sibling, 'space', 'list')).items, []);
  const attachment = join(config.stateDir, 'guest-read-back.patch');
  await cli(key, 'space', 'file', name, path, protocol.reply, protocol.file, '--output', attachment);
  assert((await readFile(attachment)).equals(candidate));
  const conn = await openBoardConnection(config.stateDir, name, path, key);
    const live = await openBoardConnection(config.stateDir, name, second, key);
  try {
    const req = (c: typeof conn, url: string) =>
      fetch(c.url + url, { headers: { authorization: 'Bearer ' + c.token } });
    assert((await req(conn, '/attachments/' + protocol.file)).ok);
    assert(!(await req(live, '/attachments/' + protocol.file)).ok);
    const page = await (await req(conn, '/events')).json();
    const parked = req(conn, '/events?wait=15&after=' + page.cursor);
    for (let i = 0; !JSON.parse(await boardCli(config.stateDir, ['health'])).host.waits; i++) {
      if (i === 100) throw new Error('Guest event listener did not park.');
      await Bun.sleep(25);
    }
    await change({ id: manager, target: member, action: 'withdraw', label: 'Withdraw invitation', lane: path });
    assert(!(await parked).ok);
    assert(!(await req(conn, '/attachments/' + protocol.file)).ok);
    assert((await req(live, '/channels')).ok);
    await assert.rejects(
      cli(key, 'space', 'file', name, path, protocol.reply, protocol.file, '--output', attachment + '.withdrawn'),
      /unavailable/i
    );
    await change({ id: manager, target: member, action: 'invite-read', label: 'Invite to read', lane: path });
    assert(!(await req(conn, '/me')).ok);
    await change({ id: owner, target: actor, action: 'invite-read', label: 'Invite to read', lane: path });
    assert((await req(conn, '/me')).ok);
    await assert.rejects(cli(key, 'space', 'post', name, path, 'reader write'), /unavailable/i);
    await change({ id: manager, target: member, action: 'withdraw', label: 'Withdraw invitation', lane: path });
    await cli(
      key,
      'space',
      'post',
      name,
      second,
      'Guest verified ' + proof.reviewedPatchSha256,
      '--request-id',
      'guest-review'
    );
    return {
      task: proof.task,
      post,
      board: name,
      path,
      retained: second,
      hidden,
      owner,
      agent: first.agent,
      sibling: other.agent,
      message: protocol.reply,
      file: protocol.file,
      bytes: candidate.length,
      sha256: proof.reviewedPatchSha256,
      openWaitDenied: true,
      otherConnectionActive: true,
      ownerRejoinAloneDenied: true,
      withdrawn: true
    };
  } finally {
    await Promise.all([conn.close(), live.close()]);
  }
}
