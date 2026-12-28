import { credentialCommands } from '../scripts/board-cli-fixture.js';
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { cp, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';
import { writeHashedStream } from '../src/bounded-stream.js';
import { prepareHistory, readBundle, channelManifest, bundleDirectory, linkedFiles, archiveThreads } from '../src/msgboard-bundle.js';
import { DiscordAdapter } from '../src/discord.js';
import { defaultArtifacts } from '../src/config.js';
import { openBoardConnection } from '../src/board-connect.js';
import { chatDevice } from '../scripts/swarm-chat-fixture.js';
import { alice, bob, config, fixture, forum } from './board-navigation-fixture.js';

const zip = join(import.meta.dir, 'fixtures', 'msgboard-public-channel.zip');
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
test('the transfer limit counts bytes across chunks and rejects the first chunk beyond the limit', async () => {
  const chunks = [Buffer.from('a'), Buffer.from('é')];
  const written: Buffer[] = [];
  const output = () => new Writable({ write(chunk: Buffer, _encoding, done) { written.push(chunk); done(); } });
  expect(await writeHashedStream(Readable.from(chunks), output(), { limit: 3, tooLarge: 'too big' })).toEqual({
    size: 3, sha: sha(Buffer.from('aé'))
  });
  expect(Buffer.concat(written).toString()).toBe('aé');
  written.length = 0;
  await expect(writeHashedStream(Readable.from(chunks), output(), { limit: 2, tooLarge: 'too big' })).rejects.toThrow('too big');
  expect(Buffer.concat(written).toString()).toBe('a');
});

const message = (id: number, reply_to: number | null) => ({
  id, reply_to, seq: id, thread_id: 999, sender_id: 1, body: '', created_at: 1, edited_at: null, attachments: []
});
test('archived threads use reply ancestry across out-of-order messages and reject a broken chain', () => {
  const messages = [message(7, 3), message(9, 3), message(3, 1), message(1, null), message(2, null)];
  const { root } = archiveThreads(messages);
  expect(messages.map(m => root(m.id))).toEqual([1, 1, 1, 1, 2]);
  expect(() => archiveThreads([message(3, 4)]).root(3)).toThrow('Missing parent');
  expect(() => archiveThreads([message(3, 4), message(4, 3)]).root(3)).toThrow('cyclic');
});

test('a real msgboard ZIP validates reply graphs, link scope and bytes before it becomes available', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'diswarm-zip-'));
  try {
    expect(sha(await readFile(zip))).toBe('ef9f510ef8b7a04d7819fa74243947ad26f0d2b128652e603e1ddd07ba0bafd8');
    const [a, b] = await Promise.all([prepareHistory(dir, forum, zip), prepareHistory(dir, forum, zip)]);
    expect(a).toEqual(b);
    const m = await readBundle(dir, forum, a.digest);
    const links = linkedFiles(m);
    expect(links(m.messages[0]!.body)).toEqual([m.attachments.find((att) => att.filename === 'screen.png')!.id, 's1']);
    expect(links('https://foreign.example/v1/storage/alice/design.png `/v1/storage/alice/unknown`')).toEqual([]);
    expect(links('[design](' + m.source.board_url + '/v1/storage/alice/design.png)')).toEqual(['s1']);
    const cyclic = structuredClone(m);
    cyclic.messages[0]!.reply_to = cyclic.messages[1]!.id;
    expect(() => channelManifest(cyclic)).toThrow('cyclic');
    const clash = structuredClone(m);
    clash.principals[0]!.external_id = clash.principals[1]!.external_id.toUpperCase();
    expect(() => channelManifest(clash)).toThrow('handle');
    await writeFile(join(bundleDirectory(dir, forum, a.digest), m.attachments[0]!.sha256), 'x');
    await expect(prepareHistory(dir, forum, zip)).rejects.toThrow('changed');
    await expect(readBundle(dir, forum, '../read')).rejects.toThrow('digest');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a bundle keeps its ID when its ZIP is stored uncompressed and its manifest is respaced with reordered keys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'diswarm-zip-'));
  try {
    const original = await prepareHistory(join(dir, 'first'), forum, zip);
    const m = await readBundle(join(dir, 'first'), forum, original.digest);
    const reordered = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(reordered)
        : value && typeof value === 'object'
          ? Object.fromEntries(Object.entries(value).toReversed().map(([key, item]) => [key, reordered(item)]))
          : value;
    const respaced = JSON.stringify(reordered(m), null, 4);
    expect(respaced).not.toBe(JSON.stringify(m));
    const rebuilt = new ZipFile();
    rebuilt.addBuffer(Buffer.from(respaced), 'manifest.json', { compress: false });
    for (const file of new Set([...m.attachments, ...m.storage_files].map((f) => f.sha256)))
      {rebuilt.addBuffer(await readFile(join(bundleDirectory(join(dir, 'first'), forum, original.digest), file)), 'blobs/' + file, { compress: false });}
    rebuilt.end();
    const copy = join(dir, 'rebuilt.zip');
    await pipeline(rebuilt.outputStream, createWriteStream(copy));
    expect((await prepareHistory(join(dir, 'second'), forum, copy)).digest).toBe(original.digest);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a Discord operator imports a reviewed channel quietly and a newly authorized reader can search, follow parents and download', async () => {
  const f = fixture(undefined, { boardSpaces: true, boardOperatorUserIds: [alice] });
  const gate = { ...config, boardSpaces: true, boardOperatorUserIds: [alice] };
  const phone = (owner = alice) =>
    chatDevice({ invoke: (i) => new DiscordAdapter(gate, f.store, f.board)['interact'](i), guild: '6', forum, channel: '81', owner });
  const admin = { member: alice };
  try {
    const b = await f.board.spaces!.create(admin, 'archive');
    const spaces = () => f.board.spaces!;
    await spaces().channel({ reader: admin, name: b.name, path: 'history', privateChannel: false, request: 'channel' });
    const { digest } = await prepareHistory(f.dir, forum, zip);
    const openSpace = (member = alice) => phone(member)({ command: 'space', strings: { board: b.name, path: 'history' } });
    const panel = await openSpace();
    const modal = await phone()({ button: panel.control('Import history') });
    const preview = await phone()({ submit: modal.modal!.custom_id, fields: { digest } });
    const report = JSON.parse(preview.files[0]!.attachment.toString());
    expect(report.counts).toEqual({
      messages: 3,
      authors: 4,
      reactions: 1,
      attachments: 2,
      storageFiles: 1,
      document: 1,
      bytes: 40
    });
    expect((await spaces().history({ reader: admin, name: b.name, path: 'history' })).items).toHaveLength(0);
    const apply = preview.control('Import this history');
    expect((await phone(bob)({ button: apply })).content).toContain('unavailable');
    await f.restart();
    expect((await phone()({ button: apply })).content).toContain('History imported');
    expect((await phone()({ button: apply })).content).toContain('Previously imported');
    const entries = await spaces().history({ reader: admin, name: b.name, path: 'history', after: '0' });
    expect(entries.items.map((m) => [m.id, m.replyTo])).toEqual([
      ['h1', null],
      ['h3', 'h2'],
      ['h2', 'h1']
    ]);
    for (const table of [
      'board_agents',
      'board_events',
      'outbox',
      'inputs',
      'approvals',
      'bindings',
      'board_decisions'
    ])
      {expect(f.store.db.query('SELECT COUNT(*) AS n FROM ' + table).get()).toEqual({ n: 0 });}
    expect((await openSpace(bob)).content).toContain('unavailable');
    const grant = await spaces().grant({ reader: admin, name: b.name, pattern: 'history', target: 'discord:' + bob, rights: 'reader', request: 'read' });
    const mine = await openSpace(bob);
    const search = await phone(bob)({ button: mine.control('Search archive') });
    const hits = await phone(bob)({ submit: search.modal!.custom_id, fields: { query: 'nested' } });
    const nested = await phone(bob)({ select: hits.control('Open a message'), values: ['0'] });
    const discussion = await phone(bob)({button:nested.control('Open thread')});
    expect(discussion.content).toContain('2 replies');
    expect(discussion.controls.map((c: { label?: string })=>c.label)).not.toContain('Reply to #h3');
    const historyThread = await spaces().thread({ reader: {member:bob},name: b.name,path: 'history',selected: 'h3' });
    expect(historyThread.root.id).toBe('h1');
    expect((await spaces().thread({ reader: {member:bob},name: b.name,path: 'history',selected: 'h2',after: 'latest' })).items).toEqual(historyThread.items);
    expect(historyThread.items.map(m=>[m.id,m.replyTo])).toEqual([['h3','h2'],['h2','h1']]);
    expect(historyThread.participants).toBe(new Set([historyThread.root.author,...historyThread.items.map(m=>m.author)]).size);
    expect((await spaces().threads({ reader: {member:bob},name: b.name,path: 'history' })).items[0]).toMatchObject({id:'h1',replies:2,participants:historyThread.participants});
    const parent = await phone(bob)({ button: nested.control('Parent message') });
    expect(parent.embeds[0]!.description).toBe('reply');
    const log = await phone(bob)({ select: parent.control('Download a file'), values: ['0'] });
    expect(sha(log.files[0]!.attachment)).toBe('2508f58332a50c3fee16cc39d28bd45b17d7c3d65ec32b7ebd024d55b7a1393d');
    const root = await phone(bob)({ button: parent.control('Parent message') });
    expect(root.content).toContain('1 reaction');
    expect(root.embeds[0]!.description).toContain('msg 123');
    const storage = await phone(bob)({ select: root.control('Download a file'), values: ['1'] });
    expect(sha(storage.files[0]!.attachment)).toBe('dd25bead90903b9fc27406f642b27f1919e4f22a2b5a4ae0969a59f59d84e8ea');
    const doc = await phone(bob)({ button: mine.control('Channel document') });
    expect(doc.embeds[0]!.description).toBe('Current doc');
    const posted = await spaces().post({ reader: admin, name: b.name, path: 'history', text: 'new native message', request: 'live' });
    const first = await spaces().history({ reader: admin, name: b.name, path: 'history', after: '0' });
    expect(first.items).toEqual(entries.items);
    expect((await spaces().history({ reader: admin, name: b.name, path: 'history', after: first.next! })).items.map((r) => r.id)).toEqual([posted.id]);
    expect((await spaces().history({ reader: admin, name: b.name, path: 'history' })).items.map((r) => r.id)).toEqual(['h3', 'h2', posted.id]);
    expect((await phone()({ button: apply })).content).toContain('Previously imported');
    await spaces().revoke({ reader: admin, name: b.name, id: grant.id, request: 'remove' });
    expect((await phone(bob)({ select: root.control('Download a file'), values: ['1'] })).files).toEqual([]);
    const key = join(f.dir, 'worker.key');
    const { agent } = await f.run('pair', alice, 'reader', '--credential-file', key);
    const cli = credentialCommands(f.run, key, 'space');
    await spaces().grant({ reader: admin, name: b.name, pattern: 'history', target: 'agent:' + agent, rights: 'reader', request: 'g' });
    expect((await cli('search-history', b.name, 'history', 'latest')).items[0].id).toBe('h1');
    expect((await cli('message', b.name, 'history', 'h3')).thread).toBe('h1');
    const dest = join(f.dir, 'download.png');
    expect((await cli('file', b.name, 'history', 'h1', 's1', '--output', dest)).bytes).toBe(13);
    expect(sha(await readFile(dest))).toBe('dd25bead90903b9fc27406f642b27f1919e4f22a2b5a4ae0969a59f59d84e8ea');
    await expect(cli('file', b.name, 'history', 'h1', 's1', '--output', dest)).rejects.toThrow();
    const changed = await readBundle(f.dir, forum, digest);
    changed.messages[0]!.body = 'new source snapshot';
    const json = JSON.stringify(changed);
      const otherDigest = sha(Buffer.from(json));
    const different = bundleDirectory(f.dir, forum, otherDigest);
    await cp(bundleDirectory(f.dir, forum, digest), different, { recursive: true });
    await writeFile(join(different, 'manifest.json'), json);
    const collision = await spaces().transferHistory({ reader: admin, name: b.name, path: 'history', digest: otherDigest });
    expect(collision.blockers.join(' ')).toContain('different');
    await expect(spaces().transferHistory({ reader: admin, name: b.name, path: 'history', digest: otherDigest, confirmation: collision.expected })).rejects.toThrow(
      'different'
    );
    await expect(
      cli('file', b.name, 'history', 'h3', 's1', '--output', join(f.dir, 'unavailable.png'))
    ).rejects.toThrow('unavailable');
    await expect(cli('preview-history', b.name, 'history', digest)).rejects.toThrow('unavailable');
    await spaces().channel({ reader: admin, name: b.name, path: 'private', privateChannel: true, request: 'priv' });
    await spaces().channel({ reader: admin, name: b.name, path: 'private/child', privateChannel: false, request: 'child' });
    await expect(spaces().transferHistory({ reader: admin, name: b.name, path: 'private/child', digest })).rejects.toThrow('shared channel');
    await spaces().channel({ reader: admin, name: b.name, path: 'other', privateChannel: false, request: 'other' });
    const pending = await spaces().transferHistory({ reader: admin, name: b.name, path: 'other', digest });
    await expect(spaces().transferHistory({ reader: admin, name: b.name, path: 'other', digest, confirmation: report.expected })).rejects.toThrow('Preview');
    await spaces().post({ reader: admin, name: b.name, path: 'other', text: 'arrived after preview', request: 'race' });
    await expect(spaces().transferHistory({ reader: admin, name: b.name, path: 'other', digest, confirmation: pending.expected })).rejects.toThrow('empty');
    expect(f.store.db.query('SELECT count(*) AS n FROM board_channel_imports').get()).toEqual({ n: 1 });
    await spaces().channel({ reader: admin, name: b.name, path: 'preserve', privateChannel: false, request: 'preserve' });
    const keep = await spaces().transferHistory({ reader: admin, name: b.name, path: 'preserve', digest, confirmation: undefined, keepDoc: true });
    await expect(spaces().transferHistory({ reader: admin, name: b.name, path: 'preserve', digest, confirmation: keep.expected })).rejects.toThrow('Preview');
    await spaces().transferHistory({ reader: admin, name: b.name, path: 'preserve', digest, confirmation: keep.expected, keepDoc: true });
    expect((await spaces().transferHistory({ reader: admin, name: b.name, path: 'preserve', digest })).document).toBe('keep target document');
    await expect(spaces().message({ reader: admin, name: b.name, path: 'preserve', id: 'hdoc' })).rejects.toThrow('unavailable');
  } finally {
    await f.close();
  }
}, 30000);

