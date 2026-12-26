import type { AutocompleteInteraction } from 'discord.js';
import { DiscordAdapter } from '../src/discord.js';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { fixture, alice, bob, forum, config } from './board-navigation-fixture.js';
import { verifyAgentAccess } from '../scripts/swarm-agent-access-fixture.js';
import { openBoardConnection } from '../src/board-connect.js';

const operator = '333333333333333333';
  const options = {
    allowedUserIds: [alice, bob, operator],
    boardOperatorUserIds: [operator],
    boardDirectMessages: true,
    boardSpaces: true
  };

test('moderator suspension, owner key replacement, stable receipts and restart through Discord controls and the worker socket', async () => {
  const f = fixture(undefined, options);
  try {
    const key = join(f.dir, 'worker');
      const other = join(f.dir, 'peer');
    const { agent } = await f.run('pair', alice, 'painter', '--credential-file', key);
    await f.run('pair', bob, 'reader', '--credential-file', other);
    const receipt = await verifyAgentAccess({
      board: f.board,
      config: { ...config, stateDir: f.dir },
      channel: forum,
      owner: alice,
      operator,
      agent,
      originalKey: key,
    });
    expect(receipt.activeKeyRestored).toBe(true);
    await expect(f.board.agentAccess.inspect(bob, agent)).rejects.toThrow('unavailable');
    await expect(f.board.agentAccess.preview(alice, agent, 'suspend', 'no')).rejects.toThrow('unavailable');
    const pause = await f.board.agentAccess.preview(alice, agent, 'disable');
    await f.board.agentAccess.confirm(alice, pause.panel, 'disable-1');
    const mod = await f.board.agentAccess.preview(operator, agent, 'suspend', 'moderator note');
    await f.board.agentAccess.confirm(operator, mod.panel, 'suspend-2');
    await expect(f.board.agentAccess.preview(alice, agent, 'enable')).rejects.toThrow('unavailable');
    expect((await f.board.agentAccess.inspect(alice, agent)).reason).toBeUndefined();
    await expect(f.run('pair', alice, 'PAINTER', '--credential-file', join(f.dir, 'other'))).rejects.toThrow();
    await f.restart();
    const activeKey = join(f.dir, 'reinstated.key');
    await expect(f.run('presence', '--credential-file', activeKey)).rejects.toThrow();
    await expect(f.run('presence', '--credential-file', other)).resolves.toBeDefined();
    const lift = await f.board.agentAccess.preview(operator, agent, 'reinstate');
    expect((await f.board.agentAccess.confirm(operator, lift.panel, 'lift')).disabled).toBe(true);
    await expect(f.run('presence', '--credential-file', activeKey)).rejects.toThrow();
    const enable = await f.board.agentAccess.preview(alice, agent, 'enable');
    await f.board.agentAccess.confirm(alice, enable.panel, 'enable-1');
    await expect(f.board.agentAccess.confirm(alice, pause.panel, 'stale-copy')).rejects.toThrow('changed');
    await expect(f.run('presence', '--credential-file', activeKey)).resolves.toBeDefined();
    await expect(f.run('presence', '--credential-file', key)).rejects.toThrow();
  } finally {
    await f.close();
  }
});

