import { test, expect } from 'bun:test';
import { join } from 'node:path';
import { alice, bob, fixture } from './board-navigation-fixture.js';
import { boardPrincipal } from '../src/board-authority.js';
import { openBoardConnection } from '../src/board-connect.js';
import type { REST } from 'discord.js';

type WrittenMention = { written: string };

const carol = '333333333333333333';
  const owner = { member: alice };
  const name = 'design';
  const path = 'review';
const exact = (actor: string) => '@[' + boardPrincipal(actor) + ']';

test('typed names settle on the native write, preserve Markdown and the longest readable name, and survive reassignment', async () => {
  const names = new Map([
    [alice, ['Lead', 'alice']],
    [bob, ['Lumi Sky', 'silver_wolf']],
    [carol, ['Lumi', 'carol']]
  ]);
  const f = fixture(async (_kind, id) => names.get(id) ?? [], {
    boardSpaces: true,
    boardOperatorUserIds: [alice],
    allowedUserIds: [alice, bob, carol]
  });
  const b = () => f.board.spaces!;
    const key = join(f.dir, 'writer.key');
  try {
    await b().create(owner, name);
    await b().channel({ reader: owner, name, path, privateChannel: true, request: 'private' });
    const { agent } = await f.run('pair', alice, 'review-bot', '--credential-file', key);
    const grant = (target: string) => b().grant({ reader: owner, name, pattern: path, target, rights: 'writer', request: target });
    await grant('agent:' + agent);
    await grant('discord:' + bob);
    const access = await grant('discord:' + carol);
    const c = await openBoardConnection(f.dir, name, path, key);
    const send = async (route: string, body: object) => {
      const r = await fetch(c.url + route, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + c.token, 'content-type': 'application/json' },
        body: JSON.stringify(body)
      });
      const result = await r.json();
      expect(result.error).toBeUndefined();
      return result;
    };
    let id: string;
    try {
      const skip = '`@Lumi Sky` https://host/@Lumi [@Lumi](https://host) team@carol.org \\@Lumi @silver_wolfish';
      const post = {
        channel: path,
        text: '**@LUMI Sky** @silver wolf, @review bot. ' + skip,
        id: 'once',
        noSync: true
      };
      const wrote = await send('/messages', post);
      id = wrote.message.id;
      expect(wrote.message.text).toBe(
        '**' +
          exact('discord:' + bob) +
          '** ' +
          exact('discord:' + bob) +
          ', ' +
          exact('agent:' + agent) +
          '. ' +
          skip
      );
      expect(wrote.mentions.find((m: WrittenMention) => m.written === '@LUMI Sky').actor.id).toBe(
        boardPrincipal('discord:' + bob)
      );
      expect((await b().mentions({ reader: { member: bob }, name, path })).items.map((m) => m.message)).toEqual([id]);
      expect((await b().mentions({ reader: { member: carol }, name, path })).items).toEqual([]);
      names.set(bob, ['Aqua', 'renamed']);
      names.set(carol, ['Lumi Sky', 'silver_wolf']);
      expect((await send('/messages', post)).message.text).toBe(wrote.message.text);
      await send('/messages/' + id + '/edit', { text: wrote.message.text + ' extra' });
      expect((await b().mentions({ reader: { member: bob }, name, path })).items.map((m) => m.message)).toEqual([id]);
      expect((await b().mentions({ reader: { member: carol }, name, path })).items).toEqual([]);
      names.set(bob, ['Lead', 'renamed']);
      const collision = await send('/messages', { re: id, text: '@Lead please check @Lumi Sky', id: 'ambiguous' });
      expect(collision.message.text).toBe('@Lead please check ' + exact('discord:' + carol));
      expect(collision.mentions.find((m: WrittenMention) => m.written === '@Lead')).toEqual({
        written: '@Lead',
        actor: null,
        candidates: []
      });
      const batch = await send('/tasks/batch', {
        channel: path,
        id: 'batch',
        tasks: [{ text: '@Lumi Sky first' }, { text: '@renamed next' }]
      });
      expect(batch.tasks.map((t: { text: string }) => t.text)).toEqual([
        exact('discord:' + carol) + ' first',
        exact('discord:' + bob) + ' next'
      ]);
      const full = '@Lumi Sky ' + 'x'.repeat(9990);
      const limit = await send('/messages', { channel: path, text: full });
      expect(limit.message.text).toBe(full);
      expect(limit.mentions.find((m: WrittenMention) => m.written === '@Lumi Sky').actor).toBeNull();
      await b().revoke({ reader: owner, name, id: access.id, request: 'withdraw' });
      expect((await send('/messages', { channel: path, text: '@Lumi Sky' })).message.text).toBe('@Lumi Sky');
    } finally {
      await c.close();
    }
    await f.restart();
    expect((await b().mentions({ reader: { member: bob }, name, path })).items.some((m) => m.message === id)).toBe(true);
  } finally {
    await f.close();
  }
}, 20000);

