import { test, expect } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, cp, readFile, readdir, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.js';
import { BoardService, boardCli } from '../src/board-service.js';
import { DiscordAdapter } from '../src/discord.js';
import { discordPayload } from '../src/components.js';
import { defaultArtifacts, type Config } from '../src/config.js';
import { ChannelType, MessageFlags, type Interaction } from 'discord.js';
import { openBoardAuthority, type BoardAuthority } from '../src/board-authority.js';
import { stageBoardTasks } from '../src/board-task-stage.js';
import { recoverBoardTasks } from '../src/board-task-recovery.js';
import { retiredClaimProof } from '../src/board-managed-history.js';
const forum = '7';
  const channel = 'tasks/7';
  const owner = 'local:11+owner';
  const worker = 'local:11+worker';
type JsonReply = ReturnType<Response['json']>;
type FileReply = { files: Array<{ attachment: unknown }> };
async function setup(enroll?: (board: BoardService) => void) {
  const dir = await mkdtemp(join(tmpdir(), 'dx-reverse-'));
    const backup = join(dir, 'backup');
    const changed = join(dir, 'authoritative');
    const output = join(dir, 'recovery');
  const store = new Store(join(backup, 'discordex.sqlite'));
    const board = new BoardService({ store, forum, flush: () => {} });
  enroll?.(board);
  const rootCommand = {
    action: 'create' as const,
    needs: [],
    text: 'Hand off migration',
    channel: '81',
    recordAfter: '100'
  };
  const root = board.act(owner, 'initial-create', rootCommand);
    const taskId = root.id;
  const oldToken = randomBytes(32).toString('base64url');
  for (let i = 0; i < 2; i++) {
    const held = board.act(worker, 'take-' + i, { action: 'claim', id: taskId, token: oldToken });
    board.act(worker, 'release-' + i, { action: 'release', id: taskId, token: oldToken, epoch: held.epoch });
  }
  const child = board.act(owner, 'dependent', { action: 'create', text: 'Verify derived work', needs: [taskId] });
  const copyKey = 'board:' + forum + ':' + root.id + ':81';
  const bytes = Buffer.from('verified patch\n');
    const digest = createHash('sha256').update(bytes).digest('hex');
  board.post({
    actor: owner,
    request: 'patch-receipt',
    input: 'patch',
    id: taskId,
    entry: { text: 'Evidence', files: [{ name: 'patch.txt', hash: digest, size: bytes.length, kind: 'file' }] },
    files: [{ name: 'patch.txt', hash: digest, size: bytes.length, kind: 'file', data: bytes }]
  });
  store.db.query("UPDATE outbox SET pending=0,message='501' WHERE key=?").run(copyKey);
  store.setMeta('board-inbox:' + forum + ':81', '510');
  await board.close();
  store.close();
  const stage = await stageBoardTasks(backup, forum, join(dir, 'stages'));
  const mf = JSON.parse(await readFile(join(stage.directory, 'manifest.json'), 'utf8'));
  const nativeId = mf.mappings.find((m: { source: string }) => m.source === root.id).upstream as string;
  await cp(join(stage.directory, 'upstream'), changed, { recursive: true });
  const recovery = () => recoverBoardTasks({ backup, stage: stage.directory, changed, output });
  const use = async <T>(work: (api: (path: string, body?: unknown, who?: string) => JsonReply, authority: BoardAuthority) => Promise<T>) => {
    const a = await openBoardAuthority(changed);
    try {
      return await work(async (path, body, who = owner) => {
        const r = await a.request(who, path, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body)
        });
        if (!r.ok) throw new Error(path + ' ' + (await r.text()));
        return r.json();
      }, a);
    } finally {
      await a.close();
    }
  };
  return {
    dir,
    backup,
    stage,
    output,
    changed,
    recovery,
    root,
    rootCommand,
    child,
    oldToken,
    nativeId,
    use,
    copyKey,
    digest,
    bytes
  };
}
test('reverse a real native fork through a cold registry, preserve receipts, fence epochs, and recover a deleted reply', async () => {
  const x = await setup();
  try {
    const peer = new Store(join(x.backup, 'discordex.sqlite'));
    peer.setMeta('ordinary-session-checkpoint', 'newer-than-stage');
    peer.close();
    const before = await readFile(join(x.backup, 'discordex.sqlite'));
    const saved = await x.use(async (api) => {
      const { claim } = await api('/tasks/' + x.nativeId + '/claim', {}, worker);
      await api('/tasks/' + x.nativeId + '/renew', { epoch: claim.epoch, token: claim.token }, worker);
      await api(
        '/tasks/' + x.nativeId + '/complete',
        { epoch: claim.epoch, token: claim.token, result: 'Compiled patch' },
        worker
      );
      const { task } = await api('/tasks', {
        id: 'post-switch',
        channel,
        text: 'New isolated task',
        needs: [x.nativeId],
        noSync: true
      });
      const { message } = await api('/messages', { re: task.id, text: 'Old note', noSync: true });
      await api('/messages/' + message.id + '/edit', { text: 'A corrected note' });
      await api('/messages/' + message.id + '/delete', {});
      await api('/messages', { re: task.id, id: 'detached-note', text: 'Host evidence', noSync: true });
      await api('/messages/' + task.id + '/labels', { set: { stage: 'review' } });
      return { native: task.id, actor: worker, until: Date.parse(claim.until) };
    });
    const result = await x.recovery();
    expect(result.tasks).toBe(3);
    expect((await x.recovery()).reused).toBe(true);
    expect(await readFile(join(x.backup, 'discordex.sqlite'))).toEqual(before);
    const store = new Store(join(result.directory, 'discordex.sqlite'));
      const service = new BoardService({ store, forum, flush: () => {} });
    try {
      service.listen(result.directory);
      const history = JSON.parse(await boardCli(result.directory, ['history', x.root.id]));
      expect(history.filter((r: { type: string }) => r.type === 'task.claimed').map((r: { epoch: number }) => r.epoch)).toEqual([1, 2, 3]);
      expect(history.at(-1).result).toBe('Compiled patch');
      expect(JSON.stringify(history)).not.toContain('retired-native-claim');
      expect(service.tasks.get(x.child.id).state).toBe('ready');
      expect(service.act(owner, 'initial-create', x.rootCommand)).toEqual(x.root);
      const restored = service.tasks.list().find((t) => t.text === 'New isolated task')!;
      expect(restored.needs).toEqual([x.root.id]);
      expect(restored.labels).toEqual({ stage: 'review' });
      expect(service.tasks.get(x.root.id)).toMatchObject({ state: 'completed', holder: saved.actor, epoch: 3 });
      // Previously published recovery snapshots include these exact bytes in their registry digest.
      const claim = store.db.query<{ fact: string }, [string, string]>(
        "SELECT fact FROM board_events WHERE forum=? AND root=? AND json_extract(fact,'$.type')='task.claimed' ORDER BY seq DESC LIMIT 1"
      ).get(forum, x.root.id);
      expect(claim?.fact).toBe(JSON.stringify({ type: 'task.claimed', proof: 'retired-native-claim', epoch: 3, until: saved.until }));
      expect(() =>
        service.act(worker, 'stale-claim', { action: 'renew', id: x.root.id, epoch: 2, token: x.oldToken })
      ).toThrow();
      const held = service.act(worker, 'new-work', { action: 'claim', id: restored.id, token: x.oldToken });
      expect(held.epoch).toBe(1);
      const row = store.db
        .query<
          { message: string; pending: number; payload: string },
          [string]
        >('SELECT message,pending,payload FROM outbox WHERE key=?')
        .get(x.copyKey)!;
      expect(row.message).toBe('501');
      expect(row.pending).toBe(1);
      expect(JSON.parse(row.payload).boardTask.state).toBe('completed');
      expect(store.getMeta('board-inbox:' + forum + ':81')).toBe('510');
      expect(store.getMeta('ordinary-session-checkpoint')).toBe('newer-than-stage');
      expect(store.artifactBlob(x.digest)).toEqual(x.bytes);
      const notes = service.tasks.events(0, restored.id);
      const privateEntry = notes.find((e) => e.text === 'Host evidence')!.seq;
      expect(() => service.tasks.checkDiscussionEntry(restored, privateEntry)).toThrow('outside');
      service.tasks.react({ actor: owner, request: 'local-reaction' }, restored.id, { entry: privateEntry, emoji: 'eyes', on: true });
      expect(
        service.tasks
          .events(0, restored.id, { currentDiscussion: true })
          .some((e) => e.hostOnly || e.text === 'A corrected note' || e.text === 'Host evidence')
      ).toBe(false);
      expect(() => service.tasks.reactionGroups(owner, restored.id, privateEntry, true)).toThrow('outside');
      expect(notes.filter((n) => n.type.startsWith('message.')).map((n) => n.type)).toEqual([
        'message.posted',
        'message.replied',
        'message.edited',
        'message.deleted',
        'message.replied',
        'message.labeled'
      ]);
      expect(() => service.tasks.messageTarget(restored, notes.find((n) => n.type === 'message.replied')!.seq)).toThrow(
        'removed'
      );
      expect(
        JSON.parse(await boardCli(result.directory, ['recovery-map', result.nativeOrigin, saved.native])).task
      ).toBe(restored.id);
      expect(
        JSON.parse(await boardCli(result.directory, ['recovery-receipt', result.nativeOrigin, 'post-switch'])).task
      ).toBe(restored.id);
      expect(
        store.db.query("SELECT 1 FROM board_native_task_receipts WHERE json_type(payload,'$.token') IS NOT NULL").get()
      ).toBeNull();
    } finally {
      await service.close();
      store.close();
    }
    await expect(x.recovery()).rejects.toThrow('modified');
  } finally {
    await rm(x.dir, { recursive: true, force: true });
  }
});
test('an imported claim carries a proof that no lease token hashes to', () => {
  // A live lease stores the SHA-256 of its token as 64 hexadecimal digits and compares a write's token hash with it.
  expect(retiredClaimProof).not.toMatch(/^[0-9a-f]{64}$/);
});
/** The name and digest of every file under a directory. */
async function contents(dir: string) {
  const files: Array<[string, string]> = [];
  for (const name of (await readdir(dir, { recursive: true })).toSorted()) {
    const data = await readFile(join(dir, name)).catch((e: NodeJS.ErrnoException) => (e.code === 'EISDIR' ? undefined : Promise.reject(e)));
    if (data) files.push([name, createHash('sha256').update(data).digest('hex')]);
  }
  return files;
}
test('a successful recovery leaves the registry backup, the parked stage and the writer snapshot byte-identical', async () => {
  const x = await setup();
  try {
    await x.use((api) => api('/tasks', { id: 'post-switch', channel, text: 'New isolated task', noSync: true }));
    const inputs = [x.backup, x.stage.directory, x.changed];
    const before = await Promise.all(inputs.map(contents));
    expect((await x.recovery()).tasks).toBe(3);
    expect(await Promise.all(inputs.map(contents))).toEqual(before);
  } finally {
    await rm(x.dir, { recursive: true, force: true });
  }
});
test('a live claim, an unportable audience, or a divergent branch leaves both inputs and the output unmodified', async () => {
  const x = await setup();
  try {
    // The registry backup and the parked stage are the two inputs this test leaves alone between attempts.
    const inputs = () => Promise.all([x.backup, x.stage.directory].map(contents));
    const before = await inputs();
    const { claim } = await x.use((api) => api('/tasks/' + x.nativeId + '/claim', {}, worker));
    await expect(x.recovery()).rejects.toThrow('drain active');
    expect(await readdir(x.output)).toEqual([]);
    expect(await inputs()).toEqual(before);
    await x.use((api) => api('/tasks/' + x.nativeId + '/release', { epoch: claim.epoch, token: claim.token }, worker));
    await x.use((api) => api('/messages', { re: x.nativeId, text: 'Private native evidence', noSync: true }));
    await expect(x.recovery()).rejects.toThrow('audience');
    expect(await readdir(x.output)).toEqual([]);
    expect(await inputs()).toEqual(before);
    const elsewhere = join(x.dir, 'independent');
      const different = await openBoardAuthority(elsewhere);
    try {
      await different.request(owner, '/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel, text: 'Lookalike task', noSync: true })
      });
    } finally {
      await different.close();
    }
    await expect(recoverBoardTasks({ backup: x.backup, stage: x.stage.directory, changed: elsewhere, output: x.output })).rejects.toThrow('diverges');
    expect(await readdir(x.output)).toEqual([]);
    expect(await inputs()).toEqual(before);
  } finally {
    await rm(x.dir, { recursive: true, force: true });
  }
});

