import { test, expect } from 'bun:test';
import type { REST } from 'discord.js';
import { join } from 'node:path';
import { alice, bob, fixture, config, forum } from './board-navigation-fixture.js';
import { openBoardConnection } from '../src/board-connect.js';
import { createHash } from 'node:crypto';
import { cp, writeFile } from 'node:fs/promises';
import { channelReferences } from '../src/board-references.js';
import { chatDevice } from '../scripts/swarm-chat-fixture.js';
import { interactSpaces } from '../src/discord-spaces.js';
import { prepareHistory, readBundle, bundleDirectory, channelManifest } from '../src/msgboard-bundle.js';

const owner = { member: alice };
  const peer = { member: bob };
  const name = 'design';
  const source = 'shared/meeting';
  const dest = 'art/review';
const options = { boardSpaces: true, boardOperatorUserIds: [alice], allowedUserIds: [alice, bob] };

test('references use Markdown prose and same-board fragments; external anchors and examples stay literal', () => {
  const raw =
    '**#Art/Review**. #general. #team- #missing.path and [read](#msg/12) [board][target] ' +
    '[#hidden](https://outside.test/#general) `#code` /#bad &amp;#not \\#escaped <#123> https://outside.test/#no\n\n' +
    '[target]: #art/review\n\n```sh\n#code-block\n```';
  const all = channelReferences(raw);
  expect(all.map((x) => [x.kind, x.value])).toEqual([
    ['channel', 'art/review'],
    ['channel', 'general.'],
    ['channel', 'team-'],
    ['channel', 'missing.path'],
    ['message', '12'],
    ['channel', 'art/review']
  ]);
  expect(
    channelReferences(
      '[first](https://origin.test/space/#msg/67) [second](https://origin.test/other/#msg/9) [bad](#%xx)',
      'https://origin.test/space'
    )
  ).toEqual([{ kind: 'message', value: '67', prose: false }]);
});