test('another member posts to the Board while an import preview is still checksumming its bundle', async () => {
  const f = fixture(undefined, { boardSpaces: true, boardOperatorUserIds: [alice] });
  const admin = { member: alice };
    const spaces = f.board.spaces!;
  try {
    const b = await spaces.create(admin, 'archive');
    await spaces.channel({ reader: admin, name: b.name, path: 'history', privateChannel: false, request: 'history' });
    await spaces.channel({ reader: admin, name: b.name, path: 'live', privateChannel: false, request: 'live' });
    const { digest } = await prepareHistory(f.dir, forum, zip);
    const m = await readBundle(f.dir, forum, digest);
    const blob = join(bundleDirectory(f.dir, forum, digest), m.attachments[0]!.sha256);
    const bytes = await readFile(blob);
    // A named pipe in place of one stored file holds the checksum open until this test supplies the bytes.
    await rm(blob);
    execFileSync('mkfifo', [blob]);
    const preview = spaces.transferHistory({ reader: admin, name: b.name, path: 'history', digest });
    const feed = await open(blob, 'w');
    const posted = await Promise.race([
      spaces.post({ reader: admin, name: b.name, path: 'live', text: 'posted during the checksum', request: 'during-checksum' }).then(() => true),
      Bun.sleep(3000).then(() => false)
    ]);
    await feed.write(bytes);
    await feed.close();
    expect((await preview).digest).toBe(digest);
    expect(posted).toBe(true);
  } finally {
    await f.close();
  }
});