test('multiple native pages retain exact receipts and a later orphan upload changes the sealed inventory', async () => {
  const x = await setup();
  try {
    const task = await x.use(async (api) => {
      const { task: created } = await api('/tasks', { channel, id: 'long-tail', text: 'Long task history', noSync: true });
      const path = '/tasks/' + created.id;
      const { claim } = await api(path + '/claim', {}, worker);
      for (let i = 0; i < 101; i++) await api(path + '/renew', { epoch: claim.epoch, token: claim.token }, worker);
      await api(path + '/fail', { epoch: claim.epoch, token: claim.token, reason: 'First attempt failed' }, worker);
      await api(path + '/reopen', {});
      await api(path + '/block', { reason: 'Needs an answer', kind: 'approval' });
      await api(path + '/unblock', {});
      await api(path + '/cancel', { reason: 'Withdrawn' });
      return created.id;
    });
    const r = await x.recovery();
    const store = new Store(join(r.directory, 'discordex.sqlite'));
      const b = new BoardService({ store, forum, flush: () => {} });
    try {
      const id = (b.tasks.recoveredRecord('task', r.nativeOrigin, task) as { task: string }).task;
      expect(b.tasks.get(id)).toMatchObject({ state: 'canceled', reason: 'Withdrawn', epoch: 1 });
      expect(
        store.db
          .query<
            { n: number },
            [string]
          >("SELECT COUNT(*) AS n FROM board_native_task_receipts WHERE root=? AND kind='task.renewed'")
          .get(id)?.n
      ).toBe(101);
    } finally {
      await b.close();
      store.close();
    }
    const native = await openBoardAuthority(x.changed);
    try {
      const blob = await native.request(owner, '/attachments', {
        method: 'POST',
        body: 'Unattached evidence',
        headers: { 'x-board-filename': 'note.txt' }
      });
      expect(blob.ok).toBe(true);
    } finally {
      await native.close();
    }
    const withUpload = await x.recovery();
    expect(withUpload.uploads).toBe(1);
    expect(withUpload.head).toBe(r.head);
    expect(withUpload.inventorySha256).not.toBe(r.inventorySha256);
    expect(withUpload.directory).not.toBe(r.directory);
  } finally {
    await rm(x.dir, { recursive: true, force: true });
  }
}, 30000);

