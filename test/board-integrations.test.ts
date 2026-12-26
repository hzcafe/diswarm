import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { connectBoard, openBoardConnection } from '../src/board-connect.js';
import { interactSpaces } from '../src/discord-spaces.js';
import { chatDevice } from '../scripts/swarm-chat-fixture.js';
import { verifyIntegration } from '../scripts/swarm-integration-fixture.js';
import { alice, bob, config, fixture, forum } from './board-navigation-fixture.js';

type PulledMatch = { event: { message: { text: string } } };

async function setup() {
  const options = { boardSpaces: true, boardOperatorUserIds: [alice] };
  const f = fixture(undefined, options);
  const owner = { member: alice };
  const lane = 'reviews/patch';
  const { name } = await f.board.spaces!.create(owner, 'Pilot');
  await f.board.spaces!.channel({ reader: owner, name, path: lane, privateChannel: true, request: 'make-private' });
  const file = join(f.dir, 'provider.key');
  const { agent } = await f.run('pair', bob, 'patch-provider', '--credential-file', file);
  const spec = { key: 'desk', platform: 'tickets', agent, channel: lane, destination: 'desk:reviews' };
  const connections: Array<Awaited<ReturnType<typeof openBoardConnection>>> = [];
  const connect = async (key: string) => {
    const conn = await connectBoard(f.dir, { board: name, channel: lane, keyFile: file, integration: key });
    connections.push(conn);
    return (path: string, body?: unknown, headers?: Record<string, string>) =>
      fetch(conn.url + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: 'Bearer ' + conn.token, 'content-type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        timeout: false
      });
  };
  const phone = chatDevice({ invoke: (i) => interactSpaces(i, f.board, { ...config, ...options }), guild: '6', forum, channel: '81', owner: alice });
  return {
    f,
    owner,
    name,
    lane,
    agent,
    file,
    spec,
    phone,
    connect,
    async close() {
      await Promise.all(connections.map((c) => c.close()));
      await f.close();
    }
  };
}

test('a signed ticket webhook lands once and the SDK reconciles a lost outbound acknowledgment against the remote copy', async () => {
  const x = await setup();
  try {
    const checked = await verifyIntegration({
      board: x.f.board,
      config: { ...config, boardSpaces: true, boardOperatorUserIds: [alice], stateDir: x.f.dir },
      forumPost: '81',
      owner: alice,
      agent: x.agent,
      file: x.file,
      name: x.name,
      task: 'local-task',
      sha: 'f'.repeat(64),
    });
    expect(checked.deliveries).toBe(1);
    expect(checked.lookups).toBe(2);
    expect(checked.rawEvents).toBe(1);
  } finally {
    await x.close();
  }
}, 20_000);