test('private phone and worker recheck source, exact destination and edits on tap; reply IDs never degrade to the root', async () => {
  const f = fixture(undefined, options);
    const b = () => f.board.spaces!;
    const key = join(f.dir, 'worker.key');
  try {
    await b().create(owner, name);
    for (const path of [source, dest]) await b().channel({ reader: owner, name, path, privateChannel: true, request: path });
    const { agent } = await f.run('pair', alice, 'reader', '--credential-file', key);
    await b().grant({ reader: owner, name, pattern: source, target: 'agent:' + agent, rights: 'writer', request: 'agent-source' });
    await b().grant({ reader: owner, name, pattern: dest, target: 'agent:' + agent, rights: 'writer', request: 'agent-dest' });
    const g = await b().grant({ reader: owner, name, pattern: source, target: 'discord:' + bob, rights: 'reader', request: 'peer-source' });
    const root = await b().post({ reader: owner, name, path: dest, text: 'review root', request: 'root' });
    const c = await openBoardConnection(f.dir, name, dest, key);
    const send = (url: string, body: unknown) =>
      fetch(c.url + url, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + c.token, 'content-type': 'application/json' },
        body: JSON.stringify(body)
      }).then((r) => r.json());
    let reply: string;
    try {
      await send('/messages', { re: root.id, text: 'earlier reply' });
      reply = (await send('/messages', { re: root.id, text: 'the reviewed result' })).message.id;
    } finally {
      await c.close();
    }
    const text = '#art/review and [reviewed reply](#msg/' + reply + ') and #absent';
    const post = await b().post({ reader: owner, name, path: source, text, request: 'link' });
    const phone = (id: string) =>
      chatDevice({ invoke: (i) => interactSpaces(i, f.board, { ...config, ...options }), guild: config.guildId, forum, channel: '81', owner: id });
    async function open(id: string) {
      const device = phone(id);
      const view = await device({ command: 'space', strings: { board: name, path: source } });
      return device({ select: view.control('Open a message'), values: ['0'] });
    }
    const panel = await open(alice);
      const hidden = await open(bob);
    expect(panel.controls.some((control: { label?: string }) => control.label === 'Links in message')).toBe(true);
    expect(hidden.controls.some((control: { label?: string }) => control.label === 'Links in message')).toBe(false);
    expect((await b().message({ reader: peer, name, path: source, id: post.id })).text).toBe(text);
    const grant = await b().grant({ reader: owner, name, pattern: dest, target: 'discord:' + bob, rights: 'reader', request: 'peer-dest' });
    const seen = await b().references({ reader: peer, name, path: source, id: post.id });
    expect(seen.items.map((r) => [r.path, r.message])).toEqual([
      [dest, undefined],
      [dest, reply]
    ]);
    const choose = await phone(bob)({ button: (await open(bob)).control('Links in message') });
    const select = choose.control('Open a linked destination');
    const reached = await phone(bob)({ select, values: ['1'] });
    expect(reached.embeds[0]!.description).toBe('the reviewed result');
    const returned = await phone(bob)({ button: reached.control('Source message') });
    expect(returned.embeds[0]!.description).toBe(text);
    const chan = await phone(bob)({ select, values: ['0'] });
    expect(chan.content).toContain(dest);
    expect(chan.control('Source message')).toBeTruthy();
    await expect(b().openReference({ reader: owner, name, path: source, id: post.id, key: seen.items[0]!.key })).rejects.toThrow(
      'unavailable'
    );
    await f.restart();
    await b().revoke({ reader: owner, name, id: grant.id, request: 'remove-dest' });
    expect((await phone(bob)({ select, values: ['0'] })).content).toContain('unavailable');
    expect((await b().references({ reader: peer, name, path: source, id: post.id })).items).toEqual([]);
    await b().grant({ reader: owner, name, pattern: dest, target: 'discord:' + bob, rights: 'reader', request: 'allow-again' });
    await b().revoke({ reader: owner, name, id: g.id, request: 'remove-source' });
    expect((await b().history({ reader: peer, name, path: dest })).items.length).toBeGreaterThan(0);
    expect((await phone(bob)({ select, values: ['1'] })).content).toContain('unavailable');
    const d = await openBoardConnection(f.dir, name, source, key);
    try {
      const sendAs = (route: string, body: unknown) =>
        fetch(d.url + route, {
          method: 'POST',
          headers: { authorization: 'Bearer ' + d.token, 'content-type': 'application/json' },
          body: JSON.stringify(body)
        }).then((r) => r.json());
      const authored = (await sendAs('/messages', { channel: source, text: '#' + dest })).message.id;
      const old = (await b().references({ reader: owner, name, path: source, id: authored })).items[0]!;
      expect((await sendAs('/messages/' + authored + '/edit', { text: 'removed' })).error).toBeUndefined();
      await expect(b().openReference({ reader: owner, name, path: source, id: authored, key: old.key })).rejects.toThrow('unavailable');
    } finally {
      await d.close();
    }
  } finally {
    await f.close();
  }
}, 20000);

test('references page past hidden paths and duplicate punctuation, binding the cursor to source text and viewer', async () => {
  const f = fixture(undefined, options);
    const b = f.board.spaces!;
  try {
    await b.create(owner, name);
    await b.channel({ reader: owner, name, path: source, privateChannel: true, request: 'source' });
    const names = Array.from({ length: 17 }, (_, i) => 'section/' + i);
    for (const p of names) await b.channel({ reader: owner, name, path: p, privateChannel: true, request: p });
    const msg = await b.post({
      reader: owner,
      name,
      path: source,
      text: [...names.map((p) => '#' + p), '#section/0.'].join(' '),
      request: 'links'
    });
    const first = await b.references({ reader: owner, name, path: source, id: msg.id });
    expect(first.items).toHaveLength(12);
    expect(first.next).toBeTruthy();
    const second = await b.references({ reader: owner, name, path: source, id: msg.id, after: first.next! });
    expect([...first.items, ...second.items].map((i) => i.path)).toEqual(names);
    expect(second.next).toBeNull();
    const other = await b.post({ reader: owner, name, path: source, text: '#section/0', request: 'other' });
    await expect(b.references({ reader: owner, name, path: source, id: other.id, after: first.next! })).rejects.toThrow('unavailable');
  } finally {
    await f.close();
  }
}, 20000);

test('mobile and paired CLI follow a source reference to the reviewed attachment and check both grants', async () => {
  const f = fixture(undefined, options);
  try {
    await f.board.spaces!.create(owner, name);
    const { agent } = await f.run(
      'pair',
      alice,
      'reviewer',
      '--credential-file',
      join(f.dir, 'replacement-agent.key')
    );
    const task = f.root('Reviewed channel references', '81');
    const { verifyForumReferences } = await import('../scripts/swarm-references-fixture.js');
    const result = await verifyForumReferences({
      board: f.board,
      store: f.store,
      config: { ...config, ...options, stateDir: f.dir },
      rest: { get: async () => [{ id: '1', content: 'public' }] } as unknown as REST,
      post: '81',
      owner: alice,
      name,
      task: task.id,
      agent,
      patch: Buffer.from('patch'),
    });
    expect(result.bytes).toBe(5);
  } finally {
    await f.close();
  }
}, 20000);

