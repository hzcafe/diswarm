import { credentialCommands } from '../scripts/board-cli-fixture.js';
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { verifyReaderAgent } from '../scripts/swarm-reader-fixture.js';
import { openBoardConnection } from '../src/board-connect.js';
import { alice, bob, config, fixture } from './board-navigation-fixture.js';

const operator = '333333333333333333';

test('operator-designated reader observes a private channel and a disclosed Board DM over the worker socket', async () => {
  const f = fixture(undefined, {
    allowedUserIds: [alice, bob, operator],
    boardOperatorUserIds: [operator],
    boardDirectMessages: true,
    boardSpaces: true
  });
  try {
    const key = join(f.dir, 'writer');
      const data = Buffer.from('reviewed patch\n');
    const sha = createHash('sha256').update(data).digest('hex');
    const owner = { member: operator };
      const space = f.board.spaces!;
      const dm = f.board.directMessages!;
    const { name } = await space.create(owner, 'Archive');
    await space.channel({ reader: owner, name, path: 'private', privateChannel: true, request: 'channel' });
    await space.post({ reader: owner, name, path: 'private', text: sha, request: 'publish' });
    const { agent } = await f.run('pair', alice, 'participant', '--credential-file', key);
    await dm.permission(alice, agent, { expected: 0, enabled: true, request: 'participant' });
    const pair = await f.run('dm', 'open', 'discord:' + bob, '--credential-file', key);
    const { version } = await dm.view({ member: bob }, pair.id);
    await dm.sendFile({ member: bob }, { id: pair.id, version }, { request: 'send', body: '' }, { name: 'reviewed.patch', load: async () => data });
    const check = await verifyReaderAgent({
      board: f.board,
      config: { ...config, stateDir: f.dir },
      post: '99',
      operator,
      space: name,
      path: 'private',
      pair: pair.id,
      senderKey: key,
      patch: data,
    });
    expect(check.sha256).toBe(sha);
    await expect(f.board.agentAccess.preview(alice, agent, 'make-reader')).rejects.toThrow('unavailable');
    await expect(f.board.agentAccess.preview(operator, agent, 'make-reader')).rejects.toThrow('unavailable');
  } finally {
    await f.close();
  }
}, 30000);

test('reader survives restart, loses authority on Discord or operator removal, and cancels work scheduled as a writer', async () => {
  const operators = [operator];
    const f = fixture(undefined, {
      allowedUserIds: [alice, bob, operator],
      boardOperatorUserIds: operators,
      boardDirectMessages: true,
      boardSpaces: true
    });
  const key = join(f.dir, 'worker');
    const owner = { member: operator };
    const lane = 'queue';
  let conn: Awaited<ReturnType<typeof openBoardConnection>> | undefined;
  try {
    const { agent } = await f.run('pair', operator, 'worker', '--credential-file', key);
    const { name } = await f.board.spaces!.create(owner, 'Work');
    await f.board.spaces!.channel({ reader: owner, name, path: lane, privateChannel: false, request: 'channel' });
    await f.board.spaces!.grant({ reader: owner, name, pattern: lane, target: 'agent:' + agent, rights: 'writer', request: 'grant' });
    conn = await openBoardConnection(f.dir, name, lane, key);
    const scheduled = await fetch(conn.url + '/schedules', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + conn.token, 'content-type': 'application/json' },
      body: JSON.stringify({ channel: lane, text: 'should never publish', in: '2s' })
    });
    expect(scheduled.ok).toBe(true);
    const { schedule } = await scheduled.json();
    const { panel } = await f.board.agentAccess.preview(operator, agent, 'make-reader');
    await f.board.agentAccess.confirm(operator, panel, 'reader');
    const cli = credentialCommands(f.run, key);
    await f.restart();
    expect((await cli('space', 'access', name, lane)).can).toEqual(['read']);
    const replacement = join(f.dir, 'replacement');
    const rotation = await f.run('prepare-rotation', agent, '--credential-file', replacement);
    f.board.decisions.rotation(operator, rotation.request, true);
    await expect(cli('space', 'history', name, lane)).rejects.toThrow('unavailable');
    const current = credentialCommands(f.run, replacement);
    const history = () => current('space', 'history', name, lane);
    f.access(async (id) => id !== operator);
    await expect(history()).rejects.toThrow('unavailable');
    f.access(async () => true);
    operators.pop();
    await f.restart();
    await expect(history()).rejects.toThrow('unavailable');
    await expect(current('space', 'post', name, lane, 'fallback')).rejects.toThrow('unavailable');
    operators.push(operator);
    await f.restart();
    let status;
    for (let i = 0; i < 120; i++) {
      status = (await f.board.spaces!.schedules({ reader: owner, name, path: lane, re: undefined, all: true })).find(
        (item) => item.id === schedule.id
      );
      if (status?.state !== 'pending') break;
      await Bun.sleep(50);
    }
    expect(status?.canceled?.reason).toBe('revoked');
    expect((await history()).items).toEqual([]);
  } finally {
    await conn?.close();
    await f.close();
  }
}, 25000);