test('a reviewed installation owns its queue across restart and a withdrawn or replayed approval cannot reopen it', async () => {
  const x = await setup();
  try {
    const { f, owner, name, lane, spec, phone, connect } = x;
    const home = await phone({ command: 'space', strings: { board: name, path: lane } });
    const list = await phone({ button: home.control('Integrations') });
    const form = await phone({ button: list.control('Add integration') });
    const preview = await phone({ submit: form.modal!.custom_id, fields: { ...spec } });
    expect(JSON.stringify(preview.embeds)).toContain(spec.destination);
    const approve = preview.control('Approve integration');
    const active = await phone({ button: approve });
    const inspect = await phone({ select: active.control('Inspect an installation'), values: ['0'] });
    const grant = JSON.parse(inspect.files[0]!.attachment.toString()).grant;
    expect(grant).toMatch(/^g\d+$/);
    const worker = await connect(spec.key);
    await expect(openBoardConnection(f.dir, name, lane, x.file)).rejects.toThrow();
    await expect(connectBoard(f.dir, { board: name, channel: 'another', keyFile: x.file, integration: spec.key })).rejects.toThrow();
    const reg = {
      watch: { pending: { tail: lane + ' --label status=review' } },
      sync: [{ key: 'desk', platform: 'tickets' }]
    };
    expect((await worker('/watchers', reg)).ok).toBe(true);
    const other = { ...spec, key: 'triage', destination: '-' };
    await f.board.spaces!.install({ reader: owner, name, spec: other, request: 'approve-triage' });
    const second = await connect(other.key);
    expect((await second('/watchers', reg)).status).toBe(403);
    expect((await second('/inbox/desk/next')).status).toBe(404);
    expect((await worker('/watchers', reg, { 'x-board-can': '*=all' })).status).toBe(403);
    expect((await worker('/messages', { channel: 'elsewhere', text: 'outside' })).ok).toBe(false);
    expect((await (await second('/')).json()).sync).toEqual([]);
    expect((await (await worker('/')).json()).sync).toEqual([{ key: 'desk', platform: 'tickets' }]);
    const registration = (await (await worker('/watchers')).json()).watchers;
    expect(registration).toHaveLength(1);
    const author = { id: 'desk:user:1', handle: 'reviewer', name: 'Reviewer', avatar: null, isBot: false };
    const event = {
      kind: 'message',
      channel: 'desk:source',
      thread: 'desk:source:42',
      subthread: null,
      message: 'm1',
      isRoot: true,
      text: 'patch accepted',
      context: null,
      author
    };
    const input = { events: [{ id: 'delivery-1', event, raw: { private: 'reviewer only' } }] };
    expect((await worker('/inbox/desk', input)).ok).toBe(true);
    await f.restart();
    expect((await worker('/inbox/desk', input)).ok).toBe(true);
    const [item] = (await (await worker('/inbox/desk/next')).json()).items;
    expect(item.raw).toEqual(input.events[0]!.raw);
    const post = {
      op: 'post',
      author,
      from: 'desk',
      origin: { thread: event.thread, message: event.message, subthread: null, context: null },
      channel: lane,
      text: event.text,
      noSync: true,
      id: 'import-1'
    };
    expect(
      (await worker('/sync/imports', { ...post, source: { key: 'triage', channel: 'triage:a', thread: 'triage:a:b' } }))
        .status
    ).toBe(403);
    const imported = (await (await worker('/sync/imports', post)).json()).message;
    expect(imported).toBeTruthy();
    expect((await (await worker('/sync/imports', post)).json()).message).toBe(imported);
    expect((await worker('/messages/' + imported + '/sync', { target: 'desk:another' })).status).toBe(403);
    expect((await worker('/messages/' + imported + '/sync', { target: spec.destination })).ok).toBe(true);
    const delivery = {
      kind: 'message',
      message: imported,
      target: spec.destination,
      external: { thread: spec.destination + ':23', message: '23' }
    };
    await f.board.spaces!.changeArchive({ reader: owner, name, path: lane, expected: 0, archived: true, request: 'archive-with-inbox-lease' });
    expect(await (await worker('/inbox/desk', input)).json()).toMatchObject({ error: { code: 'channel_archived' } });
    expect((await worker('/sync/receipts', delivery)).ok).toBe(true);
    expect((await worker('/sync/receipts', delivery)).ok).toBe(true);
    expect(JSON.stringify(await (await worker('/sync/copies?message=' + imported)).json())).toContain(
      'desk:reviews:23'
    );
    expect((await second('/sync/receipts', delivery)).status).toBe(403);
    const path = '/inbox/desk/' + encodeURIComponent(item.id) + '/ack';
    expect((await worker(path, { lease: 'wrong' })).status).toBe(409);
    expect((await worker(path, { lease: item.lease })).ok).toBe(true);
    expect((await (await worker('/inbox/desk/next')).json()).items).toEqual([]);
    await f.board.spaces!.changeArchive({ reader: owner, name, path: lane, expected: 1, archived: false, request: 'reopen-after-ack' });
    const waiting = worker('/watchers/matches?wait=8');
    await f.board.spaces!.revoke({ reader: owner, name, id: grant, request: 'withdraw' });
    expect((await waiting).status).toBe(404);
    await phone({ button: approve });
    expect((await worker('/inbox/desk')).status).toBe(404);
    const replacement = await f.board.spaces!.install({ reader: owner, name, spec, request: 'approve-again' });
    expect(replacement.id).not.toBe(grant);
    await f.restart();
    expect((await worker('/inbox/desk')).status).toBe(404);
    const fresh = await connect(spec.key);
    expect(JSON.stringify(await (await fresh('/inbox/desk')).json())).not.toContain('reviewer only');
    const status = (await f.board.spaces!.integrationStatus({ reader: owner, name, channel: lane })).find((s) => s.key === spec.key)!;
    expect(status.history.find((h) => h.grant === grant)?.handoffs).toEqual({ acked: 1 });
  } finally {
    await x.close();
  }
}, 20_000);

test('a watcher already waiting when a delivery fails wakes at its new retry deadline and remembers the final ACK', async () => {
  const x = await setup();
  try {
    const { f, owner, name, lane, spec, connect } = x;
    await f.board.spaces!.install({ reader: owner, name, spec, request: 'install' });
    const worker = await connect(spec.key);
    expect((await worker('/watchers', { watch: { pending: { tail: lane + ' --label status=review' } } })).ok).toBe(
      true
    );
    expect(
      (await worker('/messages', { channel: lane, text: 'independent review', labels: { status: 'review' } })).ok
    ).toBe(true);
    const [match] = (await (await worker('/watchers/matches?wait=5')).json()).matches;
    expect(match.attempt).toBe(0);
    const next = worker('/watchers/matches?wait=12');
    await Bun.sleep(150);
    const ack = '/watchers/matches/' + encodeURIComponent(match.id) + '/ack';
    const start = Date.now();
    expect((await worker(ack, { lease: match.lease, error: 'temporary' })).ok).toBe(true);
    const [retry] = (await (await next).json()).matches;
    expect(Date.now() - start).toBeLessThan(6000);
    expect(retry.id).toBe(match.id);
    expect(retry.attempt).toBe(1);
    expect((await worker(ack, { lease: match.lease })).status).toBe(409);
    expect((await worker(ack, { lease: retry.lease })).ok).toBe(true);
    await f.restart();
    expect((await (await worker('/watchers/matches')).json()).matches).toEqual([]);
    const [status] = await f.board.spaces!.integrationStatus({ reader: owner, name, channel: lane });
    expect(status!.history[0]?.handoffs).toEqual({ acked: 1 });
  } finally {
    await x.close();
  }
}, 20_000);

