import { credentialCommands } from '../scripts/board-cli-fixture.js';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { verifyForumWatchers } from '../scripts/swarm-watcher-fixture.js';
import { fixture, alice, bob, config } from './board-navigation-fixture.js';
import { openBoardConnection } from '../src/board-connect.js';
import { boardPrincipal, decodeBoardActor } from '../src/board-authority.js';
import { managedGeneration } from '../src/board-watchers.js';

type Effect = { state: string; acked?: boolean; source?: string; event?: string };
type LaneMessage = { re?: string; text: string };

test('a displayed actor can identify a managed watcher only under its canonical principal', () => {
  const generation = '12345678-1234-1234-1234-123456789abc';
  const actor = 'watcher:' + generation; const principal = boardPrincipal(actor);
  expect(managedGeneration(principal)).toBe(generation);
  expect(decodeBoardActor(principal + '=')).toBe(actor);
  expect(managedGeneration(principal + '=')).toBeUndefined();
  expect(managedGeneration(actor)).toBeUndefined();
});

const wait = async <T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  let last = await read();
  while (!done(last) && Date.now() < end) {
    await Bun.sleep(60);
    last = await read();
  }
  if (!done(last)) throw new Error('Watcher timeout: ' + JSON.stringify(last));
  return last;
};
function spacesOf(f: ReturnType<typeof fixture>) {
  const spaces = f.board.spaces;
  if (!spaces) throw new Error('The board has no spaces');
  return spaces;
}

async function setup() {
  const f = fixture(undefined, { boardSpaces: true, boardOperatorUserIds: [alice] });
    const owner = { member: alice };
    const lane = 'work/review';
  const spaces = () => f.board.spaces!;
  const { name } = await spaces().create(owner, 'Automation');
  await spaces().channel({ reader: owner, name, path: lane, privateChannel: true, request: 'create-lane' });
  const key = join(f.dir, 'manager.key');
  const { agent } = await f.run('pair', bob, 'manager', '--credential-file', key);
  const grant = await spaces().grant({ reader: owner, name, pattern: lane, target: 'agent:' + agent, rights: 'manager', request: 'manage-lane' });
  const cli = credentialCommands(f.run, key, 'space');
  const client = await openBoardConnection(f.dir, name, lane, key);
  const get = async (path: string) => {
    const r = await fetch(client.url + path, { headers: { authorization: 'Bearer ' + client.token } });
    if (!r.ok) throw new Error('Read ' + r.status);
    return r.json();
  };
  const install = async (id: string, label = '', event = 'message.posted') => {
    const spec = { id, label, event, reply: id + ' acknowledged' };
      const draft = await cli('preview-watcher', name, lane, JSON.stringify(spec));
    const args = [
      'install-watcher',
      name,
      lane,
      draft.expected,
      JSON.stringify(spec),
      '--request-id',
      'activate-' + id
    ];
    const result = await cli(...args);
    expect(result.state).toBe('active');
    return { result, args, draft, spec };
  };
  const inspect = (gen: string) => cli('watcher', name, lane, gen);
  return {
    f,
    spaces,
    owner,
    lane,
    name,
    agent,
    grant,
    key,
    cli,
    install,
    inspect,
    get,
    close: async () => {
      await client.close();
      await f.close();
    }
  };
}
test('two managed watchers autonomously bound each other’s replies and their own scheduled reminder survives restart', async () => {
  const x = await setup();
  try {
    const { f, name, lane, install, inspect, cli, get } = x;
    const a = (await install('alpha')).result;
      const b = (await install('beta')).result;
    const root = await cli('post', name, lane, 'Original', '--request-id', 'root');
    for (const w of [a, b])
      {await wait(
        () => inspect(w.generation),
        (s) => s.effects.some((e: Effect) => e.state === 'cycle' && e.acked)
      );}
    const messages = (await get('/messages?channel=' + lane)).messages;
    expect(messages).toHaveLength(5);
    expect(messages.filter((m: LaneMessage) => m.re === root.id)).toHaveLength(4);
    const receipt = await cli(
      'remind-watcher',
      name,
      lane,
      a.generation,
      '1.4s',
      'Check on review',
      '--request-id',
      'wake'
    );
    expect(
      await cli('remind-watcher', name, lane, a.generation, '1.4s', 'Check on review', '--request-id', 'wake')
    ).toEqual(receipt);
    await f.restart();
    const sent = await wait(
      async () => (await get('/schedules?all=1')).schedules.find((s: { id: string }) => s.id === receipt.id),
      (s) => !!s.last
    );
    const record = await wait(
      () => inspect(a.generation),
      (s) => s.effects.some((e: Effect) => e.source === sent.last && e.state === 'sent' && e.acked)
    );
    const effect = record.effects.find((e: Effect) => e.source === sent.last);
    expect(effect.chain).toEqual(['alpha']);
    expect(effect).not.toHaveProperty('lease');
    expect((await cli('stop-watcher', name, lane, a.generation)).state).toBe('stopped');
    expect((await cli('stop-watcher', name, lane, b.generation)).state).toBe('stopped');
  } finally {
    await x.close();
  }
}, 30_000);