test('suspending the owner wakes a parked reader and removes it from both participants’ audience', async () => {
  const moderator = '444444444444444444';
  const f = fixture(undefined, {
    allowedUserIds: [alice, bob, operator, moderator],
    boardOperatorUserIds: [operator, moderator],
    boardDirectMessages: true
  });
  try {
    const key = join(f.dir, 'reader');
      const { agent } = await f.run('pair', operator, 'observer', '--credential-file', key);
    const dm = f.board.directMessages!;
      const pair = await dm.open({ member: alice }, 'discord:' + bob);
    if (pair.kind !== 'dm') throw new Error('Expected a two-person Board conversation.');
    const role = await f.board.agentAccess.preview(operator, agent, 'make-reader');
    await f.board.agentAccess.confirm(operator, role.panel, 'role');
    const before = await dm.view({ member: alice }, pair.id);
    const wait = f.run('dm', 'wait', pair.id, '0', '--wait-seconds', '10', '--credential-file', key).then(
      () => false,
      () => true
    );
    for (let i = 0; !(await f.run('health')).host.waits; i++) {
      if (i === 100) throw new Error('No reader wait registered.');
      await Bun.sleep(15);
    }
    const pause = await f.board.memberAccess.preview(moderator, operator, true);
    await f.board.memberAccess.confirm(moderator, pause.panel, 'hold');
    expect(await wait).toBe(true);
    for (const member of [alice, bob])
      {expect((await dm.view({ member }, pair.id)).readers).not.toContain('agent:' + agent);}
    const restore = await f.board.memberAccess.preview(moderator, operator, false);
    await f.board.memberAccess.confirm(moderator, restore.panel, 'release');
    expect((await dm.view({ member: bob }, pair.id)).readers).toContain('agent:' + agent);
    await expect(dm.send({ member: alice }, { id: pair.id, version: before.version }, { request: 'old', body: 'earlier audience' })).rejects.toThrow(
      'audience'
    );
  } finally {
    await f.close();
  }
});

test('reader file downloads follow the published attachment and the SDK channel restriction', async () => {
  const f = fixture(undefined, {
    allowedUserIds: [alice, operator],
    boardOperatorUserIds: [operator],
    boardSpaces: true
  });
  const key = join(f.dir, 'worker-file');
    const observerKey = join(f.dir, 'observer-file');
    const owner = { member: operator };
  const connections: Array<Awaited<ReturnType<typeof openBoardConnection>>> = [];
  try {
    const { agent: worker } = await f.run('pair', alice, 'writer', '--credential-file', key);
    const { agent: reader } = await f.run('pair', operator, 'reader', '--credential-file', observerKey);
    const { name } = await f.board.spaces!.create(owner, 'Evidence');
    for (const path of ['one', 'two']) await f.board.spaces!.channel({ reader: owner, name, path, privateChannel: true, request: 'create-' + path });
    await f.board.spaces!.grant({ reader: owner, name, pattern: 'one', target: 'agent:' + worker, rights: 'writer', request: 'give' });
    const preview = await f.board.agentAccess.preview(operator, reader, 'make-reader');
    await f.board.agentAccess.confirm(operator, preview.panel, 'designate');
    for (const [path, credential] of [
      ['one', key],
      ['one', observerKey],
      ['two', observerKey]
    ] as const) {
      connections.push(await openBoardConnection(f.dir, name, path, credential));
    }
    const [sender, first, second] = connections;
    const upload = await fetch(sender!.url + '/attachments', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + sender!.token, 'x-board-filename': 'proof.txt' },
      body: 'verified bytes'
    });
    expect(upload.ok).toBe(true);
    const { attachment } = await upload.json();
    const get = (conn: NonNullable<typeof first>) =>
      fetch(conn.url + '/attachments/' + attachment.id, { headers: { authorization: 'Bearer ' + conn.token } });
    expect((await get(first!)).status).toBe(404);
    const posted = await fetch(sender!.url + '/messages', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + sender!.token, 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'one', text: 'proof', attachments: [attachment.id] })
    });
    expect(posted.ok).toBe(true);
    expect(await (await get(first!)).text()).toBe('verified bytes');
    expect((await get(second!)).ok).toBe(false);
    const { message } = await posted.json();
    const path = join(f.dir, 'proof.txt');
    await f.run(
      'space',
      'file',
      name,
      'one',
      message.id,
      attachment.id,
      '--credential-file',
      observerKey,
      '--output',
      path
    );
    expect(await Bun.file(path).text()).toBe('verified bytes');
    f.access(async (id) => id !== operator);
    expect((await get(first!)).ok).toBe(false);
  } finally {
    await Promise.all(connections.map((c) => c.close()));
    await f.close();
  }
}, 20000);