test.each(['agent', 'owner'] as const)('suspending the %s wakes peers, invalidates uploads, and cancels scheduled delivery on an existing SDK connection', async (subject) => {
  const f = fixture(undefined, options);
  const key = join(f.dir, 'agent');
  let connection: Awaited<ReturnType<typeof openBoardConnection>> | undefined;
  try {
    const { agent } = await f.run('pair', bob, 'peer', '--credential-file', key);
    const dm = f.board.directMessages!;
      const owner = { member: operator };
    await dm.permission(bob, agent, { expected: 0, enabled: true, request: 'allow' });
    const peerKey = join(f.dir, 'other-agent');
    const peer = await f.run('pair', alice, 'other', '--credential-file', peerKey);
    await dm.permission(alice, peer.agent, { expected: 0, enabled: true, request: 'allow-peer' });
    const pair = await f.run('dm', 'open', 'agent:' + agent, '--credential-file', peerKey);
    const v = await f.run('dm', 'read', pair.id, '--credential-file', peerKey);
    const space = await f.board.spaces!.create(owner, 'Scheduling');
      const lane = 'queue';
    await f.board.spaces!.grant({ reader: owner, name: space.name, pattern: lane, target: 'agent:' + agent, rights: 'writer', request: 'grant' });
    connection = await openBoardConnection(f.dir, space.name, lane, key);
    const call = (path: string, body?: unknown) =>
      fetch(connection!.url + path, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + connection!.token, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined
      });
    const started = Promise.withResolvers<void>();
      const bytes = Promise.withResolvers<Buffer>();
    const buffered = dm
      .sendFile(
        { credential: (await Bun.file(peerKey).text()).trim() },
        { id: pair.id, version: v.version },
        { request: 'upload', body: '' },
        {
          name: 'receipt.patch',
          load: async () => {
            started.resolve();
            return bytes.promise;
          }
        }
      )
      .then(
        () => false,
        () => true
      );
    const res = await call('/schedules', { channel: lane, text: 'queued before suspension', in: '1.5s' });
    expect(res.ok).toBe(true);
    const { schedule } = await res.json();
    const wait = f.run('dm', 'wait', pair.id, '0', '--wait-seconds', '10', '--credential-file', peerKey).then(
      () => false,
      () => true
    );
    for (let i = 0; !(await f.run('health')).host.waits; i++) {
      if (i === 100) throw new Error('No DM waiter');
      await Bun.sleep(10);
    }
    await started.promise;
    async function setSuspension(active: boolean) {
      const request = active ? 'pause' : 'resume';
      if (subject === 'owner') {
        const { panel } = await f.board.memberAccess.preview(operator, bob, active);
        await f.board.memberAccess.confirm(operator, panel, request);
      } else {
        const { panel } = await f.board.agentAccess.preview(operator, agent, active ? 'suspend' : 'reinstate');
        await f.board.agentAccess.confirm(operator, panel, request);
      }
    }
    await setSuspension(true);
    expect(await wait).toBe(true);
    expect((await call('/channels')).ok).toBe(false);
    let state;
    for (let i = 0; i < 140; i++) {
      state = (await f.board.spaces!.schedules({ reader: owner, name: space.name, path: lane, re: undefined, all: true })).find(
        (s) => s.id === schedule.id
      );
      if (state?.state !== 'pending') break;
      await Bun.sleep(50);
    }
    expect(state?.canceled?.reason).toBe('revoked');
    expect((await f.board.spaces!.history({ reader: owner, name: space.name, path: lane })).items).toHaveLength(0);
    await setSuspension(false);
    await expect(f.run('dm', 'send', pair.id, v.version, 'stale', '--credential-file', peerKey)).rejects.toThrow();
    bytes.resolve(Buffer.from('must not publish'));
    expect(await buffered).toBe(true);
    expect(f.store.db.query('SELECT count(*) AS n FROM board_dm_blobs').get()).toEqual({ n: 0 });
    expect((await call('/channels')).ok).toBe(true);
  } finally {
    await connection?.close();
    await f.close();
  }
}, 20000);