test('recover detached and orphan uploads with distinct owners, deleted references, and current member and agent access', async () => {
  const credential = randomBytes(32).toString('base64url');
  let agent = '';
  const x = await setup((b) => {
    agent = b.decisions.pair(credential, '210000000000000001', 'reviewer').agent;
  });
  const bytes = Buffer.from([0, 129, 255, 10]);
  const native = await openBoardAuthority(x.changed);
  const local = 'local:' + process.getuid!() + '+attachment-owner';
  const upload = async (actor: string) => {
    const r = await native.request(actor, '/attachments', {
      method: 'POST',
      body: bytes,
      headers: { 'x-board-filename': 'evidence.bin', 'content-type': 'application/octet-stream' }
    });
    expect(r.status).toBeLessThan(300);
    return (await r.json()).attachment.id as string;
  };
  try {
    let live: string; let removed: string; let orphan: string; let personal: string; let agentFile: string;
    try {
      live = await upload(local);
      removed = await upload(local);
      orphan = await upload(local);
      personal = await upload('discord:210000000000000001');
      agentFile = await upload('agent:' + agent);
    } finally {
      await native.close();
    }
    const { id } = await x.use(async (api) => {
      const { task } = await api('/tasks', {
        channel,
        noSync: true,
        text: 'Recover private files',
        attachments: [live]
      });
      const { message } = await api('/messages', {
        re: task.id,
        text: 'Withdraw me',
        attachments: [removed],
        noSync: true
      });
      await api('/messages/' + message.id + '/edit', { text: 'Revised' });
      await api('/messages/' + message.id + '/delete', {});
      return task;
    });
    const r = await x.recovery();
    expect(r.uploads).toBe(5);
    expect(r.uploadBytes).toBe(5 * bytes.length);
    expect((await x.recovery()).registrySha256).toBe(r.registrySha256);
    const cold = new Store(join(r.directory, 'discordex.sqlite'));
    let canRead = true;
    let onAccess: (() => void) | undefined;
    const board = new BoardService({
      store: cold,
      forum,
      flush: () => {},
      config: undefined,
      discordAccess: async (member, scope) => {
        onAccess?.();
        return ['210000000000000001', '220000000000000002'].includes(member) && scope === forum && canRead
          ? { name: 'pilot' }
          : false;
      }
    });
    const out = (file: string, profile = 'reader') =>
      boardCli(r.directory, [
        'recovery-file',
        r.nativeOrigin,
        file,
        '--profile',
        profile,
        '--output',
        join(x.dir, file + profile)
      ]);
    const artifacts: Partial<NonNullable<Config['artifacts']>> = { enabled: true, maxFileBytes: 2048 };
    const options: Partial<Config> = {
      guildId: '9',
      boardForumId: forum,
      allowedUserIds: ['210000000000000001', '220000000000000002'],
      artifacts: artifacts as NonNullable<Config['artifacts']>
    };
    const adapter = new DiscordAdapter(options as Config, cold, board);
    const personalFile = async (member: string, scope = forum) => {
      let reply: FileReply | string | undefined;
      await adapter['interact']({
        commandName: 'diswarm',
        isChatInputCommand: () => true,
        guildId: '9',
        channelId: scope,
        channel: { isThread: () => false },
        user: { id: member },
        options: {
          getSubcommandGroup: () => 'board',
          getSubcommand: () => 'recovered-file',
          getString: (name: string) => (name === 'origin' ? r.nativeOrigin : personal)
        },
        deferReply: async (o: { flags?: number }) => expect(o.flags).toBe(MessageFlags.Ephemeral),
        editReply: async (o: FileReply | string) => {
          reply = o;
        }
      } as unknown as Interaction);
      return reply;
    };
    try {
      board.listen(r.directory);
      await out(live);
      expect(await readFile(join(x.dir, live + 'reader'))).toEqual(bytes);
      await expect(out(orphan)).rejects.toThrow('unavailable');
      await expect(out(removed)).rejects.toThrow('unavailable');
      await out(removed, 'attachment-owner');
      await out(orphan, 'attachment-owner');
      const recovered = await personalFile('210000000000000001');
      expect(typeof recovered === 'object' ? recovered.files[0]?.attachment : recovered).toEqual(bytes);
      expect(await personalFile('220000000000000002')).toBe('Recovered file unavailable.');
      expect(typeof (await personalFile('210000000000000001', '3'))).toBe('string');
      expect((await board.recoveredFile(r.nativeOrigin, agentFile, { credential })).bytes).toEqual(bytes);
      await expect(board.recoveredFile(r.nativeOrigin, personal, { credential })).rejects.toThrow('unavailable');
      await expect(board.recoveredFile(r.nativeOrigin, live, { credential })).rejects.toThrow('unavailable');
      const keyPath = join(x.dir, 'agent.key');
      const downloaded = join(x.dir, 'agent-upload');
      await writeFile(keyPath, credential, { mode: 0o600, flag: 'wx' });
      const agentDownload = () =>
        boardCli(r.directory, [
          'recovery-file',
          r.nativeOrigin,
          agentFile,
          '--credential-file',
          keyPath,
          '--output',
          downloaded
        ]);
      await agentDownload();
      expect(await readFile(downloaded)).toEqual(bytes);
      await unlink(downloaded);
      const replacement = randomBytes(32).toString('base64url');
      const rotation = board.decisions.prepareRotation(replacement, agent);
      onAccess = () => {
        onAccess = undefined;
        board.decisions.rotation('210000000000000001', rotation.request, true);
      };
      await expect(agentDownload()).rejects.toThrow();
      expect(await Bun.file(downloaded).exists()).toBe(false);
      expect((await board.recoveredFile(r.nativeOrigin, agentFile, { credential: replacement })).bytes).toEqual(bytes);
      canRead = false;
      expect(await personalFile('210000000000000001')).toBe('Recovered file unavailable.');
      await expect(board.recoveredFile(r.nativeOrigin, agentFile, { credential: replacement })).rejects.toThrow(
        'unavailable'
      );
      expect(cold.db.query('SELECT live FROM board_native_file_links WHERE message=? AND id=?').get(id, live)).toEqual({
        live: 1
      });
      expect(cold.db.query('SELECT live FROM board_native_file_links WHERE id=?').get(removed)).toEqual({ live: 0 });
      expect(cold.db.query("SELECT count(*) AS n FROM outbox WHERE instr(payload,'evidence.bin')>0").get()).toEqual({
        n: 0
      });
    } finally {
      await board.close();
      cold.close();
    }

    const blobs = join(x.changed, 'local', 'board', 'attachments');
    const file = join(blobs, live);
    const metadata = await readFile(file + '.json', 'utf8');
    await writeFile(file + '.json', JSON.stringify({ ...JSON.parse(metadata), name: 'different.bin' }));
    await expect(x.recovery()).rejects.toThrow('journal attachment differs');
    await writeFile(file + '.json', metadata);
    await writeFile(file + '.type', 'text/plain');
    await expect(x.recovery()).rejects.toThrow('metadata differs');
    await writeFile(file + '.type', 'application/octet-stream');
    await unlink(file);
    await expect(x.recovery()).rejects.toThrow('incomplete');
  } finally {
    await rm(x.dir, { recursive: true, force: true });
  }
}, 30000);