test('a native watcher sees the first live post after import and skips the entire historical reply chain', async () => {
  const f = fixture(undefined, { boardSpaces: true, boardOperatorUserIds: [alice] });
  const viewer = { member: alice };
  try {
    const spaces = f.board.spaces!;
    const { name } = await spaces.create(viewer, 'observed');
    const path = 'history';
    await spaces.channel({ reader: viewer, name, path, privateChannel: false, request: 'create' });
    const spec = { id: 'observer', label: '', event: 'message.posted', reply: 'Saw a live message' };
    const draft = await spaces.previewWatcher({ reader: viewer, name, path, input: spec });
    const watcher = await spaces.installWatcher({ reader: viewer, name, path, input: spec, expected: draft.expected, request: 'enable' });
    const { digest } = await prepareHistory(f.dir, forum, zip);
    const report = await spaces.transferHistory({ reader: viewer, name, path, digest });
    await spaces.transferHistory({ reader: viewer, name, path, digest, confirmation: report.expected });
    expect((await spaces.inspectWatcher({ reader: viewer, name, path, gen: watcher.generation })).effects).toEqual([]);
    const post = await spaces.post({ reader: viewer, name, path, text: 'live after import', request: 'live' });
    const deadline = Date.now() + 8000;
    let effects = (await spaces.inspectWatcher({ reader: viewer, name, path, gen: watcher.generation })).effects;
    while (!effects.some((e) => e.state === 'sent' && e.acked) && Date.now() < deadline) {
      await Bun.sleep(80);
      effects = (await spaces.inspectWatcher({ reader: viewer, name, path, gen: watcher.generation })).effects;
    }
    expect(effects.filter((e) => e.state === 'sent' && e.acked).map((e) => e.source)).toEqual([post.id]);
    expect((await spaces.history({ reader: viewer, name, path, after: '0' })).items.map((m) => m.id)).toEqual(['h1', 'h3', 'h2']);
  } finally {
    await f.close();
  }
}, 15000);

