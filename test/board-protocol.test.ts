import { expect, test } from 'bun:test';
import { join, resolve } from 'node:path';
import { alice, bob, fixture } from './board-navigation-fixture.js';
import { openBoardConnection, runBoardConnection } from '../src/board-connect.js';
import { boardPrincipal } from '../src/board-authority.js';

async function setup() {
  const options = { boardSpaces: true, boardOperatorUserIds: [alice] };
  const f = fixture(undefined, options);
  const key = join(f.dir, 'worker.key');
    const lane = 'reviews/patch';
    const owner = { member: alice };
  const { agent } = await f.run('pair', bob, 'reviewer', '--credential-file', key);
  const spaces = f.board.spaces!;
  const { name } = await spaces.create(owner, 'Pilot');
  const grant = await spaces.grant({ reader: owner, name, pattern: '*', target: 'agent:' + agent, rights: 'writer', request: 'grant-agent' });
  const connection = await openBoardConnection(f.dir, name, lane, key);
  const request = (path: string, body?: unknown, headers?: Record<string, string>, signal?: AbortSignal) =>
    fetch(connection.url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + connection.token, 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
      timeout: false
    });
  return {
    f,
    options,
    key,
    lane,
    owner,
    name,
    agent,
    grant,
    connection,
    request,
    async close() {
      await connection.close();
      await f.close();
    }
  };
}

test('published SDK and CLI use the same native Board, with exact lane grants and recoverable staged files', async () => {
  const x = await setup();
  try {
    const { request, f, key, name, owner, lane, agent, connection } = x;
    expect((await (await fetch(connection.url)).json()).url).toBe(connection.url);
    expect((await fetch(connection.url + '/me')).status).toBe(401);
    expect(
      (
        await fetch(connection.url + '/me', {
          headers: { authorization: 'Bearer ' + connection.token, origin: 'https://example.org' }
        })
      ).status
    ).toBe(403);
    const before = (await f.board.presence.detail(alice,agent)).seenAt;
    if (before !== null) await Bun.sleep(5);
    const me = await (await request('/me')).json();
    const observed = await f.board.presence.detail(alice, agent);
    expect(observed.seenAt).toBeGreaterThan(before ?? 0);
    expect(observed.poll).toBeNull();
    expect(me.actor).toBe(boardPrincipal('agent:' + agent));
    expect(Object.keys(me.can).filter((k) => me.can[k].length)).toEqual([lane]);
    const api = await (await request('/openapi.json')).json();
    expect(api.paths['/messages'].post.operationId).toBe('post');
    expect(api.paths['/grants']).toBeUndefined();
    expect(api.paths['/attachments/uploads']).toBeUndefined();
    expect((await request('/grants', {})).status).toBe(403);
    await f.board.spaces!.post({ reader: owner, name, path: 'other', text: 'Private other lane', request: 'other' });
    expect((await request('/messages', { channel: 'other', text: 'outside' }, { 'x-board-can': '*=all' })).ok).toBe(
      false
    );
    expect((await (await request('/channels')).json()).channels.some((c: { path: string }) => c.path === 'other')).toBe(false);
    expect((await request('/messages', { channel: lane, text: 'narrowed' }, { 'x-board-can': '*=read' })).ok).toBe(
      false
    );
    const sdkCode = `import {board} from '@vercel/board'; const b=board().as(null);
      const a=await b.upload({name:'verified.patch',data:new TextEncoder().encode('verified bytes')});
      const msg=await b.post(process.argv[1],{text:'Reviewed patch',attachments:[a],id:'client-1'});
      if((await b.posted('client-1')).id!==msg.id || msg.attachments[0].id!==a.id) throw Error('Missing native file');
      console.log(JSON.stringify({id:msg.id,file:a.id}));`;
    const sdk = Bun.spawn([process.execPath, '-e', sdkCode, lane], {
      env: { ...process.env, BOARD_URL: connection.url, BOARD_TOKEN: connection.token },
      stdout: 'pipe',
      stderr: 'pipe'
    });
    const [out, err, code] = await Promise.all([
      new Response(sdk.stdout).text(),
      new Response(sdk.stderr).text(),
      sdk.exited
    ]);
    expect(err).toBe('');
    expect(code).toBe(0);
    const { id, file } = JSON.parse(out);
    expect((await f.board.spaces!.message({ reader: owner, name, path: lane, id })).text).toBe('Reviewed patch');
    const sibling = await openBoardConnection(f.dir, name, 'other', key);
    try {
      const headers = { authorization: 'Bearer ' + sibling.token, 'content-type': 'application/json' };
      expect((await fetch(sibling.url + '/attachments/' + file, { headers })).status).toBe(404);
      expect(
        (
          await fetch(sibling.url + '/messages', {
            method: 'POST',
            headers,
            body: JSON.stringify({ channel: 'other', text: 'wrong lane', attachments: [file] })
          })
        ).status
      ).toBe(404);
      expect((await fetch(sibling.url + '/messages/' + id, { headers })).ok).toBe(false);
    } finally {
      await sibling.close();
    }
    await f.restart();
    const downloaded = await request('/attachments/' + file);
    expect(downloaded.headers.get('cache-control')).toContain('no-store');
    expect(await downloaded.text()).toBe('verified bytes');
    expect((await (await request('/messages/' + id)).json()).message.id).toBe(id);
    expect(
      await runBoardConnection(f.dir, [
        name,
        lane,
        '--credential-file',
        key,
        '--',
        process.execPath,
        resolve('node_modules/@vercel/board/dist/cli.mjs'),
        'whoami'
      ])
    ).toBe(0);
    await f.board.spaces!.revoke({ reader: owner, name, id: x.grant.id, request: 'revoke' });
    expect((await request('/attachments/' + file)).status).toBe(404);
    for (const table of ['board_events', 'outbox', 'inputs', 'approvals', 'bindings'])
      {expect(f.store.db.query('SELECT count(*) AS n FROM ' + table).get()).toEqual({ n: 0 });}
  } finally {
    await x.close();
  }
}, 20_000);