test('a signed native reply publication survives replay and refuses changed authors, forks and post adoptions', async () => {
  const x = await setup();
    const store = new Store(join(x.backup, 'discordex.sqlite'));
  const board = new BoardService({ store, forum, flush: () => {} });
    const profile = 'publisher';
    const actor = 'local:' + process.getuid!() + '+' + profile;
  try {
    await x.use(async (api) => {
      for (let i = 0; i < 101; i++)
        {await api('/messages', { re: x.nativeId, noSync: true, text: 'Earlier reply ' + i }, actor);}
    });
    const other = join(x.dir, 'fork-two');
    await cp(x.changed, other, { recursive: true });
    const { native, sibling } = await x.use(async (api) => {
      const post = async (re: string, text: string, id: string) =>
        (await api('/messages', { re, noSync: true, text, id }, actor)).message.id as string;
      const selected = await post(x.nativeId, 'Selected reply', 'explicit-publish');
      await post(x.nativeId, 'Later reply', 'later');
      const siblingTask = await api('/tasks', { channel, noSync: true, text: 'A different task' }, actor);
      return { native: selected, sibling: await post(siblingTask.task.id, 'Different audience', 'sibling') };
    });
    const args = ['publish-reply', x.root.id, x.stage.directory, x.changed, native];
    board.listen(x.backup);
    const run = async (p: string) => JSON.parse(await boardCli(x.backup, [...args, '--profile', p]));
    await expect(boardCli(x.backup, ['publish-reply', x.root.id, x.stage.directory, x.changed, sibling, '--profile', profile]))
      .rejects.toThrow('unavailable');
    await expect(run('another')).rejects.toThrow('unavailable');
    const [one, two] = await Promise.all([run(profile), run(profile)]);
    expect(two.entry).toBe(one.entry);
    expect(one).toMatchObject({ actor, post: '81', state: 'pending', message: null });
    const key = 'board-entry:' + forum + ':' + one.entry;
    const copy = store.outgoing().find((r) => r.key === key)!;
    const delivery = JSON.parse(copy.payload);
    expect(delivery.boardTask.publication.native).toBe(native);
    expect(delivery.card.footer).toContain(delivery.boardTask.publication.marker);
    expect(store.beginSend(copy)).toBe(copy.revision);
    store.delivered(copy, '903');
    expect(await run(profile)).toMatchObject({ entry: one.entry, message: '903', state: 'delivered' });
    const fork = await openBoardAuthority(other);
    try {
      const r = await fork.request(actor, '/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'replaced', re: x.nativeId, noSync: true, text: 'Different text' })
      });
      expect((await r.json()).message.id).toBe(native);
    } finally {
      await fork.close();
    }
    await expect(
      boardCli(x.backup, ['publish-reply', x.root.id, x.stage.directory, other, native, '--profile', profile])
    ).rejects.toThrow('different native write');
    const changed = await readFile(join(x.stage.directory, 'publication.json'), 'utf8');
    await writeFile(join(x.stage.directory, 'publication.json'), changed.replace('"81"', '"82"'));
    await expect(run(profile)).rejects.toThrow('unavailable');
    await writeFile(join(x.stage.directory, 'publication.json'), changed);
    board.unlink('81');
    board.act(owner, 'adopt-again', { action: 'link', id: x.root.id, channel: '81', recordAfter: '100' });
    await expect(run(profile)).rejects.toThrow('unavailable');
    expect(store.db.query('SELECT COUNT(*) AS n FROM board_native_publications').get()).toEqual({ n: 1 });
  } finally {
    await board.close();
    store.close();
    await rm(x.dir, { recursive: true, force: true });
  }
});