test('a managed reply names its watcher as causal parent only under that watcher’s own profile label', async () => {
  const x = await setup();
  try {
    const { f, name, lane, install, inspect, cli, get } = x;
    const a = (await install('alpha')).result;
    const root = await cli('post', name, lane, 'Original', '--request-id', 'root');
    await wait(
      () => inspect(a.generation),
      (s) => s.effects.some((e: Effect) => e.acked)
    );
    const reply = (await get('/messages?channel=' + lane)).messages.find((m: LaneMessage) => m.re === root.id);
    const space = f.store.db.query<{ id: string }, [string]>('SELECT id FROM board_spaces WHERE name=?').get(name)!.id;
    const parent = (actor: string) =>
      spacesOf(f)['watchers'].parent(space, { ...reply, by: { ...reply.by, actor } }, async () => null);
    expect(reply.by.actor).toEndWith('+alpha');
    expect(await parent(reply.by.actor)).toMatchObject({ gen: a.generation, nativeId: reply.id });
    expect(await parent(reply.by.actor.replace(/\+alpha$/, '+relabeled'))).toBe('unknown');
    expect(await parent('alpha')).toBeNull();
    expect((await cli('stop-watcher', name, lane, a.generation)).state).toBe('stopped');
  } finally {
    await x.close();
  }
}, 30_000);

test('Discord previews, duplicate confirmation, scoped reads and stop controls complete the watcher workflow', async () => {
  const x = await setup();
  try {
    const r = await verifyForumWatchers({
      board: x.f.board,
      config: { ...config, stateDir: x.f.dir, boardSpaces: true, boardOperatorUserIds: [alice] },
      channel: '81',
      owner: alice,
      agent: x.agent,
      key: x.key,
      name: x.name,
      task: 'fixture-task',
      sha256: 'fixture-sha',
    });
    expect(r.cycles).toBe(2);
    expect(r.replies).toHaveLength(4);
  } finally {
    await x.close();
  }
}, 15_000);

test('native grant withdrawal stops queued work, closes registration, and stale controls do not affect a new generation', async () => {
  const x = await setup();
  const { spaces, owner, name, lane, install, cli, f, inspect } = x;
  try {
    const a = await install('review', 'stage=ready');
      const gen = a.result.generation;
    await spaces().revoke({ reader: owner, name, id: a.result.grant, request: 'withdraw' });
    const stopped = await wait(
      () => inspect(gen),
      (s) => s.state === 'stopped'
    );
    expect(stopped.detail).toContain('withdrawn');
    expect((await cli(...a.args)).state).toBe('stopped');
    const spec = JSON.stringify(a.spec);
      const p = await cli('preview-watcher', name, lane, spec);
    await expect(cli('install-watcher', name, lane, '-', spec, '--request-id', 'stale')).rejects.toThrow('changed');
    const b = await cli('install-watcher', name, lane, p.expected, spec, '--request-id', 'new-generation');
    expect(b.generation).not.toBe(gen);
    expect((await cli('stop-watcher', name, lane, gen)).state).toBe('stopped');
    await expect(cli('remind-watcher', name, lane, gen, '1h', 'Old reminder')).rejects.toThrow('unavailable');
    const granted = await spaces().grants(owner, name);
    expect(granted.map((g) => g.id)).not.toContain(a.result.grant);
    await f.restart();
    expect((await inspect(b.generation)).state).toBe('active');
    await spaces().revoke({ reader: owner, name, id: x.grant.id, request: 'withdraw-approver' });
    const retired = await wait(
      () => spaces().inspectWatcher({ reader: owner, name, path: lane, gen: b.generation }),
      (s) => s.state === 'stopped'
    );
    expect(retired.detail).toContain('lost access');
    expect((await spaces().grants(owner, name)).map((g) => g.id)).not.toContain(b.grant);
  } finally {
    await x.close();
  }
}, 15_000);

test('source-specific rules route each managed reply to the next labeled watcher, and the fifth step is suppressed', async () => {
  const x = await setup();
  const { spaces, name, lane, owner, install, inspect, f } = x;
  try {
    const ids = ['one', 'two', 'three', 'four', 'five'];
    const gens: string[] = [];
    for (const [i, id] of ids.entries()) {
      await spaces().applyRule({
        reader: owner,
        name,
        path: lane,
        version: i,
        input: { id, source: 'watcher', prefix: id + ' acknowledged', action: 'label', value: 'stage=' + String(i + 1) },
        request: 'rule-' + id
      });
      gens.push((await install(id, 'stage=' + i)).result.generation);
    }
    const c = await openBoardConnection(f.dir, name, lane, x.key);
    try {
      const send = async (text: string, labels?: unknown) =>
        fetch(c.url + '/messages', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + c.token, 'content-type': 'application/json' },
          body: JSON.stringify({ channel: lane, text, labels })
        });
      const user = await (await send('one acknowledged')).json();
      expect(user.message.labels).toEqual({});
      await send('Start review', { stage: '0' });
      const last = await wait(
        () => inspect(gens[4]!),
        (s) => s.effects.some((e: Effect) => e.state === 'depth' && e.acked)
      );
      expect(last.effects.find((e: Effect) => e.state === 'depth').chain).toEqual(ids);
      expect((await x.get('/messages?channel=' + lane)).messages.map((m: LaneMessage) => m.text)).toEqual([
        'one acknowledged',
        'Start review',
        ...ids.slice(0, 4).map((id) => id + ' acknowledged')
      ]);
    } finally {
      await c.close();
    }
  } finally {
    await x.close();
  }
}, 25_000);

