import type { REST } from 'discord.js';
import { credentialCommands } from '../scripts/board-cli-fixture.js';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { alice, bob, config, fixture, forum } from './board-navigation-fixture.js';
import { chatDevice } from '../scripts/swarm-chat-fixture.js';
import { interactDirectMessages } from '../src/discord-direct-messages.js';
const carol = '333333333333333333';
  const admin = '444444444444444444';
  const outsider = '555555555555555555';
const opts = {
  boardDirectMessages: true,
  boardOperatorUserIds: [admin],
  allowedUserIds: [alice, bob, carol, admin, outsider]
};
const human = (id: string) => 'discord:' + id;
test('two members open one pair on Discord, see their readers and mark through the displayed page across devices', async () => {
  const f = fixture(undefined, opts);
  const phone = (id: string) => chatDevice({ invoke: (i) => interactDirectMessages(i, f.board), guild: config.guildId, forum, channel: '81', owner: id });
  const a = phone(alice);
    const b = phone(bob);
  try {
    const buttons = await a({ command: 'dm' });
    const contacts = await a({ button: buttons.control('Start conversation') });
    expect(contacts.controls[0]!.options!.length).toBe(4);
    const first = await a({ select: contacts.control('Choose a recipient'), values: ['0'] });
    expect(first.content).toContain('<@' + bob + '>');
    expect(first.content).toContain('Additional readers · <@' + admin + '>');
    const draft = await a({ button: first.control('Write') });
    const content = { submit: draft.modal!.custom_id, fields: { body: 'The smaller GIF', reply: '' }, id: 'same-send' };
    const sent = await a(content);
    expect(sent.embeds[0]!.description).toBe('The smaller GIF');
    await a(content);
    const incoming = await b({ command: 'dm', strings: { with: alice } });
    expect(incoming.content).toContain('1 unread');
    const d = f.board.directMessages!;
    const pair = await d.open({ member: bob }, human(alice));
    if (pair.kind !== 'dm') throw new Error('Missing pair');
    const view = await d.view({ member: alice }, pair.id);
    await d.send({ member: alice }, { id: pair.id, version: view.version }, { request: 'later', body: 'After the page opened', replyTo: 1 });
    await f.restart();
    expect((await b({ button: incoming.control('Mark through this page') })).content).toContain('1 unread');
    expect((await f.board.directMessages!.list({ member: alice })).items).toHaveLength(1);
    const observe = await phone(admin)({ command: 'dm' });
    const list = await phone(admin)({ button: observe.control('Observed conversations') });
    const read = await phone(admin)({ select: list.control('Open conversation'), values: ['0'] });
    expect(read.content).toContain('Read-only observer');
    expect(read.controls.some((c: { label?: string }) => c.label === 'Write')).toBe(false);
    expect(read.embeds.map((x: { description?: string }) => x.description)).toEqual(['The smaller GIF', 'After the page opened']);
    await expect(
      f.board.directMessages!.send({ member: admin }, { id: pair.id, version: view.version }, { request: 'observer', body: 'impersonate' })
    ).rejects.toThrow('unavailable');
    await expect(f.board.directMessages!.view({ member: outsider }, pair.id)).rejects.toThrow('unavailable');
    expect(await f.board.directMessages!.list({ member: outsider }, true)).toEqual({ items: [], next: null });
    f.access(async (id) => id !== bob);
    await expect(f.board.directMessages!.view({ member: alice }, pair.id)).rejects.toThrow('unavailable');
    expect((await f.board.directMessages!.list({ member: admin }, true)).items).toHaveLength(0);
    expect((await f.board.directMessages!.contacts({ member: alice })).items).not.toContain(human(bob));
  } finally {
    await f.close();
  }
}, 20000);

test('a conversation with a hundred operators fits one Discord message and pages its whole reader list', async () => {
  const operators = Array.from({ length: 100 }, (_, i) => String(600000000000000000n + BigInt(i)));
  const f = fixture(undefined, { ...opts, boardOperatorUserIds: operators, allowedUserIds: [alice, bob, ...operators] });
  const a = chatDevice({ invoke: (i) => interactDirectMessages(i, f.board), guild: config.guildId, forum, channel: '81', owner: alice });
  try {
    const view = await a({ command: 'dm', strings: { with: bob } });
    expect(view.content.length).toBeLessThanOrEqual(2000);
    const seen = new Set<string>();
    let page = await a({ button: view.control('View all readers') });
    for (;;) {
      const lines = page.content.split('\n').slice(1);
      expect(lines.length).toBeLessThanOrEqual(12);
      for (const line of lines) seen.add(line);
      if (!page.controls.some((c: { label?: string }) => c.label === 'More readers')) break;
      page = await a({ button: page.control('More readers') });
    }
    expect(seen.size).toBe(102);
  } finally {
    await f.close();
  }
}, 20000);

