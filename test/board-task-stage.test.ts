import { expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.js';
import { TaskBoard, type BoardCommand } from '../src/board.js';
import { openBoardAuthority } from '../src/board-authority.js';
import { sourceState, stageBoardTasks, type StageReport } from '../src/board-task-stage.js';
import { discussionPlan } from '../src/board-task-discussion.js';
import { recoverBoardTasks } from '../src/board-task-recovery.js';
import { BoardService, boardCli } from '../src/board-service.js';

type MappingRow = { source: string };
type CopyRow = { message: string };
type DeferredRow = { reason: string };
type NativeReply = { id: string; labels: Record<string, string> };

test('offline staging verifies journal, task graph, receipts, paused states and a cold read before publication', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dx-stage-'));
  const source = join(dir, 'source');
    const output = join(dir, 'output');
    const db = join(source, 'discordex.sqlite');
  const store = new Store(db);
    const board = new TaskBoard(store, '7', () => {});
  const owner = 'local:11+operator';
    const worker = 'local:11+worker';
    const token = randomBytes(32).toString('base64url');
  const act = (who: string, command: BoardCommand) => board.execute(who, crypto.randomUUID(), command);
  const root = (text: string, needs: string[] = []) => act(owner, { action: 'create', text, needs });
  const claim = (id: string) => act(worker, { action: 'claim', id, token });
  try {
    const done = root('Approved patch');
    const claimed = claim(done.id);
    await expect(stageBoardTasks(source, '7', output)).rejects.toThrow('Drain');
    act(worker, { action: 'complete', id: done.id, epoch: claimed.epoch, token, result: 'Verified' });
    const ready = root('Revised proposal', [done.id]);
    for (let i = 0; i < 2; i++) act(worker, { action: 'release', id: ready.id, epoch: claim(ready.id).epoch, token });
    const waiting = root('Wait for revision', [ready.id]);
    act(owner, { action: 'assign', id: waiting.id, assignee: worker });
    const failed = root('Failed');
      const canceled = root('Canceled');
      const held = root('Owner hold');
      const asked = root('Worker question');
    act(worker, { action: 'fail', id: failed.id, epoch: claim(failed.id).epoch, token, result: 'Test failed' });
    act(owner, { action: 'hold', id: canceled.id, reason: 'Check', kind: 'needs_input' });
    act(owner, { action: 'cancel', id: canceled.id, reason: 'Superseded' });
    act(owner, { action: 'hold', id: held.id, kind: 'approval', reason: 'Approve?' });
    act(worker, { action: 'ask', id: asked.id, token, epoch: claim(asked.id).epoch, result: 'Which baseline?' });
    act('discord:42', { action: 'create', text: 'Second owner', needs: [], labels: { lane: 'review' } });
    store.setMeta('board-inbox:7:9', '101');
    const [staged, concurrent] = await Promise.all([stageBoardTasks(source, '7', output), stageBoardTasks(source, '7', output)]);
    expect(concurrent).toEqual({ ...staged, reused: !staged.reused });
    expect(staged).toMatchObject({ tasks: 8, ingressCursors: 1 });
    const manifestFile = join(staged.directory, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
    expect(manifest.mappings.find((row: MappingRow) => row.source === ready.id)).toMatchObject({
      sourceEpoch: 2,
      upstreamEpoch: 0
    });
    expect(await stageBoardTasks(source, '7', output)).toMatchObject({ directory: staged.directory, reused: true });
    const old = join(dir, 'parked-v2');
      const oldFork = join(dir, 'working-v2');
    await cp(staged.directory, old, { recursive: true });
    await cp(join(old, 'upstream'), oldFork, { recursive: true });
    const { discussion, ...previous } = manifest;
    expect(discussion.copies).toHaveLength(0);
    await writeFile(join(old, 'manifest.json'), JSON.stringify({ ...previous, format: 2 }));
    const fallback = await recoverBoardTasks({ backup: source, stage: old, changed: oldFork, output: join(dir, 'old-recoveries') });
    expect(fallback.tasks).toBe(8);
    expect(fallback.originalDiscussionCopies).toBe(0);
    const oldManifest = join(old, 'manifest.json');
    await writeFile(oldManifest, JSON.stringify({ ...previous, format: 2, extra: true }));
    await expect(recoverBoardTasks({ backup: source, stage: old, changed: oldFork, output: join(dir, 'old-recoveries') })).rejects.toThrow('checkpoint changed');
    await writeFile(oldManifest, JSON.stringify({ ...previous, format: 3, discussion: { copies: null } }));
    await expect(recoverBoardTasks({ backup: source, stage: old, changed: oldFork, output: join(dir, 'old-recoveries') })).rejects.toThrow('Use a sealed task stage');
    const untouched = await readFile(db);
    const original = await readFile(manifestFile);
    await writeFile(manifestFile, JSON.stringify({ ...manifest, requestReceipts: 0 }));
    await expect(stageBoardTasks(source, '7', output)).rejects.toThrow('checkpoint');
    await writeFile(manifestFile, original);
    const target = await openBoardAuthority(join(staged.directory, 'upstream'));
    try {
      const extra = await target.request(owner, '/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'Unexpected extra work', channel: 'tasks/7' })
      });
      expect(extra.ok).toBe(true);
      const item = await extra.json();
      expect((await target.request(owner, '/messages/' + item.task.id)).ok).toBe(true);
    } finally {
      await target.close();
    }
    await expect(stageBoardTasks(source, '7', output)).rejects.toThrow('Unexpected task');
    expect(await readFile(db)).toEqual(untouched);
    store.db.query("UPDATE board_tasks SET view=json_set(view,'$.text','Corrupt projection') WHERE id=?").run(done.id);
    await expect(stageBoardTasks(source, '7', output)).rejects.toThrow('differs from its history');
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a staged task on the second listing page keeps its source identity and is checked again on reuse', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dx-stage-pages-'));
  const source = join(dir, 'source'); const output = join(dir, 'output'); const owner = 'discord:42';
  const store = new Store(join(source, 'discordex.sqlite'));
  try {
    const board = new TaskBoard(store, '7', () => {});
    const ids = Array.from({ length: 101 }, (_, i) =>
      board.execute(owner, String(i), { action: 'create', text: 'Same task text', needs: [] }).id);
    const stage = await stageBoardTasks(source, '7', output);
    const manifest: StageReport = JSON.parse(await readFile(join(stage.directory, 'manifest.json'), 'utf8'));
    expect(manifest.mappings.map(m => m.source)).toEqual(ids.toSorted());
    const last = manifest.mappings.toSorted((a, b) => Number(b.upstream) - Number(a.upstream))[0]!;
    {
      await using authority = await openBoardAuthority(join(stage.directory, 'upstream'));
      const canceled = await authority.request(owner, '/tasks/' + last.upstream + '/cancel', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'Changed after staging' })
      });
      expect(canceled.ok).toBe(true);
    }
    await expect(stageBoardTasks(source, '7', output)).rejects.toThrow('Native read-back differs from original task ' + last.source);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

