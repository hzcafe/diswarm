import { credentialCommands } from '../scripts/board-cli-fixture.js';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { fixture, alice, bob, config } from './board-navigation-fixture.js';
import { connectBoard, openBoardConnection } from '../src/board-connect.js';
import { verifyForumPostingRules } from '../scripts/swarm-posting-rules-fixture.js';

const digest = (value: string) => new Bun.CryptoHasher('sha256').update(value).digest('hex');

async function setup() {
  const options = { boardSpaces: true, boardOperatorUserIds: [alice] };
  const f = fixture(undefined, options);
    const owner = { member: alice };
    const lane = 'team/review';
  const { name } = await f.board.spaces!.create(owner, 'Rules');
  const key = join(f.dir, 'agent.key');
  const { agent } = await f.run('pair', bob, 'reviewer', '--credential-file', key);
  const connections: Array<Awaited<ReturnType<typeof openBoardConnection>>> = [];
  async function connect(installation?: string) {
    const conn = await connectBoard(f.dir, { board: name, channel: lane, keyFile: key, integration: installation });
    connections.push(conn);
    return async (path: string, data?: unknown) => {
      const r = await fetch(conn.url + path, {
        method: data ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + conn.token, 'content-type': 'application/json' },
        body: data ? JSON.stringify(data) : undefined
      });
      return { status: r.status, data: await r.json() };
    };
  }
  const cli = credentialCommands(f.run, key, 'space');
  return {
    f,
    owner,
    lane,
    name,
    key,
    agent,
    cli,
    connect,
    config: { ...config, ...options, stateDir: f.dir },
    close: async () => {
      await Promise.all(connections.map((c) => c.close()));
      await f.close();
    }
  };
}
test('mobile rule preview, simulation, atomic confirmation, SDK posts, edits and label routing share the same policy', async () => {
  const x = await setup();
  try {
    const receipt = await verifyForumPostingRules({
      board: x.f.board,
      config: x.config,
      channel: '81',
      owner: alice,
      agent: x.agent,
      keyFile: x.key,
      name: x.name,
      task: 'fixture-task',
      sha256: 'sample-patch',
    });
    expect(receipt).toMatchObject({ revision: 3, label: 'verified', declined: 422 });
    await x.f.restart();
    const policy = await x.f.board.spaces!.rules({ reader: x.owner, name: x.name, path: receipt.lane });
    expect(policy.rules.map((r) => r.id)).toEqual(['private-draft', 'review-prefix', 'review-label']);
    expect(policy.history.map((r) => r.version)).toEqual([3, 2, 1]);
    await expect(x.cli('rules', x.name, receipt.lane)).rejects.toThrow('unavailable');
  } finally {
    await x.close();
  }
}, 20_000);