test('private lists page by enrollment, autocomplete enforces ownership, and a stale revoke cannot retire a newer key', async () => {
  const { chatDevice } = await import('../scripts/swarm-chat-fixture.js');
  const { autocompleteAgentAccess, interactAgentAccess } = await import('../src/discord-agent-access.js');
  const f = fixture(undefined, options);
  const phone = (member: string) =>
    chatDevice({
      invoke: async (i) => {
        if (i.isButton() || i.isChatInputCommand()) await interactAgentAccess(i, f.board);
      },
      guild: config.guildId,
      forum,
      channel: forum,
      owner: member,
    });
  const picks = async (member: string, text: string) => {
    let choices: Array<{ name: string; value: string }> = [];
    await autocompleteAgentAccess(
      {
        user: { id: member },
        guildId: config.guildId,
        channelId: forum,
        options: { getFocused: () => text },
        respond: async (v: typeof choices) => {
          choices = v;
        }
      } as unknown as AutocompleteInteraction,
      f.board,
      config.guildId
    );
    return choices;
  };
  try {
    const key = join(f.dir, 'first');
      const { agent } = await f.run('pair', alice, 'planner', '--credential-file', key);
    const siblingKey = join(f.dir, 'sibling');
      const sibling = await f.run('pair', alice, 'planner', '--credential-file', siblingKey);
    for (let i = 0; i < 9; i++)
      {await f.run('pair', alice, 'planner-' + i, '--credential-file', join(f.dir, 'key-' + i));}
    const other = await f.run('pair', bob, 'guest-agent', '--credential-file', join(f.dir, 'bob'));
    const first = await phone(alice)({ command: 'agent-access' });
    expect(first.content).toContain(agent);
    expect(first.content).not.toContain(other.agent);
    const next = first.control('Next page');
    expect((await phone(bob)({ button: next })).content).not.toContain('planner');
    expect((await phone(alice)({ button: next })).content).toContain('planner-8');
    expect(await picks(bob, 'planner')).toEqual([]);
    expect(await picks(operator, 'planner')).toHaveLength(11);
    const revoke = await f.board.agentAccess.preview(alice, agent, 'revoke-key');
    const newFile = join(f.dir, 'replacement');
      const rotation = await f.run('prepare-rotation', agent, '--credential-file', newFile);
    f.board.decisions.rotation(alice, rotation.request, true);
    await expect(f.board.agentAccess.confirm(alice, revoke.panel, 'obsolete-revoke')).rejects.toThrow('changed');
    await expect(f.board.agentAccess.preview(operator, agent, 'suspend', 'x'.repeat(501))).rejects.toThrow('500');
    const mod = await f.board.agentAccess.preview(operator, agent, 'suspend');
    await f.board.agentAccess.confirm(operator, mod.panel, 'suspend-one');
    expect((await f.run('pair', alice, 'planner', '--credential-file', siblingKey)).agent).toBe(sibling.agent);
    const list = (member: string) => phone(member)({ command: 'agent-access', strings: { list: 'suspended' } });
    expect((await list(operator)).content).toContain(agent);
    expect((await list(operator)).content).not.toContain(sibling.agent);
    expect((await list(alice)).content).not.toContain(agent);
    f.access(async (member) => member !== operator);
    expect(await picks(operator, 'planner')).toEqual([]);
    expect((await list(operator)).content).not.toContain(agent);
    await f.restart();
    f.access(async () => true);
    const reset = await f.board.agentAccess.preview(operator, agent, 'reinstate');
    await f.board.agentAccess.confirm(operator, reset.panel, 'lift');
    const fresh = join(f.dir, 'post-restart');
      const r = await f.run('prepare-rotation', agent, '--credential-file', fresh);
    // The gateway reads this persisted marker to choose which controls survive a writer transfer.
    f.store.setMeta('board-source-handoff:' + forum, JSON.stringify({ state: 'native' }));
    const adapter = new DiscordAdapter({ ...config, ...options }, f.store, f.board);
    const gateway = chatDevice({ invoke: (input) => adapter['interact'](input), guild: config.guildId, forum, channel: forum, owner: alice });
    const visibility = await gateway({ command: 'agent-access', agent });
    expect(visibility.content).toContain(agent);
    const rotate = await gateway({ command: 'rotate', strings: { request: r.request } });
    const applied = await gateway({ button: rotate.control('Replace credential') });
    expect(applied.content).toContain(agent);
    await expect(f.run('presence', '--credential-file', fresh)).resolves.toBeDefined();
  } finally {
    await f.close();
  }
});