test('only an authenticated, settled publication restores a linked native reply into the original post', async () => {
  const x = await setup();
    const backup = join(x.dir, 'before-publications');
  await cp(x.backup, backup, { recursive: true });
  const store = new Store(join(x.backup, 'discordex.sqlite'));
    const board = new BoardService({ store, forum, flush: () => {} });
  const profile = 'pilot';
    const actor = 'local:' + process.getuid!() + '+' + profile;
    const proof = join(x.dir, 'signed.json');
  const bytes = Buffer.from('Published review evidence\n'); const name = 'review.txt';
  const hash = createHash('sha256').update(bytes).digest('hex');
  try {
    const native = await x.use(async (api, authority) => {
      await api(
        '/tasks',
        { id: 'independent-native-task', text: 'Work written before the reply', channel, noSync: true },
        actor
      );
      const upload = await authority.request(actor, '/attachments', {
        method: 'POST', body: bytes, headers: { 'x-board-filename': name, 'content-type': 'text/plain' }
      });
      expect(upload.ok).toBe(true);
      const { attachment } = await upload.json();
      return (
        await api(
          '/messages',
          { id: 'case-receipt', re: x.nativeId, noSync: true, text: 'Ready for independent review', attachments: [attachment.id] },
          actor
        )
      ).message.id;
    });
    board.listen(x.backup);
    const args = ['publish-reply', x.root.id, x.stage.directory, x.changed, native, '--profile', profile];
    const queued = JSON.parse(await boardCli(x.backup, args));
    const exportProof = ['publication-receipts', queued.origin, '--output', proof];
    await expect(boardCli(x.backup, exportProof)).rejects.toThrow('Settle');
    const pending = store.outgoing().find((r) => r.key === 'board-entry:' + forum + ':' + queued.entry)!;
    store.delivered(pending, '998');
    store.setMeta('attachments:81:998', JSON.stringify([{ name, hash, id: '997' }]));
    await boardCli(x.backup, exportProof);
    const recover = (file?: string) => recoverBoardTasks({ backup, stage: x.stage.directory, changed: x.changed, output: x.output, receiptFile: file });
    await expect(recover()).rejects.toThrow('audience');
    const good = await readFile(proof, 'utf8');
    await writeFile(proof, good.replace('"998"', '"999"'));
    await expect(recover(proof)).rejects.toThrow('signature');
    await writeFile(proof, good);
    const r = await recover(proof);
    expect(r.confirmedPublications).toBe(1);
    const restored = new Store(join(r.directory, 'discordex.sqlite'));
      const service = new BoardService({ store: restored, forum, flush: () => {} });
    try {
      service.listen(r.directory);
      const status = JSON.parse(await boardCli(r.directory, ['publication-status', queued.origin, native]));
      expect(status).toMatchObject({ message: '998', state: 'delivered', task: x.root.id });
      expect(status.entry).not.toBe(queued.entry);
      expect(await service.readEvidence(x.root.id, status.entry, hash, true)).toEqual(bytes);
      expect(JSON.parse(await boardCli(r.directory, ['recovery-message', queued.origin, native]))).toMatchObject({
        entry: status.entry,
        message: '998'
      });
      expect(JSON.parse(await boardCli(r.directory, args))).toEqual(status);
      expect(restored.outgoing().some((row) => JSON.parse(row.payload).boardTask?.publication)).toBe(false);
    } finally {
      await service.close();
      restored.close();
    }
  } finally {
    await board.close();
    store.close();
    await rm(x.dir, { recursive: true, force: true });
  }
});