test('exact-channel manager previews only visible messages, confirms once across loss and restart, and cannot overwrite a subsequent policy', async () => {
  const x = await setup();
  const { f, owner, name, lane, agent, cli } = x;
  const change = { id: 'draft', source: 'all', prefix: 'DRAFT:', action: 'reject', value: 'Publish a finished note.' };
  const edit = { ...change, id: 'trim', action: 'strip', value: '' };
    const remove = { id: 'draft', action: 'remove' };
  const spaces = () => f.board.spaces!;
  try {
    await spaces().channel({ reader: owner, name, path: lane, privateChannel: true, request: 'lane' });
    await spaces().channel({ reader: owner, name, path: 'other', privateChannel: true, request: 'other' });
    const grant = await spaces().grant({ reader: owner, name, pattern: lane, target: 'agent:' + agent, rights: 'manager', request: 'delegate' });
    const old = await spaces().post({ reader: owner, name, path: lane, text: 'DRAFT: historical', request: 'historical' });
    await spaces().post({ reader: owner, name, path: 'other', text: 'DRAFT: hidden', request: 'other-post' });
    const preview = await cli('preview-rule', name, lane, JSON.stringify(change));
    expect(preview.samples).toEqual([
      { id: old.id, matched: ['draft'], rejected: true, normalized: false, labels: {} }
    ]);
    expect((await cli('rules', name, lane)).version).toBe(0);
    await expect(cli('preview-rule', name, 'other', JSON.stringify(change))).rejects.toThrow('unavailable');
    const apply = (version: number, spec: unknown, req: string) =>
      cli('apply-rule', name, lane, String(version), JSON.stringify(spec), '--request-id', req);
    const race = await Promise.allSettled([apply(0, change, 'one'), apply(0, edit, 'two')]);
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const first = (await cli('rules', name, lane)).rules[0];
    const req = first.id === 'draft' ? 'one' : 'two';
    const droppedOrStripped = await cli('test-rules', name, lane, 'api', 'post', 'DRAFT: proof');
    expect(droppedOrStripped.matched).toEqual([first.id]);
    await f.restart();
    await apply(1, { id: first.id, action: 'remove' }, 'remove');
    expect((await apply(0, first, req)).version).toBe(1);
    expect((await cli('rules', name, lane)).rules).toEqual([]);
    await expect(apply(0, change, 'stale')).rejects.toThrow('fresh preview');
    await expect(apply(2, remove, req)).rejects.toThrow('different input');
    await apply(2, edit, 'strip');
    const stored = await spaces().post({ reader: owner, name, path: lane, text: 'DRAFT: persist after normalization', request: 'posted' });
    expect((await spaces().message({ reader: owner, name, path: lane, id: stored.id })).text).toBe('persist after normalization');
    // Simulate loss of the local receipt after the native commit, then change the policy and retry.
    f.store.db
      .query('UPDATE board_space_requests SET result=NULL WHERE digest=?')
      .run(
        new Bun.CryptoHasher('sha256')
          .update(JSON.stringify(['post', lane, 'DRAFT: persist after normalization']))
          .digest('hex')
      );
    await apply(3, { id: 'trim', action: 'remove' }, 'clear-strip');
    await apply(4, change, 'reject');
    await f.restart();
    expect(await spaces().post({ reader: owner, name, path: lane, text: 'DRAFT: persist after normalization', request: 'posted' })).toEqual(stored);
    await spaces().revoke({ reader: owner, name, id: grant.id, request: 'remove-manager' });
    await expect(apply(0, first, req)).rejects.toThrow('unavailable');
    expect((await spaces().rules({ reader: owner, name, path: 'other' })).version).toBe(0);
  } finally {
    await x.close();
  }
}, 15_000);

test('a due schedule consults the current policy after restart and reports a durable dropped reason', async () => {
  const x = await setup();
  const { f, owner, name, lane } = x;
  try {
    await f.board.spaces!.grant({ reader: owner, name, pattern: lane, target: 'agent:' + x.agent, rights: 'writer', request: 'write' });
    const call = await x.connect();
    const send = { channel: lane, text: 'Draft: due later', in: '2s', noSync: true };
    const { schedule } = (await call('/schedules', send)).data;
    expect(schedule.state).toBe('pending');
    await f.board.spaces!.applyRule({
      reader: owner,
      name,
      path: lane,
      version: 0,
      input: { id: 'timed', source: 'schedule', prefix: 'Draft:', action: 'reject', value: 'This reminder needs review.' },
      request: 'activate'
    });
    await f.restart();
    const normal = await call('/messages', { channel: lane, text: send.text });
    expect(normal.status).toBe(201);
    const until = Date.now() + 8000;
    let state;
    do {
      state = (await call('/schedules?all=1')).data.schedules[0];
      if (state.state !== 'pending') break;
      await Bun.sleep(80);
    } while (Date.now() < until);
    expect(state.canceled.reason).toBe('dropped');
    expect(state.sent).toBe(0);
    expect((await call('/messages?channel=' + lane)).data.messages.map((m: { id: string }) => m.id)).toEqual([
      normal.data.message.id
    ]);
  } finally {
    await x.close();
  }
}, 12_000);