test('independent native authorities cannot preserve a short remaining lease or import its former epoch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dx-lease-'));
  const store = new Store(':memory:');
  let now = 1000;
  const board = new TaskBoard(store, '7', () => {}, { now: () => now }
  );
  const actor = 'local:11+worker';
    const token = randomBytes(32).toString('base64url');
  const act = (command: BoardCommand) => board.execute(actor, crypto.randomUUID(), command);
  const authority = await openBoardAuthority(dir);
  const post = (path: string, payload: unknown) =>
    authority.request(actor, path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    });
  try {
    const { id } = act({ action: 'create', text: 'Check claim continuity', needs: [] });
    const first = act({ action: 'claim', id, token });
    act({ action: 'release', id, epoch: first.epoch, token });
    const current = act({ action: 'claim', id, token });
    now = current.until! - 5000;
    expect(current.epoch).toBe(2);
    const { task } = await (await post('/tasks', { channel: 'tasks/7', text: 'Check claim continuity' })).json();
    const path = '/tasks/' + task.id;
    expect((await post(path + '/claim', { lease: (current.until! - now) / 1000, token })).status).toBe(400);
    const { claim } = await (await post(path + '/claim', { lease: 30, token })).json();
    expect(claim).toMatchObject({ epoch: 1, token });
    expect((await post(path + '/renew', { epoch: current.epoch, token })).ok).toBe(false);
    expect((await post(path + '/complete', { epoch: current.epoch, token, result: 'Verified' })).ok).toBe(false);
    expect((await post(path + '/complete', { epoch: claim.epoch, token, result: 'Verified' })).ok).toBe(true);
    const readback = await (await authority.request(actor, '/messages/' + task.id)).json();
    expect(readback.message.task.state).toBe('completed');
  } finally {
    await authority.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('edited incoming and settled outgoing replies reproduce sealed discussion fingerprints across format versions', () => {
  const store = new Store(':memory:');
  const forum = '7'; const actor = 'discord:71'; const task = 'recorded-task'; const channel = '81';
  try {
    const board = new TaskBoard(store, forum, () => {});
    const entry = store.db.transaction(() => {
      board.restoreFact(task, { actor, at: 1000, fact: { type: 'message.posted', text: 'Review' } });
      board.restoreFact(task, { actor, at: 1001, fact: { type: 'task.created', needs: [], channel, recordAfter: '100' } });
      const source = { channel, message: '101' };
      board.restoreFact(task, { actor, at: 1002, fact: { type: 'message.replied', source, text: 'Draft' } });
      board.restoreFact(task, { actor, at: 1003, fact: { type: 'message.edited', source: { ...source, editedAt: 1003 }, text: 'Ready' } });
      return board.restoreFact(task, { actor, at: 1004, fact: { type: 'message.replied', text: 'Reviewed', replyTo: '101' } });
    })();
    store.enqueue('board-entry:' + forum + ':' + entry, channel, {
      content: 'Reviewed', card: { title: 'Reply', subtitle: actor },
      boardTask: { forum, id: task, state: 'ready', entry, replyTo: '101' }
    });
    store.delivered(store.outgoing()[0]!, '102');
    const source = sourceState(store.db, forum);
    expect(discussionPlan(store.db, source).fingerprint)
      .toBe('d09040e9bc08bdd7a0c88de6752b684f077d534c193f7d61046c63320da2d0cd');
    expect(discussionPlan(store.db, source, { copies: [], deferred: [] }).fingerprint)
      .toBe('19b307270ee1bf412c238f4f6b75439d8dc07d261014d2b75419c6d96fd6ba8a');
  } finally {
    store.close();
  }
});

test('a source is refused when an enrollment recorded by the native writer names another owner or a missing agent', () => {
  const store = new Store(':memory:');
  const forum = '7'; const actor = 'discord:71'; const task = 'recorded-task';
  try {
    const board = new TaskBoard(store, forum, () => {});
    store.db.transaction(() => {
      board.restoreFact(task, { actor, at: 1000, fact: { type: 'message.posted', text: 'Review' } });
      board.restoreFact(task, { actor, at: 1001, fact: { type: 'task.created', needs: [], channel: null } });
    })();
    store.db.exec(`CREATE TABLE board_agents(
      forum TEXT NOT NULL, agent TEXT NOT NULL, owner TEXT NOT NULL, name TEXT NOT NULL, digest TEXT NOT NULL,
      PRIMARY KEY(forum,agent), UNIQUE(forum,digest));
      CREATE TABLE board_native_enrollments(
      forum TEXT NOT NULL,ticket TEXT NOT NULL,agent TEXT NOT NULL,owner TEXT NOT NULL,PRIMARY KEY(forum,ticket,agent));
      INSERT INTO board_agents VALUES('7','later-agent','71','worker','credential');
      INSERT INTO board_native_enrollments VALUES('7','ticket','later-agent','71');`);
    store.setMeta('board-source-handoff:' + forum, JSON.stringify({ state: 'native', ticket: 'ticket' }));
    expect(sourceState(store.db, forum).agents.get('agent:later-agent')).toBe('discord:71');
    store.db.exec("UPDATE board_native_enrollments SET owner='72'");
    expect(() => sourceState(store.db, forum)).toThrow('A native enrollment has a different owner.');
    store.db.exec("UPDATE board_native_enrollments SET owner='71',agent='unknown-agent'");
    expect(() => sourceState(store.db, forum)).toThrow('A recorded native enrollment is absent.');
  } finally {
    store.close();
  }
});

test('stage the current Discord discussion with stable reply targets, cold evidence and authenticated copy receipts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dx-discussion-stage-'));
    const source = join(dir, 'source');
    const stages = join(dir, 'stages');
  const db = new Store(join(source, 'discordex.sqlite'));
    const forum = '7';
    const post = '81';
    const owner = 'discord:71';
    const actor = 'local:11+review';
    const b = new BoardService({ store: db, forum, flush: () => {} });
  const task = b.act(owner, 'adopt', {
    action: 'create',
    channel: post,
    recordAfter: '100',
    needs: [],
    text: 'Review the patch'
  });
  const incoming = (id: string, text: string, editedAt?: number, replyTo?: string) =>
    b.post({ actor: owner, request: [id, editedAt, replyTo].join('-'), input: [id, text], id: task.id, entry: {
      text,
      source: { channel: post, message: id, editedAt, replyTo }
    } });
  incoming('104', 'Arrived first', undefined, '102');
  const original = incoming('101', 'Draft');
  const edited = incoming('101', 'Answer', 5678);
  incoming('102', 'Reply to answer', undefined, '101');
  b.post({ actor: owner, request: 'notice', input: 'notice', id: task.id, entry: {
    source: { channel: post, message: '105' },
    text: 'First version',
    notices: ['Unavailable attachment']
  } });
  incoming('105', 'Complete replacement', 1234);
  incoming('103', 'Withdrawn');
  b.removeMessage(post, '103');
  const expiredMessage = '209';
  b.post({ actor, request: 'waiting', input: 'waiting', id: task.id, entry: { text: 'Unconfirmed' } });
  const bytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9W+ZRFkAAAAASUVORK5CYII=',
      'base64'
    );
    const digest = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
  const file = { hash: digest, size: bytes.length, kind: 'file' as const, name: 'evidence one.png' };
  const entry = b.post({ actor, request: 'staged-file', input: 'file', id: task.id, entry: { text: 'Candidate', files: [file], replyTo: '102' }, files: [
    { ...file, data: bytes }
  ] });
  const settle = (seq: number, id: string) =>
    db.db
      .query('UPDATE outbox SET pending=0,partial=0,blocked=0,message=? WHERE key=?')
      .run(id, 'board-entry:' + forum + ':' + seq);
  settle(entry.seq, '200');
  db.setMeta('attachments:' + post + ':200', JSON.stringify([{ hash: digest, name: file.name, id: '201' }]));
  b.tasks.react({ actor, request: 'initial-reaction' }, task.id, { entry: entry.seq, emoji: 'heart', on: true });
  const missed = b.post({ actor, request: 'incomplete', input: 'incomplete', id: task.id, entry: { text: 'File never delivered', files: [file] }, files: [
    { ...file, data: bytes }
  ] });
  settle(missed.seq, expiredMessage);
  for (let i = 0; i < 101; i++) incoming(String(500 + i), 'Paged reply ' + i);
  try {
    const stage = await stageBoardTasks(source, forum, stages);
    const manifest = JSON.parse(await readFile(join(stage.directory, 'manifest.json'), 'utf8'));
    expect(stage.discussionCopies).toBe(106);
    const copies = manifest.discussion.copies;
    const first = copies.find((c: CopyRow) => c.message === '101');
      const second = copies.find((c: CopyRow) => c.message === '102');
      const proof = copies.find((c: CopyRow) => c.message === '200');
    expect(first).toMatchObject({ task: task.id, entry: original.seq, revision: edited.seq, direction: 'incoming' });
    expect(proof.files[0]).toMatchObject({
      name: file.name,
      hash: digest,
      size: bytes.length,
      discordId: '201',
      type: 'image/png'
    });
    expect(manifest.discussion.deferred.map((d: DeferredRow) => d.reason)).toEqual(
      expect.arrayContaining([
        'deleted',
        'superseded by edit',
        'missing Discord attachment receipt',
        'missing settled Discord delivery'
      ])
    );
    expect(copies.some((c: CopyRow) => c.message === '103' || c.message === expiredMessage)).toBe(false);
    expect((await stageBoardTasks(source, forum, stages)).reused).toBe(true);
    const fork = join(dir, 'working');
    await cp(join(stage.directory, 'upstream'), fork, { recursive: true });
    const native = await openBoardAuthority(fork);
    try {
      const page = await native.request(
        actor,
        '/messages/' + manifest.mappings[0].upstream + '?after=' + manifest.mappings[0].upstream + '&limit=100'
      );
      const replies = (await page.json()).replies;
      expect(replies.find((m: NativeReply) => m.id === first.native).text).toBe('Answer');
      expect(replies.find((m: NativeReply) => m.labels['discord.message'] === '105').text).toBe('Complete replacement');
      expect(replies.find((m: NativeReply) => m.labels['discord.message'] === '104').replyTo).toBe(second.native);
      expect(Object.keys(replies.find((m: NativeReply) => m.id === proof.native).reactions)).toEqual(['heart']);
      expect(replies.find((m: NativeReply) => m.id === second.native).replyTo).toBe(first.native);
      expect(replies.find((m: NativeReply) => m.id === proof.native).replyTo).toBe(second.native);
      const r = await native.request(actor, '/messages/' + proof.native + '/reactions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ emoji: 'eyes' })
      });
      expect(r.ok).toBe(true);
    } finally {
      await native.close();
    }
    db.db.query('DELETE FROM artifact_blobs WHERE hash=?').run(digest);
    // The cached blob expires after parking. Recovery still accepts the verified source hash and leaves the cache empty.
    const recovered = await recoverBoardTasks({ backup: source, stage: stage.directory, changed: fork, output: join(dir, 'recoveries') });
    const s = new Store(join(recovered.directory, 'discordex.sqlite'));
      const bridge = new BoardService({ store: s, forum, flush: () => {} });
    try {
      bridge.listen(recovered.directory);
      expect(
        JSON.parse(await boardCli(recovered.directory, ['recovery-message', recovered.nativeOrigin, proof.native]))
      ).toMatchObject({ entry: entry.seq, message: '200', boundary: '100' });
      expect(s.artifactBlob(digest)).toBeUndefined();
      expect(bridge.tasks.reactionGroups(actor, task.id, entry.seq, true).reactions).toMatchObject([
        { emoji: 'heart', me: true, count: 1 },
        { emoji: 'eyes', me: true, count: 1 }
      ]);
      expect(bridge.tasks.events(0, task.id, { currentDiscussion: true }).filter((e) => e.text === 'Candidate')).toHaveLength(1);
      expect(
        s.db.query('SELECT message,pending FROM outbox WHERE key=?').get('board-entry:' + forum + ':' + entry.seq)
      ).toEqual({ message: '200', pending: 0 });
      const download = (suffix: string) =>
        boardCli(recovered.directory, [
          'recovery-file',
          recovered.nativeOrigin,
          proof.files[0].native,
          '--profile',
          'peer',
          '--output',
          join(dir, suffix)
        ]);
      await download('before-delete');
      expect(await readFile(join(dir, 'before-delete'))).toEqual(bytes);
      bridge.removeMessage(post, '200');
      await expect(download('after-delete')).rejects.toThrow('unavailable');
    } finally {
      await bridge.close();
      s.close();
    }
    const denied = join(dir, 'different-reader');
    await cp(fork, denied, { recursive: true });
    const outsider = await openBoardAuthority(denied);
    try {
      const response = await outsider.request('discord:999', '/messages/' + proof.native + '/reactions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ emoji: 'eyes' })
      });
      expect(response.ok).toBe(true);
    } finally {
      await outsider.close();
    }
    await expect(recoverBoardTasks({ backup: source, stage: stage.directory, changed: denied, output: join(dir, 'rejections') })).rejects.toThrow(
      'original delivery audience'
    );
    await writeFile(join(fork, 'local', 'board', 'attachments', proof.files[0].native), Buffer.alloc(bytes.length, 17));
    await expect(recoverBoardTasks({ backup: source, stage: stage.directory, changed: fork, output: join(dir, 'recoveries') })).rejects.toThrow(
      'parked discussion file'
    );
  } finally {
    await b.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