test('long polling and SSE resume across writes, advance filtered cursors, and notice revocation', async () => {
  const x = await setup();
  try {
    const { request, f, name, lane, owner } = x;
    const head = (await (await request('/events')).json()).cursor;
    const following = request('/events?after=' + head + '&wait=3');
    await f.board.spaces!.post({ reader: owner, name, path: lane, text: 'one', request: 'first' });
    const events = await (await following).json();
    expect(events.events.some((e: { message?: { text: string } }) => e.message?.text === 'one')).toBe(true);
    const after = events.cursor;
    await f.board.spaces!.post({ reader: owner, name, path: 'other', text: 'an invisible event', request: 'hidden' });
    const skipped = await (await request('/events?after=' + after + '&wait=0.2')).json();
    expect(skipped.events).toEqual([]);
    expect(Number(skipped.cursor)).toBeGreaterThan(Number(after));
    const abort = new AbortController();
    const stream = await request(
      '/events?last=5',
      undefined,
      { accept: 'text/event-stream', 'last-event-id': skipped.cursor },
      abort.signal
    );
    expect(stream.headers.get('content-type')).toBe('text/event-stream');
    const frames = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect((await frames.read()).value).toContain('id: ' + skipped.cursor);
    await request('/messages', { channel: lane, text: 'two' });
    const second = (await frames.read()).value!;
    expect(second).toContain('event: board');
    expect(second).toContain('"text":"two"');
    expect(second).not.toContain('invisible');
    const head2 = (await (await request('/events')).json()).cursor;
    const waiting = request('/events?wait=5&after=' + head2);
    await f.board.spaces!.revoke({ reader: owner, name, id: x.grant.id, request: 'withdraw' });
    expect((await waiting).status).toBe(404);
    expect((await frames.read()).done).toBe(true);
    abort.abort();
  } finally {
    await x.close();
  }
}, 15_000);