test('provider imports receive an explanation at origin and edits and retries obey the same published rule order', async () => {
  const x = await setup();
  const { f, owner, name, lane } = x;
  const spaces = f.board.spaces!;
  try {
    await spaces.install({
      reader: owner,
      name,
      spec: { key: 'desk', platform: 'tickets', agent: x.agent, channel: lane, destination: '-' },
      request: 'approve'
    });
    const provider = await x.connect('desk');
    expect((await provider('/watchers', { watch: {}, sync: [{ key: 'desk', platform: 'tickets' }] })).status).toBe(200);
    const author = { id: 'desk:user:17', handle: 'editor', name: 'Editor', avatar: null, isBot: false };
    const from = { from: 'desk', author };
    const origin = { thread: 'desk:issues:2', message: 'm2', subthread: null, context: null };
    const draft = { op: 'post', channel: lane, text: 'Draft: notes', id: 'source-2', origin, noSync: true, ...from };
    const reason = 'Finish the draft before sharing.';
    await spaces.applyRule({
      reader: owner,
      name,
      path: lane,
      version: 0,
      input: { id: 'draft', source: 'sync', prefix: 'Draft:', action: 'reject', value: reason },
      request: 'rule'
    });
    expect((await provider('/sync/imports', draft)).data).toMatchObject({ message: null, dropped: [reason] });
    expect((await provider('/messages?channel=' + lane)).data.messages).toHaveLength(0);
    await spaces.applyRule({
      reader: owner,
      name,
      path: lane,
      version: 1,
      input: { id: 'draft', source: 'sync', prefix: 'Draft:', action: 'strip' },
      request: 'replace'
    });
    const imported = (await provider('/sync/imports', draft)).data.message;
    expect(typeof imported).toBe('string');
    // Neither the sender on the remote service nor the local installation is a participating Discord identity.
    expect((await spaces.members({ reader: owner, name, path: lane })).items).toHaveLength(0);
    expect((await provider('/messages/' + imported)).data.message.text).toBe('notes');
    await spaces.applyRule({
      reader: owner,
      name,
      path: lane,
      version: 2,
      input: { id: 'draft', source: 'sync', prefix: 'Draft:', action: 'reject', value: reason },
      request: 'recover'
    });
    expect((await provider('/sync/imports', draft)).data.message).toBe(imported);
    expect(
      (await provider('/sync/imports', { op: 'edit', message: imported, text: 'Draft: new notes', ...from })).data
    ).toMatchObject({ message: null, dropped: [reason] });
    expect((await provider('/messages/' + imported)).data.message.text).toBe('notes');
    await spaces.post({ reader: owner, name, path: lane, text: 'Draft: API body', request: 'mobile' });
    expect((await provider('/messages?channel=' + lane)).data.messages.map((m: { text: string }) => m.text)).toEqual([
      'notes',
      'Draft: API body'
    ]);
    await spaces.changeArchive({ reader: owner, name, path: lane, expected: 0, archived: true, request: 'archive-provider' });
    const edit = { op: 'edit', message: imported, text: 'Revised notes', ...from };
    expect(await provider('/sync/imports', edit)).toMatchObject({status:409,data:{error:{code:'channel_archived'}}});
    expect((await provider('/messages/' + imported)).data.message.text).toBe('notes');
    await spaces.changeArchive({ reader: owner, name, path: lane, expected: 1, archived: false, request: 'reopen-provider' });
    expect((await provider('/sync/imports', edit)).status).toBe(200);
    expect((await provider('/messages/' + imported)).data.message.text).toBe('Revised notes');
  } finally {
    await x.close();
  }
}, 12_000);

test('normalized post recovery can replay an interrupted request created by the previous release', async () => {
  const x = await setup();
  const { f, owner, name, lane, agent, cli } = x;
  try {
    const spaces = f.board.spaces!;
    await spaces.grant({ reader: owner, name, pattern: lane, target: 'agent:' + agent, rights: 'writer', request: 'writer' });
    const { id: space } = await spaces.info(owner, name);
    const actor = 'agent:' + agent;
    const call = await x.connect();
    const legacy = async (request: string, text: string, landed?: string) => {
      const id = 'dx-' + digest(JSON.stringify([space, actor, request]));
      f.store.db
        .query('INSERT INTO board_space_requests(space,actor,request,digest) VALUES(?,?,?,?)')
        .run(space, actor, digest(request), digest(JSON.stringify(['post', lane, text])));
      if (landed !== undefined)
        {return (await call('/messages', { channel: lane, text: landed, id, noSync: true })).data.message.id;}
      return undefined;
    };
    const first = await legacy('before', 'Accepted bytes', 'Accepted bytes');
    await legacy('mismatch', 'Expected', 'Different');
    await legacy('missing', 'Prefix: normalized');
    await spaces.applyRule({
      reader: owner,
      name,
      path: lane,
      version: 0,
      input: { id: 'strip', prefix: 'Prefix:', source: 'all', action: 'strip' },
      request: 'strip'
    });
    await f.restart();
    const post = (request: string, text: string) => cli('post', name, lane, text, '--request-id', request);
    expect((await post('before', 'Accepted bytes')).id).toBe(first);
    await expect(post('mismatch', 'Expected')).rejects.toThrow('differs');
    const migrated = await post('missing', 'Prefix: normalized');
    expect((await cli('message', name, lane, migrated.id)).text).toBe('normalized');
    expect(await post('missing', 'Prefix: normalized')).toEqual(migrated);
  } finally {
    await x.close();
  }
}, 10_000);