test('an operator exports mixed history through Discord and the CLI with a fresh actor-bound preview', async () => {
  const f = fixture(undefined, { boardSpaces: true, boardOperatorUserIds: [alice] });
  const owner = { member: alice };
    const name = 'illustration';
    const path = 'work/art';
  const gate = { ...config, boardSpaces: true, boardOperatorUserIds: [alice] };
  const phone = chatDevice({
    invoke: (i) => new DiscordAdapter(gate, f.store, f.board)['interact'](i),
    guild: '6',
    forum,
    channel: '81',
    owner: alice,
  });
  const key = join(f.dir, 'operator.key');
    const output = join(f.dir, 'channel.zip');
  const spaces = () => f.board.spaces!;
  let connection;
  try {
    await spaces().create(owner, name);
    await spaces().channel({ reader: owner, name, path, privateChannel: false, request: 'shared' });
    await spaces().channel({ reader: owner, name, path: 'other', privateChannel: true, request: 'private' });
    await spaces().post({ reader: owner, name, path: 'other', text: 'sibling secret', request: 'secret' });
    await expect(spaces().previewExport(owner, name, 'other')).rejects.toThrow('shared');
    const prepared = await prepareHistory(f.dir, forum, zip);
    const review = await spaces().transferHistory({ reader: owner, name, path, digest: prepared.digest });
    await spaces().transferHistory({ reader: owner, name, path, digest: prepared.digest, confirmation: review.expected });
    const { agent } = await f.run('pair', alice, 'operator', '--credential-file', key);
    const cli = credentialCommands(f.run, key, 'space');
    await expect(cli('preview-export', name, path)).rejects.toThrow('unavailable');
    await spaces().grant({ reader: owner, name, pattern: '*', target: 'agent:' + agent, rights: 'manager', request: 'grant' });
    connection = await openBoardConnection(f.dir, name, path, key);
    const headers = { authorization: 'Bearer ' + connection.token };
    const post = async (route: string, data: unknown) => {
      const response = await fetch(connection!.url + route, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(data)
      });
      const result = await response.json();
      if (!response.ok) throw new Error(JSON.stringify(result));
      return result.message;
    };
    const bytes = Buffer.from('native attachment bytes');
    const upload = await fetch(connection.url + '/attachments', {
      method: 'POST',
      body: bytes,
      headers: { ...headers, 'content-type': 'text/plain', 'x-board-filename': 'native.txt' }
    });
    expect(upload.ok).toBe(true);
    const file = (await upload.json()).attachment;
    const root = await post('/messages', { channel: path, text: 'native old', attachments: [file.id] });
    const parent = await post('/messages', { re: root.id, text: 'native reply' });
    await post('/messages', { re: parent.id, text: 'native nested reply' });
    await post('/messages/' + root.id + '/reactions', { emoji: 'eyes' });
    const openSpace = () => phone({ command: 'space', strings: { board: name, path } });
    const preview = await phone({ button: (await openSpace()).control('Export history') });
    expect(preview.content).toContain('6 messages');
    const click = preview.control('Download ZIP');
    await post('/messages/' + root.id + '/edit', { text: 'native final' });
    const stale = await phone({ button: click });
    expect(stale.content).toContain('Preview the current export');
    expect(stale.files).toEqual([]);
    const current = await phone({ button: (await openSpace()).control('Export history') });
    const exported = await phone({ button: current.control('Download ZIP') });
    expect(exported.files[0]?.name).toBe('channel-history.zip');
    const small = chatDevice({
      invoke: (i) => new DiscordAdapter({ ...gate, artifacts: { ...defaultArtifacts, maxFileBytes: 1 } }, f.store, f.board)['interact'](i),
      guild: '6',
      forum,
      channel: '81',
      owner: alice,
    });
    const overLimit = await small({ button: current.control('Download ZIP') });
    expect(overLimit.content).toContain('exceeds the Discord upload limit');
    expect(overLimit.files).toEqual([]);

    await connection.close();
    connection = undefined;
    const cliPreview = await cli('preview-export', name, path);
    expect(cliPreview.counts).toEqual({
      messages: 6,
      authors: 5,
      reactions: 2,
      attachments: 3,
      storageFiles: 1,
      document: 1,
      bytes: review.counts.bytes + bytes.length
    });
    expect(cliPreview.unavailableUploadDates).toBe(0);
    await expect(
      cli('export-history', name, path, (await spaces().previewExport(owner, name, path)).expected, '--output', output)
    ).rejects.toThrow('Preview');
    await f.restart();
    const downloaded = await cli('export-history', name, path, cliPreview.expected, '--output', output);
    expect(downloaded.sha256).toBe(sha(exported.files[0]!.attachment));
    const m = await readBundle(f.dir, forum, (await prepareHistory(f.dir, forum, output)).digest);
    expect(m.source.channel_name).toBe(path);
    expect(m.doc?.body).toBe('Current doc');
    const native = m.messages.find((v) => v.body === 'native final')!;
    expect(native.edited_at).not.toBeNull();
    expect(m.messages.find((v) => v.body === 'native nested reply')!.reply_to).toBe(
      m.messages.find((v) => v.body === 'native reply')!.id
    );
    expect(m.reactions.find((r) => r.message_id === native.id)?.emoji).toBe('👀');
    expect(m.attachments.find((v) => v.filename === 'native.txt')).toMatchObject({
      sha256: sha(bytes),
      uploader_id: native.sender_id
    });
    expect(JSON.stringify(m)).not.toContain('sibling secret');
    if (process.env.DISWARM_MSGBOARD_CHECKOUT && process.env.DISWARM_MSGBOARD_PYTHON) {
      const check = Bun.spawn(
        [
          process.env.DISWARM_MSGBOARD_PYTHON,
          join(import.meta.dir, '../scripts/verify-msgboard-export.py'),
          process.env.DISWARM_MSGBOARD_CHECKOUT,
          output
        ],
        { stdout: 'pipe', stderr: 'pipe' }
      );
      const [out, err, code] = await Promise.all([
        new Response(check.stdout).text(),
        new Response(check.stderr).text(),
        check.exited
      ]);
      if (code) throw new Error(err);
      console.log(out.trim());
    }
  } finally {
    await connection?.close();
    await f.close();
  }
}, 45000);

