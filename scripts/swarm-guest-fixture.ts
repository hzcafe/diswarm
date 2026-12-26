import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type BoardService, boardCli } from '../src/board-service.js';
import { openBoardConnection } from '../src/board-connect.js';
import { interactGuests } from '../src/discord-guests.js';
import type { Config } from '../src/config.js';
import { chatDevice } from './swarm-chat-fixture.js';

export async function verifyForumGuests(
  board: BoardService,
  config: Config,
  post: string,
  manager: string,
  owner: string,
  proof: {
    task: string;
    board: string;
    path: string;
    protocol?: { reply: string; file: string };
    reviewedPatchSha256: string;
  },
  candidate: Buffer
) {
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
    chatDevice(
      async (input) => {
        if (input.isButton() || input.isChatInputCommand()) await interactGuests(input, board);
      },
      config.guildId,
      board.tasks.forum,
      post,
      id
    );
  const change = async (id: string, target: string, action: string, label: string, lane?: string) => {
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
    assert((await ui({ button })).embeds[0]?.description.includes('Confirmed'));
    return button;
  };
  await spaces.channel(founder, name, second, false, 'guest-retained-channel');
  await spaces.channel(founder, name, hidden, false, 'guest-hidden-channel');
  await spaces.post(founder, name, hidden, 'Uninvited fixture lane', 'guest-hidden-message');
  await spaces.grant(founder, name, '*', member, 'writer', 'guest-member-before');
  await spaces.grant(founder, name, '*', actor, 'writer', 'guest-agent-before');
  await change(manager, member, 'restrict', 'Designate guest');
  assert.deepEqual((await spaces.list(guest)).items, []);
  assert.deepEqual((await cli(key, 'space', 'list')).items, []);
  for (const lane of [path, second]) {
    await change(manager, member, 'invite-write', 'Invite to write', lane);
    await change(owner, actor, 'invite-write', 'Invite to write', lane);
  }
  assert.deepEqual((await cli(key, 'space', 'channels', name)).items.sort(), [path, second].sort());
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
    await change(manager, member, 'withdraw', 'Withdraw invitation', path);
    assert(!(await parked).ok);
    assert(!(await req(conn, '/attachments/' + protocol.file)).ok);
    assert((await req(live, '/channels')).ok);
    await assert.rejects(
      cli(key, 'space', 'file', name, path, protocol.reply, protocol.file, '--output', attachment + '.withdrawn'),
      /unavailable/i
    );
    await change(manager, member, 'invite-read', 'Invite to read', path);
    assert(!(await req(conn, '/me')).ok);
    await change(owner, actor, 'invite-read', 'Invite to read', path);
    assert((await req(conn, '/me')).ok);
    await assert.rejects(cli(key, 'space', 'post', name, path, 'reader write'), /unavailable/i);
    await change(manager, member, 'withdraw', 'Withdraw invitation', path);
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