test('two SDK connections contend for native task claims, resume a waiting pool, and enforce the current forum audience', async () => {
  const x = await setup();
  try {
    const { request, lane, owner, f, key, name } = x;
    const create = await request('/tasks/batch', {
      channel: lane,
      id: 'batch-one',
      tasks: [
        { key: 'build', text: 'Build' },
        { text: 'Publish', needs: [{ key: 'build' }] }
      ]
    });
    const body = await create.json();
    expect(create.status).toBe(201);
    const [one, two] = body.tasks;
    const replay = await (await request('/tasks/batch/batch-one')).json();
    expect(replay.tasks.map((t: { id: string }) => t.id)).toEqual([one.id, two.id]);
    const attempts = await Promise.all([
      request('/tasks/' + one.id + '/claim', {}),
      request('/tasks/' + one.id + '/claim', {})
    ]);
    expect(attempts.map((r) => r.status).toSorted((low, high) => low - high)).toEqual([200, 409]);
    const held = (await attempts.find((r) => r.ok)!.json()).claim;
    const pending = request('/tasks/claim', { channel: lane, wait: 3 });
    expect(
      (await request('/tasks/' + one.id + '/complete', { epoch: held.epoch, token: held.token, result: 'built' })).ok
    ).toBe(true);
    const claimed = await (await pending).json();
    expect(claimed.task.id).toBe(two.id);
    const reset = await f.run('prepare-rotation', x.agent, '--credential-file', join(f.dir, 'new.key'));
    f.board.decisions.rotation(bob, reset.request, true);
    expect((await request('/tasks')).status).toBe(404);
    await expect(openBoardConnection(f.dir, name, lane, key)).rejects.toThrow();
    const newConnection = await openBoardConnection(f.dir, name, lane, join(f.dir, 'new.key'));
    try {
      f.access(async () => false);
      expect(
        (
          await fetch(newConnection.url + '/messages/' + two.id, {
            headers: { authorization: 'Bearer ' + newConnection.token }
          })
        ).status
      ).toBe(404);
      f.access(async () => true);
      expect((await f.board.spaces!.message({ reader: owner, name, path: lane, id: one.id })).text).toBe('Build');
    } finally {
      await newConnection.close();
    }
  } finally {
    await x.close();
  }
}, 15_000);

test('same-lane readers need a published reference to download staged bytes, and lose it when its reply is deleted', async () => {
  const x = await setup();
  try {
    const { request, owner, lane, f, name, connection } = x;
    const peerKey = join(f.dir, 'peer.key');
    const { agent } = await f.run('pair', alice, 'second', '--credential-file', peerKey);
    await f.board.spaces!.grant({ reader: owner, name, pattern: lane, target: 'agent:' + agent, rights: 'reader', request: 'read-only' });
    const peer = await openBoardConnection(f.dir, name, lane, peerKey);
    try {
      const upload = await fetch(connection.url + '/attachments', {
        method: 'POST',
        body: 'sample',
        headers: { authorization: 'Bearer ' + connection.token, 'x-board-filename': 'test.txt' }
      });
      const file = (await upload.json()).attachment;
      const get = () =>
        fetch(peer.url + '/attachments/' + file.id, { headers: { authorization: 'Bearer ' + peer.token } });
      expect((await get()).status).toBe(404);
      const root = (await (await request('/messages', { channel: lane, text: 'Root' })).json()).message;
      const reply = (
        await (await request('/messages', { re: root.id, text: 'Attached', attachments: [file.id] })).json()
      ).message;
      expect(await (await get()).text()).toBe('sample');
      expect((await f.board.spaces!.download({ reader: owner, name, path: lane, messageId: reply.id, fileId: file.id })).bytes.toString()).toBe('sample');
      await expect(f.board.spaces!.download({ reader: owner, name, path: lane, messageId: root.id, fileId: file.id })).rejects.toThrow('unavailable');
      expect((await request('/messages/' + reply.id + '/delete', {})).ok).toBe(true);
      expect((await get()).status).toBe(404);
      await expect(f.board.spaces!.download({ reader: owner, name, path: lane, messageId: reply.id, fileId: file.id })).rejects.toThrow('unavailable');
    } finally {
      await peer.close();
    }
  } finally {
    await x.close();
  }
});