test('five rejected deliveries retire one watcher match and preserve delivery in another thread', async () => {
  const x = await setup();
  try {
    const { f, owner, name, spec, lane } = x;
    const { id: grant } = await f.board.spaces!.install({ reader: owner, name, spec, request: 'approve' });
    const connection = await x.connect(spec.key);
    expect((await connection('/watchers', { watch: { review: { tail: lane + ' --label kind=review' } } })).ok).toBe(
      true
    );
    for (const text of ['failing', 'healthy'])
      {expect((await connection('/messages', { channel: lane, text, labels: { kind: 'review' } })).ok).toBe(true);}
    const pulled = (await (await connection('/watchers/matches?limit=10')).json()).matches;
    expect(pulled).toHaveLength(2);
    let failing = pulled.find((m: PulledMatch) => m.event.message.text === 'failing');
    const good = pulled.find((m: PulledMatch) => m.event.message.text === 'healthy');
    const ack = (item: { id: string; lease: string }, error?: string) =>
      connection('/watchers/matches/' + item.id + '/ack', { lease: item.lease, error });
    expect((await ack(good)).ok).toBe(true);
    for (let attempt = 0; attempt < 5; attempt++) {
      expect(failing.attempt).toBe(attempt);
      expect((await ack(failing, 'private upstream response')).ok).toBe(true);
      if (attempt < 4) {
        const [again] = (await (await connection('/watchers/matches?wait=15')).json()).matches;
        expect(again.id).toBe(failing.id);
        failing = again;
      }
    }
    expect((await (await connection('/watchers/matches')).json()).matches).toEqual([]);
    await f.board.spaces!.revoke({ reader: owner, name, id: grant, request: 'withdraw' });
    await f.restart();
    const [status] = await f.board.spaces!.integrationStatus({ reader: owner, name, channel: lane });
    const observed = status!.history[0]!;
    expect(observed.handoffs).toEqual({ acked: 1, failed: 1 });
    expect(observed.failed).toEqual([{ id: failing.id, queue: 'review', attempts: 5 }]);
    expect(JSON.stringify(status)).not.toContain('private upstream response');
  } finally {
    await x.close();
  }
}, 40_000);

test('registered watcher profiles suppress their own ordinary writes, wake each other, and both see a self-scheduled reminder after restart', async () => {
  const x = await setup();
  try {
    const { f, owner, name, lane, spec, connect } = x;
    await f.board.spaces!.install({ reader: owner, name, spec, request: 'approve' });
    const api = await connect(spec.key);
    const registration = { watch: { alpha: { tail: lane }, beta: { tail: lane } }, sync: [] };
    expect((await api('/watchers', registration)).ok).toBe(true);
    async function matched(id: string, count: number) {
      const found: string[] = [];
      const end = Date.now() + 7000;
      do {
        const res = await api('/watchers/matches?wait=' + (found.length < count ? '1' : '0'));
        expect(res.ok).toBe(true);
        const matches = (await res.json()).matches;
        if (found.length >= count && !matches.length) return found.toSorted();
        for (const match of matches) {
          if (match.event.type === 'message.posted' && match.event.message?.id === id) found.push(match.watcher);
          const ack = await api('/watchers/matches/' + encodeURIComponent(match.id) + '/ack', { lease: match.lease });
          expect(ack.ok).toBe(true);
        }
      } while (Date.now() < end);
      throw new Error('Watcher matches did not drain.');
    }
    const emit = async (actor: string, text: string, re?: string) => {
      const r = await api(
        '/messages',
        { ...(re ? { re } : { channel: lane }), text, id: text, noSync: true },
        { 'x-board-profile': actor }
      );
      expect(r.ok).toBe(true);
      return (await r.json()).message;
    };
    const root = await emit('alpha', 'alpha event');
    expect(await matched(root.id, 1)).toEqual(['beta']);
    const reply = await emit('beta', 'beta event', root.id);
    expect(await matched(reply.id, 1)).toEqual(['alpha']);
    const created = await api(
      '/schedules',
      { channel: lane, text: 'scheduled alpha event', in: '1.3s', noSync: true },
      { 'x-board-profile': 'alpha' }
    );
    expect(created.ok).toBe(true);
    const { schedule } = await created.json();
    await f.restart();
    let sent;
    const end = Date.now() + 6000;
    do {
      const r = await api('/schedules?all=1');
      sent = (await r.json()).schedules.find((v: { id: string }) => v.id === schedule.id)?.last;
      if (!sent) await Bun.sleep(80);
    } while (!sent && Date.now() < end);
    expect(sent).toBeTruthy();
    expect(await matched(sent, 2)).toEqual(['alpha', 'beta']);
    expect((await (await api('/watchers/matches')).json()).matches).toEqual([]);
  } finally {
    await x.close();
  }
}, 15_000);