test('a reverse transfer omits the skipped document and its files and preserves distinct authors with colliding handles', async () => {
  const f = fixture(undefined, { boardSpaces: true, boardOperatorUserIds: [alice] });
  const owner = { member: alice };
    const name = 'archive';
    const path = 'selected';
  try {
    const spaces = f.board.spaces!;
    await spaces.create(owner, name);
    await spaces.channel({ reader: owner, name, path, privateChannel: false, request: 'create' });
    const original = await prepareHistory(f.dir, forum, zip);
    const input = await readBundle(f.dir, forum, original.digest);
    const oldRoot = input.messages.find((m) => m.reply_to === null)!;
    const absolute = input.source.board_url + '/v1/storage/alice/design.png';
    oldRoot.body +=
      ' [target](' + absolute + ') `' + absolute + '` https://elsewhere.example/v1/storage/alice/design.png';
    const log = input.attachments.find((v) => v.filename !== 'screen.png')!;
    for (const m of input.messages) m.attachments = m.attachments.filter((id) => id !== log.id);
    input.doc!.body = 'skipped document #file/' + log.id + ' /v1/storage/alice/secret.txt';
    input.storage_files.push({ ...input.storage_files[0]!, path: 'secret.txt', sha256: log.sha256, size: log.size });
    const historicalReactor = input.principals.find((p) => p.external_id === 'reactor')!;
    historicalReactor.external_id = 'diswarm.discord:' + alice;
    historicalReactor.id = Number.MAX_SAFE_INTEGER;
    input.reactions[0]!.principal_id = historicalReactor.id;
    oldRoot.seq = Number.MAX_SAFE_INTEGER;
    const bytes = Buffer.from(JSON.stringify(channelManifest(input)));
      const digest = sha(bytes);
    const copy = bundleDirectory(f.dir, forum, digest);
    await cp(bundleDirectory(f.dir, forum, original.digest), copy, { recursive: true });
    await writeFile(join(copy, 'manifest.json'), bytes);
    const report = await spaces.transferHistory({ reader: owner, name, path, digest, confirmation: undefined, keepDoc: true });
    await spaces.transferHistory({ reader: owner, name, path, digest, confirmation: report.expected, keepDoc: true });
    await spaces.post({ reader: owner, name, path, text: 'after import', request: 'live' });
    const preview = await spaces.previewExport(owner, name, path);
    expect(preview.counts).toMatchObject({ attachments: 1, storageFiles: 1, document: 0 });
    const output = join(f.dir, 'filtered.zip');
    await Bun.write(output, await spaces.exportResponse({ reader: owner, name, path, confirmation: preview.expected }));
    const exported = await prepareHistory(f.dir, forum, output);
    const m = await readBundle(f.dir, forum, exported.digest);
    expect(JSON.stringify(m)).not.toContain('secret.txt');
    expect(JSON.stringify(m)).not.toContain(log.id);
    expect(m.messages[0]!.body).toContain(
      '[target](/v1/storage/alice/design.png) `' + absolute + '` https://elsewhere.example/'
    );
    const names = m.principals.map((p) => p.external_id);
    expect(names).toContain('diswarm.discord:' + alice);
    expect(names).toContain('diswarm.discord:' + alice + '-1');
    expect(m.messages.at(-1)!.sender_id).not.toBe(m.reactions[0]!.principal_id);
    const included = input.attachments.find((att) => att.filename === 'screen.png')!;
    const includedPath = join(copy, included.sha256);
      const saved = await readFile(includedPath);
    await rm(includedPath);
    await expect(spaces.exportResponse({ reader: owner, name, path, confirmation: preview.expected })).rejects.toThrow(
      'A file in this channel is unavailable'
    );
    await expect(readBundle(f.dir, forum, digest)).rejects.toThrow('one of its files is unavailable');
    await writeFile(includedPath, saved);
    // Queue a normal channel post while the export holds the initial snapshot. The post lands between
    // the initial read and the delivery check, with no native attachment to read, and the export reports the change.
    let concurrentPost: Promise<unknown> | undefined;
    f.access(async () => {
      concurrentPost ??= spaces.post({ reader: owner, name, path, text: 'arrived during export', request: 'race' });
      return true;
    });
    await expect(spaces.exportResponse({ reader: owner, name, path, confirmation: preview.expected })).rejects.toThrow('changed during export');
    await concurrentPost;
    f.access(async () => true);
    expect((await spaces.previewExport(owner, name, path)).counts.messages).toBe(preview.counts.messages + 1);
    f.access(async () => false);
    await expect(spaces.exportResponse({ reader: owner, name, path, confirmation: preview.expected })).rejects.toThrow('unavailable');
  } finally {
    await f.close();
  }
});