test('archived links resolve under the original board and distinguish copies, renamed channels and an overlapping native message number', async () => {
  const f = fixture(undefined, options);
    const b = () => f.board.spaces!;
  try {
    await b().create(owner, name);
    const sourcePath = 'imported/source';
      const target = 'imported/renamed';
      const copy = 'imported/duplicate';
      const other = 'imported/different-origin';
    for (const path of [sourcePath, target, copy, other]) await b().channel({ reader: owner, name, path, privateChannel: false, request: path });
    await b().channel({ reader: owner, name, path: 'native', privateChannel: true, request: 'native-channel' });
    const existing = await b().post({ reader: owner, name, path: 'native', text: 'native coincidence', request: 'coincidence' });
    const original = await prepareHistory(
      f.dir,
      forum,
      join(import.meta.dir, 'fixtures/msgboard-public-channel.zip')
    );
    const base = await readBundle(f.dir, forum, original.digest);
    async function put(
      path: string,
      { channelName, channelId, id, body, boardId = base.source.board_id }: {
        channelName: string;
        channelId: number;
        id: number;
        body: string;
        boardId?: string;
      }
    ) {
      const m = structuredClone(base);
      Object.assign(m.source, { channel_name: channelName, channel_id: channelId, board_id: boardId });
      m.doc = null;
      m.reactions = [];
      m.storage_files = [];
      m.attachments = [];
      m.messages = [{ ...m.messages[0]!, id, seq: 1, body, attachments: [], reply_to: null, thread_id: null }];
      const bytes = Buffer.from(JSON.stringify(channelManifest(m)));
        const digest = createHash('sha256').update(bytes).digest('hex');
      const folder = bundleDirectory(f.dir, forum, digest);
      await cp(bundleDirectory(f.dir, forum, original.digest), folder, { recursive: true });
      await writeFile(join(folder, 'manifest.json'), bytes);
      const preview = await b().transferHistory({ reader: owner, name, path, digest });
      await b().transferHistory({ reader: owner, name, path, digest, confirmation: preview.expected });
    }
    const mid = Number(existing.id);
    await put(sourcePath, {
      channelName: 'meeting',
      channelId: 10,
      id: mid + 100,
      body: '#assets and [checked](' + base.source.board_url + '/#msg/' + mid + ')'
    });
    const selfLink = 'from original board [self](#msg/' + mid + ')';
    await put(target, { channelName: 'assets', channelId: 20, id: mid, body: selfLink });
    await put(other, { channelName: 'assets', channelId: 20, id: mid, body: 'other authority', boardId: '0'.repeat(32) });
    // Older stopped snapshots have no indexed import source; the original sealed manifest is sufficient.
    f.store.db.query('UPDATE board_channel_imports SET source=NULL WHERE channel=?').run(target);
    await f.restart();
    const items = (await b().references({ reader: owner, name, path: sourcePath, id: 'h' + (mid + 100) })).items;
    expect(items.map((i) => [i.path, i.message])).toEqual([
      [target, undefined],
      [target, 'h' + mid]
    ]);
    const open = () => b().openReference({ reader: owner, name, path: sourcePath, id: 'h' + (mid + 100), key: items[1]!.key });
    expect((await open()).message?.text).toBe(selfLink);
    await put(copy, { channelName: 'assets', channelId: 20, id: mid, body: 'a second visible copy' });
    expect((await b().references({ reader: owner, name, path: sourcePath, id: 'h' + (mid + 100) })).items).toEqual([]);
    await expect(open()).rejects.toThrow('unavailable');
    const local = (await b().references({ reader: owner, name, path: target, id: 'h' + mid })).items;
    expect(local.map(link => [link.path, link.message])).toEqual([[target, 'h' + mid]]);
    expect((await b().openReference({ reader: owner, name, path: target, id: 'h' + mid, key: local[0]!.key })).message?.text).toBe(selfLink);
  } finally {
    await f.close();
  }
}, 20000);