test('peer messaging uses enrolled workers, current owner consent and read-only observation without opening the owner chat', async () => {
  const f = fixture(undefined, opts);
    const key = join(f.dir, 'peer.key');
  const cli = credentialCommands(f.run, key, 'dm');
  try {
    const { agent } = await f.run('pair', alice, 'reviewer', '--credential-file', key);
      const id = 'agent:' + agent;
    const d = () => f.board.directMessages!;
    const phone = chatDevice({ invoke: (i) => interactDirectMessages(i, f.board), guild: config.guildId, forum, channel: '81', owner: alice });
    const settings = await phone({ command: 'dm', strings: { 'agent-access': agent } });
    await expect(cli('open', human(bob))).rejects.toThrow();
    await phone({ button: settings.control('Enable peer messaging') });
    const pair = await cli('open', human(bob));
      const rev = (await cli('read', pair.id)).version;
    const send = () => cli('send', pair.id, rev, 'Reviewed patch', '--request-id', 'same');
    expect(await Promise.all([send(), send()])).toEqual([{ position: 1 }, { position: 1 }]);
    await expect(cli('send', pair.id, rev, 'Other patch', '--request-id', 'same')).rejects.toThrow('different message');
    const other = await d().open({ member: bob }, id);
    expect(other).toEqual(pair);
    expect((await d().view({ member: alice }, pair.id)).participant).toBe(false);
    expect((await d().view({ member: bob }, pair.id)).readers.toSorted()).toEqual(
      [id, human(alice), human(bob), human(admin)].toSorted()
    );
    await expect(d().mark({ member: alice }, pair.id, rev, 1)).rejects.toThrow('unavailable');
    await expect(d().send({ member: alice }, { id: pair.id, version: rev }, { request: 'bad', body: 'pretend' })).rejects.toThrow('unavailable');
    expect(await cli('open', human(alice))).toEqual({ kind: 'owner-chat', agent });
    await expect(f.run('chat-read', '--credential-file', key)).rejects.toThrow('unavailable');
    await d().permission(alice, agent, { expected: 1, enabled: false, request: 'disable' });
    await expect(cli('read', pair.id)).rejects.toThrow('unavailable');
    await expect(d().view({ member: bob }, pair.id)).rejects.toThrow('unavailable');
    await f.restart();
    await d().permission(alice, agent, { expected: 2, enabled: true, request: 'restore' });
    await expect(cli('send', pair.id, rev, 'Stale')).rejects.toThrow('audience changed');
    const after = await cli('read', pair.id);
    expect(after.items.map((m: { body: string }) => m.body)).toEqual(['Reviewed patch']);
    await d().send({ member: bob }, { id: pair.id, version: after.version }, { request: 'reply', body: 'Thank you', replyTo: 1 });
    expect((await cli('read', pair.id, '1')).items[0]).toMatchObject({
      replyTo: 1,
      author: human(bob),
      body: 'Thank you'
    });
    await cli('seen', pair.id, after.version, '2');
    expect((await cli('list')).items[0].unread).toBe(0);
  } finally {
    await f.close();
  }
}, 20000);

test('the pilot sends the reviewed binary once, downloads it privately from Discord and the CLI, and denies a revoked pair', async () => {
  const f = fixture(undefined, opts);
  try {
    const { agent } = await f.run('pair', alice, 'reviewer', '--credential-file', join(f.dir, 'replacement-agent.key'));
    const task = f.root('DM pilot', '81');
    const { writeFile } = await import('node:fs/promises');
    const file = join(f.dir, 'candidate.bin');
    await writeFile(file, Buffer.from([0, 127, 128, 255, 10]));
    const { verifyForumDirectMessages } = await import('../scripts/swarm-dm-fixture.js');
    const res = await verifyForumDirectMessages({
      board: f.board,
      store: f.store,
      config: { ...config, ...opts, stateDir: f.dir },
      rest: { get: async () => [{ id: '1', content: 'public' }] } as unknown as REST,
      post: '81',
      owner: alice,
      worker: agent,
      task: task.id,
      patchFile: file,
    });
    expect(res.bytes).toBe(5);
    await f.restart();
    await f.board.directMessages!.permission(alice, res.peer, { expected: 2, enabled: true, request: 'restore' });
    const view = await f.board.directMessages!.view({ member: alice }, res.pair);
    expect(view.items.map((m) => m.position)).toEqual([1, 2]);
    expect((await f.board.directMessages!.download({ member: alice }, res.pair, 1)).bytes).toEqual(
      Buffer.from([0, 127, 128, 255, 10])
    );
  } finally {
    await f.close();
  }
}, 20000);