test('a generated full-text file needs its own Discord receipt before a native publication is recoverable', async () => {
  const x = await setup();
    const backup = join(x.dir, 'original');
  await cp(x.backup, backup, { recursive: true });
  const store = new Store(join(x.backup, 'discordex.sqlite'));
    const board = new BoardService({ store, forum, flush: () => {} });
  try {
    const text = 'Evidence line. '.repeat(240);
      const profile = 'reporter';
    const native = await x.use(
      async (api) =>
        (
          await api(
            '/messages',
            { re: x.nativeId, noSync: true, text, id: 'full-copy' },
            'local:' + process.getuid!() + '+' + profile
          )
        ).message.id
    );
    board.listen(x.backup);
    const queued = JSON.parse(
      await boardCli(x.backup, ['publish-reply', x.root.id, x.stage.directory, x.changed, native, '--profile', profile])
    );
    const pending = store.outgoing().find((r) => r.key === 'board-entry:' + forum + ':' + queued.entry)!;
    store.delivered(pending, '805');
    const status = async () => JSON.parse(await boardCli(x.backup, ['publication-status', queued.origin, native]));
    expect((await status()).state).toBe('incomplete');
    const proof = join(x.dir, 'receipt.json');
      const args = ['publication-receipts', queued.origin, '--output', proof];
    await expect(boardCli(x.backup, args)).rejects.toThrow('Settle');
    const hash = createHash('sha256').update(text).digest('hex');
    store.setMeta('attachments:81:805', JSON.stringify([{ name: 'reply.txt', hash, id: '806' }]));
    expect((await status()).state).toBe('delivered');
    await boardCli(x.backup, args);
    const r = await recoverBoardTasks({ backup, stage: x.stage.directory, changed: x.changed, output: x.output, receiptFile: proof });
    expect(r.confirmedPublications).toBe(1);
  } finally {
    await board.close();
    store.close();
    await rm(x.dir, { recursive: true, force: true });
  }
});