test('scripted phone and paired SDK address one another by name and read back the same patch', async () => {
  const f = fixture(async (kind, id) => (kind === 'actor' && id === alice ? ['Phone Owner', 'test-owner'] : []), {
    boardSpaces: true,
    boardOperatorUserIds: [alice],
    allowedUserIds: [alice]
  });
  try {
    const task = f.root('Typed mention', '81');
    await f.board.spaces!.create(owner, name);
    const { agent } = await f.run(
      'pair',
      alice,
      'review-worker',
      '--credential-file',
      join(f.dir, 'replacement-agent.key')
    );
    const { verifyForumTypedMentions } = await import('../scripts/swarm-typed-mentions-fixture.js');
    const { config } = await import('./board-navigation-fixture.js');
    const rest = { get: async () => [{ id: '1', content: 'public' }] };
    const result = await verifyForumTypedMentions({
      board: f.board,
      store: f.store,
      config: { ...config, boardSpaces: true, stateDir: f.dir },
      rest: rest as unknown as REST,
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

test('scheduled direct names bind when written and losing the channel before dispatch suppresses the receipt', async () => {
  const names = new Map([
    [alice, ['Maker', 'maker']],
    [bob, ['Night Sky', 'ice']],
    [carol, ['New reader', 'reader']]
  ]);
  const f = fixture(async (_kind, id) => names.get(id) ?? [], {
    boardSpaces: true,
    boardOperatorUserIds: [alice],
    allowedUserIds: [alice, bob, carol]
  });
  const b = () => f.board.spaces!;
  try {
    await b().create(owner, name);
    await b().channel({ reader: owner, name, path, privateChannel: true, request: 'new' });
    await b().grant({ reader: owner, name, pattern: path, target: 'discord:' + bob, rights: 'reader', request: 'bob' });
    const grant = await b().grant({ reader: owner, name, pattern: path, target: 'discord:' + carol, rights: 'reader', request: 'carol' });
    const due = {
      text: '@Night Sky and @New reader',
      at: new Date(Date.now() + 3800).toISOString(),
      noSync: true
    };
    await b().schedule({ reader: owner, name, path, re: undefined, draft: due, request: 'once' });
    expect((await b().schedules({ reader: owner, name, path, re: undefined, all: true }))[0]?.text).toBe(
      exact('discord:' + bob) + ' and ' + exact('discord:' + carol)
    );
    await b().revoke({ reader: owner, name, id: grant.id, request: 'lost' });
    names.set(bob, ['Retired', 'former']);
    names.set(carol, ['Night Sky', 'ice']);
    await f.restart();
    const end = Date.now() + 10000;
    while (Date.now() < end && !(await b().mentions({ reader: { member: bob }, name, path })).items.length)
      {await Bun.sleep(60);}
    expect((await b().mentions({ reader: { member: bob }, name, path })).items).toHaveLength(1);
    await b().grant({ reader: owner, name, pattern: path, target: 'discord:' + carol, rights: 'reader', request: 'restored' });
    expect((await b().mentions({ reader: { member: carol }, name, path })).items).toEqual([]);
  } finally {
    await f.close();
  }
}, 20000);

test('phone offers its recipient picker on a shared name, and withdrawn visibility during lookup excludes the former candidate', async () => {
  const names = new Map([
    [alice, ['Co Owner', 'alice']],
    [bob, ['Co Owner', 'bob']]
  ]);
  let changing = false;
    let deny = false;
  const f = fixture(
    async (_kind, id) => {
      if (changing && id === bob) deny = true;
      return names.get(id) ?? [];
    },
    { boardSpaces: true, boardOperatorUserIds: [alice], allowedUserIds: [alice, bob] }
  );
  const b = () => f.board.spaces!;
  try {
    await b().create(owner, name);
    await b().channel({ reader: owner, name, path, privateChannel: true, request: 'new' });
    await b().grant({ reader: owner, name, pattern: path, target: 'discord:' + bob, rights: 'reader', request: 'bob' });
    const { chatDevice } = await import('../scripts/swarm-chat-fixture.js');
    const { interactSpaces } = await import('../src/discord-spaces.js');
    const { config } = await import('./board-navigation-fixture.js');
    const phone = chatDevice({
      invoke: (i) => interactSpaces(i, f.board, { ...config, boardSpaces: true }),
      guild: config.guildId,
      forum: config.boardForumId!,
      channel: '81',
      owner: alice,
    });
    const page = await phone({ command: 'space', strings: { board: name, path } });
    const composer = await phone({ button: page.control('Write') });
    const published = await phone({
      submit: composer.modal!.custom_id,
      fields: { body: '@Co Owner please check' }
    });
    expect(published.content).toContain('No recipient resolved for @Co Owner');
    expect(published.control('Mention someone')).toBeTruthy();
    expect((await b().mentions({ reader: { member: bob }, name, path })).items).toEqual([]);
    names.set(bob, ['Independent', 'bob']);
    changing = true;
    f.access(async (id) => id !== bob || !deny);
    const hidden = await b().post({ reader: owner, name, path, text: '@Independent please check', request: 'revoked-during-lookup' });
    expect(hidden.unresolved).toContain('@Independent');
    expect((await b().history({ reader: owner, name, path })).items.at(-1)?.text).toBe('@Independent please check');
  } finally {
    await f.close();
  }
});