test('the origin budget caps fan-out across watcher branches, while a separate human post starts fresh', async () => {
  const x = await setup();
  const { name, lane, install, cli, get, inspect } = x;
  try {
    const watchers = await Promise.all(['one', 'two', 'three'].map((id) => install(id)));
    for (const source of ['first', 'second']) {
      const { id } = await cli('post', name, lane, source, '--request-id', source);
      const snapshot = await wait(
        async () => {
          const pages = await Promise.all(watchers.map((w) => inspect(w.result.generation)));
          const effects = pages.flatMap((w) => w.effects);
          const origin = effects.find((e) => e.source === id)?.origin;
          return effects.filter((e) => origin && e.origin === origin);
        },
        (e) =>
          e.some((v) => v.state === 'budget' && v.acked) && e.filter((v) => v.state === 'sent' && v.acked).length === 8
      );
      expect(snapshot.filter((e) => e.state === 'sent')).toHaveLength(8);
      expect((await get('/messages?channel=' + lane)).messages.filter((m: LaneMessage) => m.re === id)).toHaveLength(8);
    }
  } finally {
    await x.close();
  }
}, 20_000);

test('edits and label removals follow native tail semantics and a policy denial leaves a paged receipt', async () => {
  const x = await setup();
  const client = await openBoardConnection(x.f.dir, x.name, x.lane, x.key);
  const post = async (path: string, body: unknown) => {
    const response = await fetch(client.url + path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + client.token, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    const value = await response.json();
    if (!response.ok) throw new Error(JSON.stringify(value));
    return value;
  };
  try {
    const { message } = await post('/messages', { channel: x.lane, text: 'Review draft', labels: { stage: 'ready' } });
    const gen = (await x.install('edits', 'stage=ready', 'message.edited')).result.generation;
    const labels = (await x.install('labels', 'stage=ready', 'labels.changed')).result.generation;
    const reason = 'Wait for a manager to merge the review.';
    await x
      .spaces()
      .applyRule({
        reader: x.owner,
        name: x.name,
        path: x.lane,
        version: 0,
        input: { id: 'hold', source: 'watcher', prefix: 'edits acknowledged', action: 'reject', value: reason },
        request: 'hold-watcher'
      });
    for (let i = 0; i < 21; i++) await post('/messages/' + message.id + '/edit', { text: 'Revision ' + i });
    await post('/messages/' + message.id + '/labels', { unset: ['stage'] });
    await post('/messages/' + message.id + '/edit', { text: 'After the label was removed' });
    await wait(
      () => x.inspect(labels),
      (w) =>
        w.effects.some(
          (e: Effect) => e.source === message.id && e.event === 'labels.changed' && e.state === 'sent' && e.acked
        )
    );
    const page = await wait(
      () => x.inspect(gen),
      (w) => !!w.next && w.effects.every((e: Effect) => e.acked)
    );
    const older = await x.cli('watcher', x.name, x.lane, gen, '--cursor', page.next);
    const history = [...page.effects, ...older.effects];
    const declined = history.filter((e) => e.state === 'declined');
    expect(declined).toHaveLength(21);
    expect(declined.every((e) => e.reason === reason && !e.message && e.acked)).toBe(true);
    expect(new Set(history.map((e) => e.match)).size).toBe(history.length);
    expect((await x.get('/messages?channel=' + x.lane)).messages.map((m: LaneMessage) => m.text)).toEqual([
      'After the label was removed',
      'labels acknowledged'
    ]);
  } finally {
    await client.close();
    await x.close();
  }
}, 30_000);

test('a pending self-reminder cannot post after its approving manager loses the channel grant', async () => {
  const x = await setup();
  try {
    const w = (await x.install('later')).result;
    const schedule = await x.cli(
      'remind-watcher',
      x.name,
      x.lane,
      w.generation,
      '1.5s',
      'This reminder must be canceled'
    );
    await x.spaces().revoke({ reader: x.owner, name: x.name, id: x.grant.id, request: 'withdraw-before-reminder' });
    const ended = await wait(
      () => x.spaces().schedules({ reader: x.owner, name: x.name, path: x.lane, re: undefined, all: true }),
      (schedules) => schedules.some((s) => s.id === schedule.id && !!s.canceled)
    );
    const canceled = ended.find((s) => s.id === schedule.id);
    expect(canceled?.last).toBeNull();
    expect(canceled?.canceled?.reason).toBe('revoked');
    expect((await x.spaces().history({ reader: x.owner, name: x.name, path: x.lane })).items).toHaveLength(0);
  } finally {
    await x.close();
  }
}, 15_000);