test('published corrections retain the original copy, current searchable text, historical snapshots and signed revisions', async () => {
  const x = await setup();
    const backup = join(x.dir, 'original');
  await cp(x.backup, backup, { recursive: true });
  const store = new Store(join(x.backup, 'discordex.sqlite'));
    const board = new BoardService({ store, forum, flush: () => {} });
  const profile = 'editor';
    const actor = 'local:' + process.getuid!() + '+' + profile;
  try {
    const native: string = await x.use(async (api) => {
      await api('/tasks', { channel, text: 'Extra native root', noSync: true }, actor);
      return (await api('/messages', { re: x.nativeId, text: 'Baseline stamp', noSync: true, id: 'correct-me' }, actor))
        .message.id;
    });
    board.listen(x.backup);
    const cmd = (dir: string, op: string, ...tail: string[]) =>
      boardCli(dir, [op, x.root.id, x.stage.directory, x.changed, native, ...tail, '--profile', profile]).then(
        JSON.parse
      );
    const post = await cmd(x.backup, 'publish-reply');
      const key = 'board-entry:' + forum + ':' + post.entry;
    const pending = () => store.outgoing().find((r) => r.key === key)!;
    store.delivered(pending(), '808');
    const task = board.tasks.get(x.root.id);
      const initial = board.tasks.snapshotDiscussion(task);
    const edit = async (text: string) =>
      x.use(async (api) => {
        await api('/messages/' + native + '/edit', { text }, actor);
        return (await api('/messages/' + native, undefined, actor)).replies.find((m: { id: string }) => m.id === native)
          .revision as number;
      });
    const one = await edit('First correction');
      const two = await edit('Second correction');
    await expect(cmd(x.backup, 'publish-edit', String(one))).rejects.toThrow('unavailable');
    const state = await cmd(x.backup, 'publish-edit', String(two));
    expect(state).toMatchObject({ state: 'pending', entry: post.entry, nativeRevision: two, message: '808' });
    expect(await cmd(x.backup, 'publish-edit', String(two))).toEqual(state);
    store.delivered(pending(), '808');
    const stale = join(x.dir, 'older-writer');
    await cp(x.changed, stale, { recursive: true });
    const three = await edit('Definitive correction');
    await cmd(x.backup, 'publish-edit', String(three));
    store.delivered(pending(), '808');
    await expect(
      boardCli(x.backup, ['publish-edit', task.id, x.stage.directory, stale, native, String(two), '--profile', profile])
    ).rejects.toThrow('stale');
    const notes = (snapshot: typeof initial) =>
      Array.from(board.tasks.discussionLines(task.id, '81', snapshot)).map((l) => JSON.parse(l).text);
    expect(notes(initial)).toContain('Baseline stamp');
    const current = notes(board.tasks.snapshotDiscussion(task));
    expect(current).toContain('Definitive correction');
    expect(current).not.toContain('Baseline stamp');
    expect(current).not.toContain('First correction');
    const history = board.tasks.events(post.entry, task.id).filter((e) => e.type === 'message.edited');
    expect(history.map((e) => e.text)).toEqual(['First correction', 'Second correction', 'Definitive correction']);
    const hidden = history[0]!;
    expect(hidden.hostOnly).toBe(true);
    expect(board.tasks.events(post.entry, task.id, { currentDiscussion: true }).some((e) => e.seq === hidden.seq)).toBe(false);
    expect(() => board.tasks.checkDiscussionEntry(task, hidden.seq)).toThrow('outside');
    expect(notes({ ...initial, through: hidden.seq })).toContain('Baseline stamp');
    expect(notes({ ...initial, through: hidden.seq })).not.toContain('First correction');
    expect(history.every((e) => board.tasks.messageTarget(task, e.seq).seq === post.entry)).toBe(true);
    await board.browser.prepareSearch(AbortSignal.timeout(3000));
    expect(store.db.query('SELECT body,revision FROM board_search_docs WHERE entry=?').get(post.entry)).toEqual({
      body: 'Definitive correction',
      revision: history.at(-1)!.seq
    });
    const proof = join(x.dir, 'revised.json');
    await boardCli(x.backup, ['publication-receipts', post.origin, '--output', proof]);
    const result = await recoverBoardTasks({ backup, stage: x.stage.directory, changed: x.changed, output: x.output, receiptFile: proof });
    expect(result.confirmedEdits).toBe(3);
    const restored = new Store(join(result.directory, 'discordex.sqlite'));
      const service = new BoardService({ store: restored, forum, flush: () => {} });
    try {
      service.listen(result.directory);
      const status = await cmd(result.directory, 'publish-edit', String(three));
      expect(status).toMatchObject({ message: '808', nativeRevision: three, state: 'delivered' });
      expect(status.entry).not.toBe(post.entry);
      const found = JSON.parse(await boardCli(result.directory, ['recovery-message', post.origin, native]));
      expect(found.revision).toBeGreaterThan(found.entry);
      const reseal = await stageBoardTasks(result.directory, forum, join(x.dir, 'newstage'));
      const manifest = JSON.parse(await readFile(join(reseal.directory, 'manifest.json'), 'utf8'));
      const copy = manifest.discussion.copies.find((c: { message: string }) => c.message === '808');
      expect(copy).toMatchObject({
        entry: found.entry,
        revision: found.revision,
        textSha256: createHash('sha256').update('Definitive correction').digest('hex')
      });
    } finally {
      await service.close();
      restored.close();
    }
  } finally {
    await board.close();
    store.close();
    await rm(x.dir, { recursive: true, force: true });
  }
});

