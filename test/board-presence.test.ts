import { credentialCommands } from '../scripts/board-cli-fixture.js';
import { test, expect, spyOn } from 'bun:test';
import { join } from 'node:path';
import { MessageFlags } from 'discord.js';
import { chatDevice } from '../scripts/swarm-chat-fixture.js';
import { boardSocketRequest } from '../src/board-service.js';
import { DiscordAdapter } from '../src/discord.js';
import { alice, bob, config, fixture, forum } from './board-navigation-fixture.js';

const operator = '333333333333333333';
const poll = (signal?: AbortSignal) =>
  boardSocketRequest('/unused', undefined, { args: ['chat-wait', '0'], profile: 'operator', request: 'stable' }, { signal });
const setup = () => fixture(undefined, { boardOperatorUserIds: [operator], allowedUserIds: [alice, bob, operator] });
function device(f: ReturnType<typeof setup>, member: string) {
  const cfg = { ...config, allowedUserIds: [alice, bob, operator], boardOperatorUserIds: [operator] };
  return chatDevice({
    invoke: (i) => new DiscordAdapter(cfg, f.store, f.board)['interact'](i),
    guild: cfg.guildId,
    forum,
    channel: forum,
    owner: member,
  });
}

test('owner and operator presence pages check current authority, distinguish quiet and delayed listeners, and restore observations', async () => {
  const f = setup();
    const mobile = device(f, alice);
    const ops = device(f, operator);
  let now = Date.UTC(2026, 0, 6);
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const key = join(f.dir, 'owner.key');
      const twinKey = join(f.dir, 'other.key');
    const { agent } = await f.run('pair', alice, 'Reviewer', '--credential-file', key);
    const { agent: twin } = await f.run('pair', bob, 'Reviewer', '--credential-file', twinKey);
    const worker = credentialCommands(f.run, key);
    const list = await mobile({ command: 'presence' });
    expect(list.flags).toBe(MessageFlags.Ephemeral);
    expect(list.controls[0]!.options!.map((v: { value: string }) => v.value)).toEqual([agent]);
    const page = await mobile({ select: list.control('Choose an agent'), values: [agent] });
    expect(page.content).toContain('No observation');
    expect((await device(f, bob)({ button: page.control('Refresh') })).content).toContain('your own');
    expect((await device(f, bob)({ command: 'presence', agent })).content).toContain('unavailable');
    expect((await ops({ command: 'presence' })).controls[0]!.options!.map((v: { value: string }) => v.value)).toEqual([agent, twin]);
    const root = f.root('Shared task', '81');
      const other = f.root('Another post', '82');
    const assign = (to: string | null) =>
      f.board.act(root.owner, crypto.randomUUID(), { action: 'assign', id: root.id, assignee: to });
    assign('agent:' + agent);
    const first = await worker('activity', root.id, 'mentions');
    expect((await worker('presence')).poll).toMatchObject({
      cursor: null,
      waiting: null,
      waitingSince: null,
      held: false
    });
    await worker('activity-poll', root.id, '--cursor', first.checkpoint);
    const quiet = (await worker('presence')).poll;
    expect(quiet).toMatchObject({
      waiting: false,
      waitingSince: null,
      scope: { channel: '81', task: root.id, filter: 'mentions' }
    });
    now += 10_000;
    f.post(other.id, { text: '@[agent:' + agent + '] outside' });
    await worker('activity-poll', root.id, '--cursor', first.checkpoint);
    expect((await worker('presence')).poll).toMatchObject({ cursorSince: quiet.cursorSince, waiting: false });
    f.post(root.id, { text: '@[agent:' + agent + '] please review the patch' });
    const read = await worker('activity-poll', root.id, '--cursor', first.checkpoint);
    const pending = (await worker('presence')).poll;
    expect(pending).toMatchObject({ cursorSince: quiet.cursorSince, waiting: true, waitingSince: now, held: false });
    for (let i = 0; i < 11; i++) {
      now += 60_000;
      await worker('activity-poll', root.id, '--cursor', first.checkpoint);
    }
    const slow = await mobile({ button: page.control('Refresh') });
    expect(slow.content).toContain('Backlog observed for at least 10 minutes');
    expect(slow.content).not.toContain('please review the patch');
    now += 61_000;
    expect((await mobile({ button: page.control('Refresh') })).content).toContain('historical observation');
    await worker('activity-poll', root.id, '--cursor', first.checkpoint);
    expect((await worker('presence')).poll.waitingSince).toBe(now);
    await worker('activity-poll', root.id, '--cursor', read.checkpoint);
    const advanced = (await worker('presence')).poll;
    expect(advanced.cursor).toBeGreaterThan(quiet.cursor);
    expect(advanced.waiting).toBe(false);
    now += 1_000;
    await expect(worker('activity-poll', root.id, '--cursor', 'bad')).rejects.toThrow();
    expect(await worker('presence')).toMatchObject({ seenAt: now, poll: advanced });
    await f.restart();
    expect((await worker('presence')).poll).toEqual(advanced);
    f.access(async (member, id) => !(member === operator && id === '81'));
    expect((await ops({ command: 'presence', agent })).content).toContain('No visible poll');
    expect((await mobile({ button: page.control('Refresh') })).content).toContain('<#81>');
    assign(null);
    expect((await worker('presence')).poll).toBeNull();
    assign('agent:' + agent);
    expect((await worker('presence')).poll).toBeNull();
    f.access(async (_member, id) => id !== forum);
    expect((await mobile({ button: page.control('Refresh') })).content).toContain('unavailable');
  } finally {
    await f.close();
    clock.mockRestore();
  }
});