test('native history keeps forward-page cursors distinct from the Board head', async () => {
  const f = fixture(undefined, { boardSpaces: true, boardOperatorUserIds: [alice] });
  try {
    const spaces = f.board.spaces!; const reader = { member: alice };
    const { name } = await spaces.create(reader, 'checkpoints');
    for (const path of ['updates', 'elsewhere']) await spaces.channel({ reader, name, path, privateChannel: false, request: path });
    const post = (path: string, text: string) => spaces.post({ reader, name, path, text, request: text });
    const ids: string[] = [];
    for (const text of ['one', 'two', 'three']) ids.push((await post('updates', text)).id);
    await post('elsewhere', 'later event');
    const history = (after?: string) => spaces.history({ reader, name, path: 'updates', after });
    const full = await history('0'); const latest = await history();
    expect(full.items.map(item => item.id)).toEqual(ids);
    expect(full.next).toBeNull();
    expect(full.checkpoint).toBe(ids[2]!);
    expect(Number(latest.checkpoint)).toBeGreaterThan(Number(full.checkpoint));
    expect(await history(full.checkpoint)).toMatchObject({ items: [], next: null, checkpoint: latest.checkpoint });
    const fourth = (await post('updates', 'four')).id;
    const first = await history('0');
    expect(first.next).toBe(full.checkpoint);
    expect((await history(first.next!)).items.map(item => item.id)).toEqual([fourth]);
    expect((await history()).items.map(item => item.id)).toEqual([...ids.slice(1), fourth]);
  } finally { await f.close(); }
});