test('a Discord correction checks the previous text and verifies a newly generated file after losing the PATCH response', async () => {
  const x = await setup();
    const store = new Store(join(x.backup, 'discordex.sqlite'));
    const board = new BoardService({ store, forum, flush: () => {} });
  const profile = 'corrector';
  const correctorConfig: Partial<Config> = { guildId: '29', boardForumId: forum, channelId: '2', artifacts: defaultArtifacts };
    const actor = 'local:' + process.getuid!() + '+' + profile;
  const adapter = new DiscordAdapter(
    correctorConfig as Config,
    store,
    board
  );
  const url = 'https://cdn.discordapp.com/attachments/81/810/reply.txt';
    const originalFetch = globalThis.fetch;
  try {
    board.listen(x.backup);
    const text = 'A verified correction. '.repeat(160);
      const native: string = await x.use(
        async (api) => (await api('/messages', { re: x.nativeId, noSync: true, text: 'First draft' }, actor)).message.id
      );
    const call = (action: string, ...args: string[]) =>
      boardCli(x.backup, [action, x.root.id, x.stage.directory, x.changed, native, ...args, '--profile', profile]).then(
        JSON.parse
      );
    const queued = await call('publish-reply');
      const key = 'board-entry:' + forum + ':' + queued.entry;
    const out = () => store.outgoing().find((r) => r.key === key)!;
    const initial = JSON.parse(out().payload);
    store.delivered(out(), '808');
    const revision = await x.use(async (api) => {
      await api('/messages/' + native + '/edit', { text }, actor);
      return (await api('/messages/' + native)).replies.find((m: { id: string }) => m.id === native).revision;
    });
    await call('publish-edit', String(revision));
    const desired = JSON.parse(out().payload);
      const file = { id: '810', name: 'reply.txt', url };
    let author = 'another';
      let actual = discordPayload(initial).components;
      let files = new Map<string, typeof file>();
      let patches = 0;
      let downloads = 0;
    const message = () => ({
      id: '808',
      channelId: '81',
      author: { id: author },
      components: actual,
      attachments: files
    });
    Object.assign(adapter.client, { user: { id: 'bot' } });
    adapter.client.channels.fetch = (async () => ({
      id: '81',
      guildId: '29',
      parentId: forum,
      parent: { type: ChannelType.GuildForum, guildId: '29' },
      isThread: () => true,
      messages: {
        fetch: async () => message(),
        edit: async (id: string, payload: ReturnType<typeof discordPayload>) => {
          expect(id).toBe('808');
          patches++;
          actual = payload.components;
          files = new Map([['810', file]]);
          throw new Error('Lost accepted PATCH');
        }
      }
    })) as unknown as typeof adapter.client.channels.fetch;
    await expect(adapter.edit('81', '808', desired)).rejects.toThrow('expected publication revision');
    author = 'bot';
    actual = discordPayload({ ...initial, content: 'Unrelated correction using the same footer' }).components;
    await expect(adapter.edit('81', '808', desired)).rejects.toThrow('changed independently');
    expect(patches).toBe(0);
    actual = discordPayload(initial).components;
    await expect(adapter.edit('81', '808', desired)).rejects.toThrow('Lost accepted PATCH');
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if ((input instanceof Request ? input.url : input.toString()) !== url) return originalFetch(input, init);
        downloads++;
        return new Response(text, { headers: { 'Content-Length': String(Buffer.byteLength(text)) } });
      },
      { preconnect: originalFetch.preconnect }
    );
    await adapter.edit('81', '808', desired);
    expect(patches).toBe(1);
    expect(downloads).toBe(1);
    expect(JSON.parse(store.getMeta('attachments:81:808')!)).toEqual([
      { name: 'reply.txt', hash: createHash('sha256').update(text).digest('hex'), id: '810' }
    ]);
    store.delivered(out(), '808');
    expect((await call('publish-edit', String(revision))).state).toBe('delivered');
    store.setMeta('attachments:81:808', '[]');
    expect((await call('publish-edit', String(revision))).state).toBe('partial');
    expect(out().message).toBe('808');
  } finally {
    globalThis.fetch = originalFetch;
    await adapter.close();
    store.close();
    await rm(x.dir, { recursive: true, force: true });
  }
});