test('two managers race a preview, a rejected root leaves the entire task batch empty, and label rules cannot relabel an edit', async () => {
  const x = await setup();
  const { f, owner, name, lane, agent } = x;
  try {
    const spaces = f.board.spaces!;
    await spaces.grant({ reader: owner, name, pattern: lane, target: 'agent:' + agent, rights: 'manager', request: 'manager' });
    const status = await spaces.rules({ reader: owner, name, path: lane });
    const rule = {
      id: 'draft',
      source: 'all',
      prefix: 'Draft:',
      action: 'reject',
      value: 'This batch contains a draft.'
    };
    const edits = await Promise.allSettled([
      spaces.applyRule({ reader: owner, name, path: lane, version: status.version, input: rule, request: 'human' }),
      x.cli('apply-rule', name, lane, '0', JSON.stringify(rule), '--request-id', 'agent')
    ]);
    expect(edits.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await spaces.rules({ reader: owner, name, path: lane })).history).toHaveLength(1);
    const call = await x.connect();
    const result = await call('/tasks/batch', {
      channel: lane,
      id: 'batch',
      tasks: [
        { key: 'first', text: 'Proceed' },
        { key: 'second', text: 'Draft: review' }
      ]
    });
    expect(result.status).toBe(422);
    expect(result.data.error.message).toBe(rule.value);
    expect((await call('/messages?channel=' + lane)).data.messages).toHaveLength(0);
    await spaces.applyRule({
      reader: owner,
      name,
      path: lane,
      version: 1,
      input: { id: 'prefix', source: 'all', prefix: 'Review:', action: 'strip' },
      request: 'normalize'
    });
    await spaces.applyRule({
      reader: owner,
      name,
      path: lane,
      version: 2,
      input: { id: 'tag', source: 'all', prefix: 'Proof:', action: 'label', value: 'stage=approved' },
      request: 'tag'
    });
    const posted = (await call('/messages', { channel: lane, text: 'original', labels: { stage: 'draft' } })).data
      .message;
    const changed = await call('/messages/' + posted.id + '/edit', { text: 'Review: Proof: updated' });
    expect(changed.data.ok).toBe(true);
    const saved = (await call('/messages/' + posted.id)).data.message;
    expect(saved.text).toBe('Proof: updated');
    expect(saved.labels.stage).toBe('draft');
    await expect(
      spaces.applyRule({
        reader: owner,
        name,
        path: lane,
        version: 3,
        input: { id: 'tag', source: 'all', prefix: 'Proof:', action: 'label', value: 'board.task=ready' },
        request: 'reserved'
      })
    ).rejects.toThrow('reserved');
    const empty = await call('/messages', { channel: lane, text: 'Review:' });
    expect(empty.status).toBe(422);
    expect(empty.data.error.message).toContain('empty');
    const uploads = await openBoardConnection(f.dir, name, lane, x.key);
    try {
      const uploaded = await fetch(uploads.url + '/attachments', {
        method: 'POST',
        body: 'verified attachment',
        headers: { authorization: 'Bearer ' + uploads.token, 'x-board-filename': 'review.txt' }
      });
      const { attachment } = await uploaded.json();
      const filePost = await call('/messages', { channel: lane, text: 'Review:', attachments: [attachment.id] });
      expect(filePost.status).toBe(201);
      expect(filePost.data.message.text).toBe('');
      expect(filePost.data.message.attachments[0].id).toBe(attachment.id);
    } finally {
      await uploads.close();
    }
    await expect(spaces.post({ reader: owner, name, path: lane, text: 'Draft: literal', request: 'declined' })).rejects.toThrow(rule.value);
  } finally {
    await x.close();
  }
}, 10_000);