test('Activity clears only the captured incoming DMs with the same audience, and a held agent wait wakes on a reply or withdrawn consent', async () => {
  const f = fixture(undefined, opts);
    const key = join(f.dir, 'a.key');
    const dm = f.board.directMessages!;
  try {
    const { agent } = await f.run('pair', alice, 'reader', '--credential-file', key);
    await dm.permission(alice, agent, { expected: 0, enabled: true, request: 'yes' });
    const cli = credentialCommands(f.run, key, 'dm');
    const { id } = await cli('open', human(bob));
    const { version } = await cli('read', id);
    await cli('send', id, version, 'Incoming');
    const member = { member: bob, context: forum };
    const activity = () =>
      f.board.activity.command(member, ['activity', 'all', 'unread'], 'inspect') as Promise<{
        dmUnread: number;
        panel: string;
        unread: number;
      }>;
    const older = await activity();
    expect(older.dmUnread).toBe(1);
    expect(older.unread).toBe(1);
    await cli('send', id, version, 'Newer');
    await f.board.activity.command(member, ['activity-read', 'all', 'all'], 'mark', older.panel);
    expect((await activity()).dmUnread).toBe(1);
    const pending = cli('wait', id, '0', '--wait-seconds', '10');
    async function held() {
      for (let i = 0; i < 100; i++) {
        if ((await f.run('health')).host.waits > 0) return;
        await Bun.sleep(10);
      }
      throw new Error('No held DM wait');
    }
    await held();
    await dm.send({ member: bob }, { id, version }, { request: 'respond', body: 'Reply to writer' });
    expect((await pending).items.map((m: { body: string }) => m.body)).toEqual(['Reply to writer']);
    const denial = cli('wait', id, '3', '--wait-seconds', '10').then(
      () => null,
      (e) => String(e)
    );
    await held();
    const stale = await activity();
    await dm.permission(alice, agent, { expected: 1, enabled: false, request: 'off' });
    expect(await denial).toContain('unavailable');
    expect((await activity()).dmUnread).toBe(0);
    await dm.permission(alice, agent, { expected: 2, enabled: true, request: 'on' });
    await f.board.activity.command(member, ['activity-read', 'all', 'all'], 'stale', stale.panel);
    expect((await activity()).dmUnread).toBe(1);
  } finally {
    await f.close();
  }
}, 20000);

test('mobile upload needs a private audience preview and a second tap, and preserves exact binary bytes', async () => {
  const f = fixture(undefined, opts);
  try {
    const file = {
      url: 'https://cdn.discordapp.com/attachments/1/2/fixture.png',
      name: 'fixture.png',
      size: 3,
      contentType: 'image/png'
    };
    let reads = 0;
    const phone = chatDevice({
      invoke: async (i) => {
        if (i.isChatInputCommand()) Object.assign(i.options, { getAttachment: () => file });
        await interactDirectMessages(i, f.board, async (input) => {
          reads++;
          expect(input).toEqual(file);
          return Buffer.from([1, 0, 255]);
        });
      },
      guild: config.guildId,
      forum,
      channel: '81',
      owner: alice,
    });
    const preview = await phone({ command: 'dm', strings: { with: bob } });
    expect(preview.content).toContain('<@' + admin + '>');
    expect(reads).toBe(0);
    const sent = await phone({ button: preview.control('Share fixture.png') });
    const opened = await phone({ button: sent.control('File #1 · fixture.png') });
    expect(Buffer.from(opened.files[0]!.attachment)).toEqual(Buffer.from([1, 0, 255]));
    await phone({ button: preview.control('Share fixture.png') });
    expect(reads).toBe(1);
    const d = f.board.directMessages!;
      const p = await d.open({ member: bob }, human(alice));
    if (p.kind !== 'dm') throw new Error('Expected pair');
    expect((await d.view({ member: bob }, p.id)).items).toHaveLength(1);
    f.access(async (id) => id !== alice);
    const declined = await phone({ button: sent.control('File #1 · fixture.png') });
    expect(declined.files).toEqual([]);
    expect(declined.content).toContain('unavailable');
  } finally {
    await f.close();
  }
});