test('a manager previews an immutable schema and a scoped worker posts validated data that opens on mobile', async () => {
  const x = await setup();
  try {
    const { request, owner, lane, f, name, key } = x;
    const { interactSpaces } = await import('../src/discord-spaces.js');
    const { chatDevice } = await import('../scripts/swarm-chat-fixture.js');
    const { config, forum } = await import('./board-navigation-fixture.js');
    const { block } = await import('@vercel/board/schemas');
    const phone = chatDevice({
      invoke: (i) => interactSpaces(i, f.board, { ...config, boardSpaces: true, boardOperatorUserIds: [alice] }),
      guild: '6',
      forum,
      channel: '81',
      owner: alice,
    });
    const entry = await phone({ command: 'space', strings: { board: name } });
    const schemas = await phone({ button: entry.control('Schemas') });
    const form = await phone({ button: schemas.control('Register schema') });
    const schema = { type: 'object', required: ['pass'], properties: { pass: { type: 'boolean' } } };
    const preview = await phone({
      submit: form.modal!.custom_id,
      fields: { id: 'review@1', json: JSON.stringify(schema) }
    });
    expect(JSON.parse(preview.files[0]!.attachment.toString())).toEqual(schema);
    const accept = preview.control('Register this version');
    expect((await phone({ button: accept })).content).toContain('review@1');
    await f.restart();
    expect((await phone({ button: accept })).content).toContain('review@1');
    const definition = await f.run('space', 'schema', name, 'review@1', '--credential-file', key);
    expect(definition.schema.schema).toEqual(schema);
    await expect(
      f.board.spaces!.registerSchema(owner, name, { name: 'review', version: 1, schema: { type: 'object' } })
    ).rejects.toThrow('schema_immutable');
    expect((await request('/schemas', { name: 'other', version: 1, schema })).status).toBe(403);
    expect((await request('/messages', { channel: lane, text: block('review@1', { pass: 42 }) })).status).toBe(400);
    const accepted = await request('/messages', { channel: lane, text: block('review@1', { pass: true }) });
    expect(accepted.status).toBe(201);
    const list = await phone({ command: 'space', strings: { board: name, path: lane } });
    const detail = await phone({ select: list.control('Open a message'), values: ['0'] });
    const data = await phone({ button: detail.control('Structured data (1)') });
    expect(JSON.parse(data.files[0]!.attachment.toString())).toEqual([{ schema: 'review', version: 1, data: { pass: true } }]);
  } finally {
    await x.close();
  }
});

test('a rotated enrollment cannot finish a file download already in progress', async () => {
  const x = await setup();
  try {
    const { f, request, connection } = x;
    const rotation = await f.run('prepare-rotation', x.agent, '--credential-file', join(f.dir, 'rotated.key'));
    const staged = await fetch(connection.url + '/attachments', {
      method: 'POST',
      body: 'withheld file',
      headers: { authorization: 'Bearer ' + connection.token }
    });
    const { attachment } = await staged.json();
    const inside = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
    let calls = 0;
    f.access(async () => {
      if (++calls === 2) {
        inside.resolve();
        await release.promise;
      }
      return true;
    });
    const pending = request('/attachments/' + attachment.id);
    await inside.promise;
    f.board.decisions.rotation(bob, rotation.request, true);
    release.resolve();
    const result = await pending;
    expect(result.status).toBe(404);
    expect(await result.text()).not.toContain('withheld file');
  } finally {
    await x.close();
  }
});

test('a live connection observes the feature switch and resumes only its registered Board after re-enable', async () => {
  const x = await setup();
  try {
    const posted = (await (await x.request('/messages', { channel: x.lane, text: 'saved' })).json()).message;
    x.options.boardSpaces = false;
    await x.f.restart();
    expect((await x.request('/messages/' + posted.id)).status).toBe(404);
    x.options.boardSpaces = true;
    await x.f.restart();
    expect((await (await x.request('/messages/' + posted.id)).json()).message.text).toBe('saved');
    await x.connection.close();
    await expect(x.request('/me')).rejects.toThrow();
  } finally {
    await x.close();
  }
});