test('an older held wait cannot replace a newer poll; a private chat remains owner-only and binds to its consent', async () => {
  const f = setup();
    const phone = device(f, alice);
  try {
    const key = join(f.dir, 'agent.key');
    const { agent } = await f.run('pair', alice, 'Writer', '--credential-file', key);
    const worker = credentialCommands(f.run, key);
    const task = f.root('Assigned', '81');
    f.board.act(task.owner, crypto.randomUUID(), { action: 'assign', id: task.id, assignee: 'agent:' + agent });
    const chat = await phone({ agent });
    await phone({ button: chat.control('Enable chat') });
    const wait = worker('chat-wait', '0', '--wait-seconds', '8');
    for (let i = 0; i < 100 && !(await worker('presence')).poll?.held; i++) await Bun.sleep(10);
    expect((await worker('presence')).poll).toMatchObject({ scope: { kind: 'chat' }, held: true, waiting: false });
    expect((await device(f, operator)({ command: 'presence', agent })).content).toContain('No visible poll');
    const initial = await worker('activity', task.id);
    await worker('activity-poll', task.id, '--cursor', initial.checkpoint);
    const current = (await worker('presence')).poll;
    const composer = await phone({ button: (await phone({ agent })).control('Write a message') });
    await phone({ submit: composer.modal!.custom_id, body: 'Private backlog text' });
    expect((await wait).items[0].body).toBe('Private backlog text');
    expect((await worker('presence')).poll).toEqual(current);
    await worker('chat-read', '0');
    expect((await worker('presence')).poll).toMatchObject({ waiting: true, cursor: 0, held: false });
    await worker('chat-send', 'My own reply', '--request-id', 'agent-post');
    await worker('chat-read', '1');
    const quiet = (await worker('presence')).poll;
    expect(quiet).toMatchObject({ waiting: false, cursor: 1, scope: { kind: 'chat' } });
    await f.restart();
    expect((await worker('presence')).poll).toEqual(quiet);
    const turnOff = await phone({ agent });
    await phone({ button: turnOff.control('Turn off agent access') });
    expect((await worker('presence')).poll).toBeNull();
    await phone({ button: (await phone({ agent })).control('Restore agent access') });
    expect((await worker('presence')).poll).toBeNull();
    expect(f.store.db.query('SELECT COUNT(*) AS n FROM inputs').get()).toEqual({ n: 0 });
    expect(f.store.db.query('SELECT COUNT(*) AS n FROM approvals').get()).toEqual({ n: 0 });
  } finally {
    await f.close();
  }
});

test('agent presence paginates enrollments independently of post grants and coalesces authenticated contact until shutdown', async () => {
  const f = setup();
    const phone = device(f, alice);
    const clock = spyOn(Date, 'now');
  try {
    let now = Date.UTC(2026, 1, 1);
    clock.mockImplementation(() => now);
    const ids: string[] = [];
    for (let i = 0; i < 23; i++) {
      const owner = i === 3 ? bob : alice;
      const { agent } = await f.run('pair', owner, 'worker-' + i, '--credential-file', join(f.dir, 'k' + i));
      if (owner === alice) ids.push(agent);
    }
    const page = await phone({ command: 'presence' });
    expect(page.controls[0]!.options!.map((o: { value: string }) => o.value)).toEqual(ids.slice(0, 20));
    const next = await phone({ button: page.control('Next agents') });
    expect(next.controls[0]!.options!.map((o: { value: string }) => o.value)).toEqual(ids.slice(20));
    expect((await phone({ button: next.control('First page') })).controls[0]!.options![0]!.value).toEqual(ids[0]!);
    const first = await phone({ select: page.control('Choose an agent'), values: [ids[0]!] });
    expect(first.content).toContain('No observation');
    const worker = (...args: string[]) => f.run(...args, '--credential-file', join(f.dir, 'k0'));
    for (let i = 0; i < 8; i++) {
      now++;
      await worker('presence');
    }
    const rows = () => f.store.db.query('SELECT COUNT(*) AS n FROM board_agent_presence').get();
    expect(rows()).toEqual({ n: 0 });
    await f.restart();
    expect(rows()).toEqual({ n: 1 });
    expect(await f.board.presence.detail(alice, ids[0]!)).toMatchObject({ seenAt: now, poll: null });
    expect(await f.board.presence.detail(alice, ids[1]!)).toMatchObject({ seenAt: null, poll: null });
    await expect(f.run('presence')).rejects.toThrow('credential');
    await expect(worker('presence', ids[1]!)).rejects.toThrow();
  } finally {
    await f.close();
    clock.mockRestore();
  }
});

test('a listener retries a full Unix accept queue; aborts and mutations keep their normal behavior', async () => {
  const full = Object.assign(new TypeError('Full local accept queue'), { code: 'EAGAIN' });
  const request = spyOn(globalThis, 'fetch');
  try {
    request.mockRejectedValueOnce(full).mockResolvedValueOnce(Response.json({ recovered: true }));
    expect(await (await poll()).json()).toEqual({ recovered: true });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0]?.[1]?.body).toBe(request.mock.calls[1]?.[1]?.body);
    request.mockClear();
    const controller = new AbortController();
    request.mockRejectedValueOnce(full);
    const stopped = poll(controller.signal);
    controller.abort();
    await expect(stopped).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
    request.mockClear().mockRejectedValueOnce(full);
    await expect(boardSocketRequest('/unused', undefined, { args: ['post', 'task', 'text'], profile: 'operator', request: 'post' })).rejects.toThrow(
      'Full local accept queue'
    );
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    request.mockRestore();
  }
});