test('a file above the command socket limit transfers intact, an existing output survives, and ordinary commands keep their original limit', async () => {
  const f = fixture(undefined, opts);
  const { readFile, writeFile } = await import('node:fs/promises');
  const { socketPath } = await import('../src/board-service.js');
  try {
    const key = join(f.dir, 'large.key');
      const { agent } = await f.run('pair', alice, 'writer', '--credential-file', key);
    await f.board.directMessages!.permission(alice, agent, { expected: 0, enabled: true, request: 'enable' });
    const cli = credentialCommands(f.run, key, 'dm');
    const { id } = await cli('open', human(bob));
      const view = await cli('read', id);
    const input = join(f.dir, 'large.bin');
      const output = join(f.dir, 'copy.bin');
      const bytes = Buffer.alloc(4 * 1024 * 1024 + 17, 0x82);
    await writeFile(input, bytes);
    await cli('send', id, view.version, 'File', '--file', input);
    expect((await cli('file', id, '1', '--output', output)).bytes).toBe(bytes.length);
    expect(bytes.equals(await readFile(output))).toBe(true);
    await writeFile(output, 'keep');
    await expect(cli('file', id, '1', '--output', output)).rejects.toThrow();
    expect(await readFile(output, 'utf8')).toBe('keep');
    const rejected = await fetch('http://localhost/board', { unix: socketPath(f.dir), method: 'POST', body: bytes });
    expect(rejected.status).toBe(413);
    const chunked = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(JSON.stringify({ args: ['list'], profile: 'local', request: 'chunked' }))
        );
        controller.close();
      }
    });
    expect(
      (await fetch('http://localhost/board', { unix: socketPath(f.dir), method: 'POST', body: chunked })).status
    ).toBe(200);
    await expect(
      f.board.directMessages!.sendFile({ member: bob }, { id, version: view.version }, { request: 'oversize', body: '' }, {
        name: 'big',
        load: async (limit) => Buffer.alloc(limit + 1)
      })
    ).rejects.toThrow('size limit');
    expect((await cli('read', id)).items).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 20000);

test('a returning operator is disclosed before a send, and a consent change during an upload leaves no post or blob', async () => {
  const f = fixture(undefined, opts);
    const dm = f.board.directMessages!;
  try {
    const key = join(f.dir, 'worker.key');
      const { agent } = await f.run('pair', alice, 'file-worker', '--credential-file', key);
    await dm.permission(alice, agent, { expected: 0, enabled: true, request: 'enable' });
    const pair = await dm.open({ member: bob }, 'agent:' + agent);
    if (pair.kind !== 'dm') throw new Error('Expected DM');
    let adminRead = false;
    f.access(async (id) => id !== admin || adminRead);
    const before = await dm.view({ member: bob }, pair.id);
    expect(before.readers).not.toContain(human(admin));
    adminRead = true;
    await expect(dm.send({ member: bob }, { id: pair.id, version: before.version }, { request: 'old-readers', body: 'Private' })).rejects.toThrow(
      'audience changed'
    );
    const now = await dm.view({ member: bob }, pair.id);
    expect(now.readers).toContain(human(admin));
    const started = Promise.withResolvers<void>();
      const data = Promise.withResolvers<Buffer>();
    const upload = dm
      .sendFile({ member: bob }, { id: pair.id, version: now.version }, { request: 'in-flight', body: '' }, {
        name: 'candidate.patch',
        load: async () => {
          started.resolve();
          return data.promise;
        }
      })
      .then(
        () => null,
        (e) => String(e)
      );
    await started.promise;
    await dm.permission(alice, agent, { expected: 1, enabled: false, request: 'stop' });
    data.resolve(Buffer.from('patch'));
    expect(await upload).toContain('unavailable');
    expect(f.store.db.query<{ n: number }, []>('SELECT count(*) n FROM board_dm_posts').get()!.n).toBe(0);
    expect(f.store.db.query<{ n: number }, []>('SELECT count(*) n FROM board_dm_blobs').get()!.n).toBe(0);
  } finally {
    await f.close();
  }
});
