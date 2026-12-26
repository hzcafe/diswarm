import { ChannelType, type Interaction } from 'discord.js';
import { boardPrincipal } from '../src/board-authority.js';
import { DiscordAdapter } from '../src/discord.js';
import { interactSpaces } from '../src/discord-spaces.js';
import { chatDevice } from '../scripts/swarm-chat-fixture.js';
import { test, expect, spyOn } from 'bun:test';
import { join } from 'node:path';
import type { REST } from 'discord.js';
import { alice, bob, config, fixture } from './board-navigation-fixture.js';
import { verifyForumRecipientPicker } from '../scripts/swarm-recipient-picker-fixture.js';

const opts = { boardSpaces: true, boardOperatorUserIds: [alice], allowedUserIds: [alice, bob] };
test('picker delivery, departed agent, replay, file and original private search survive restart', async () => {
  const f = fixture(async (kind, id) => (kind === 'actor' ? [id === bob ? 'Bob' : 'Alice'] : []), opts);
    const name = 'release';
    const owner = { member: alice };
  try {
    const task = f.root('Picker', '81');
    await f.board.spaces!.create(owner, name);
    const { agent } = await f.run('pair', alice, 'reviewer', '--credential-file', join(f.dir, 'replacement-agent.key'));
    const rest = { get: async () => [{ id: '1', content: 'public' }] } as unknown as REST;
    const result = await verifyForumRecipientPicker({
      board: f.board,
      store: f.store,
      config: { ...config, ...opts, stateDir: f.dir },
      rest,
      post: '81',
      owner: alice,
      name,
      task: task.id,
      agent,
      patch: Buffer.from('patch'),
    });
    await f.restart();
    expect((await f.board.spaces!.mentions({ reader: owner, name, path: result.lane })).items.map((m) => m.message)).toEqual([
      result.answer
    ]);
    expect((await f.board.spaces!.candidates({ reader: owner, name, path: result.lane, search: 'reviewer' })).items).toEqual([]);
    expect(
      (await f.board.spaces!.download({ reader: owner, name, path: result.lane, messageId: result.message, fileId: result.file })).bytes.toString()
    ).toBe('patch');
  } finally {
    await f.close();
  }
}, 30000);

const owner = { member: alice };
  const carol = '333333333333333333';
test('search resolves a readable nonparticipant by display name or handle while selection binds its immutable actor', async () => {
  const aliases = new Map([
    [bob, ['Lumi', 'silver']],
    [carol, ['Other', 'green']]
  ]);
  const f = fixture(async (_, id) => aliases.get(id) ?? [], { ...opts, allowedUserIds: [alice, bob, carol] });
  const b = () => f.board.spaces!;
    const name = 'people';
    const path = 'reviews';
    const target = 'discord:' + bob;
  try {
    await b().create(owner, name);
    await b().channel({ reader: owner, name, path, privateChannel: true, request: 'channel' });
    const grant = await b().grant({ reader: owner, name, pattern: path, target, rights: 'reader', request: 'read' });
    expect((await b().candidates({ reader: owner, name, path })).items).toEqual([]);
    expect((await b().candidates({ reader: owner, name, path, search: 'green' })).items).toEqual([]);
    const result = await b().candidates({ reader: owner, name, path, search: '@SILV' });
    expect(result.items).toEqual([{ target, name: 'Lumi', joined: false, yours: false, kind: 'person' }]);
    await b().grant({ reader: owner, name, pattern: path, target: 'discord:' + carol, rights: 'reader', request: 'second' });
    aliases.set(bob, ['Renamed', 'blue']);
    aliases.set(carol, ['Lumi', 'silver']);
    expect((await b().candidates({ reader: owner, name, path, search: 'silver' })).items[0]?.target).toBe('discord:' + carol);
    const accepted = await b().post({ reader: owner, name, path, text: 'Review', request: 'stable', target });
    expect((await b().mentions({ reader: { member: bob }, name, path })).items[0]?.message).toBe(accepted.id);
    expect((await b().mentions({ reader: { member: carol }, name, path })).items).toEqual([]);
    await b().revoke({ reader: owner, name, id: grant.id, request: 'lost' });
    await expect(b().post({ reader: owner, name, path, text: 'New', request: 'after-revocation', target })).rejects.toThrow('unavailable');
    await f.restart();
    expect((await b().post({ reader: owner, name, path, text: 'Review', request: 'stable', target })).id).toBe(accepted.id);
    expect((await b().history({ reader: owner, name, path })).items.map((m) => m.id)).toEqual([accepted.id]);
    await expect(b().post({ reader: owner, name, path, text: 'Review', request: 'stable', target: 'discord:' + carol })).rejects.toThrow(
      'different input'
    );
  } finally {
    await f.close();
  }
});

test('autocomplete uses the same eligible recipients as the app, checks both the forum and interaction post, and fences option submissions', async () => {
  let hide = false;
  const f = fixture(async (_, id) => {
    if (id === bob && hide) f.access(async (who) => who !== bob);
    return [id === bob ? 'Design lead' : 'Owner'];
  }, opts);
  const b = f.board.spaces!;
    const name = 'autocomplete';
    const path = 'work';
  try {
    await b.create(owner, name);
    await b.channel({ reader: owner, name, path, privateChannel: true, request: 'room' });
    await b.grant({ reader: owner, name, pattern: path, target: 'discord:' + bob, rights: 'reader', request: 'read' });
    const local = { ...config, ...opts };
      const phone = chatDevice({ invoke: (i) => interactSpaces(i, f.board, local), guild: local.guildId, forum: local.boardForumId!, channel: '81', owner: alice });
    const adapter = new DiscordAdapter(local, f.store, f.board);
    const interact = (input: object) => adapter['interact'](input as unknown as Interaction);
    const suggestions = async (user = alice, channel = '81', parent = local.boardForumId, search = 'design') => {
      let choices: Array<{ name: string; value: string }> | undefined;
      await interact({
        isAutocomplete: () => true,
        commandName: 'diswarm',
        guildId: local.guildId,
        channelId: channel,
        user: { id: user },
        channel: { isThread: () => channel !== local.boardForumId, parentId: parent },
        options: {
          getFocused: () => ({ name: 'recipient', value: search }),
          getSubcommandGroup: () => 'board',
          getSubcommand: () => 'space',
          getString: (k: string) => (k === 'board' ? name : path)
        },
        respond: async (v: typeof choices) => {
          choices = v;
        }
      });
      return choices!;
    };
    expect((await suggestions()).map((c) => c.value)).toEqual(['discord:' + bob]);
    const selected = await phone({ command: 'space', strings: { board: name, path, recipient: 'discord:' + bob } });
    expect(selected.content).toContain('Design lead');
    expect(await suggestions(carol)).toEqual([]);
    expect(await suggestions(alice, '82', 'unrelated')).toEqual([]);
    f.access(async (_who, channel) => channel !== '81');
    expect(await suggestions()).toEqual([]);
    f.access(async () => true);
    hide = true;
    expect(await suggestions()).toEqual([]);
    expect(
      (await phone({ command: 'space', strings: { board: name, path, recipient: 'discord:' + bob } })).content
    ).toContain('unavailable');
    expect((await b.history({ reader: owner, name, path })).items).toEqual([]);
  } finally {
    await f.close();
  }
});

test('owned agents lead, groups remain available and the next page is bound to reader, search and channel', async () => {
  const f = fixture(undefined, opts);
    const b = () => f.board.spaces!;
    const name = 'ranks';
    const path = 'review';
  try {
    await b().create(owner, name);
    await b().channel({ reader: owner, name, path, privateChannel: true, request: 'review' });
    await b().channel({ reader: owner, name, path: 'other', privateChannel: false, request: 'other' });
    const agents: string[] = [];
    for (let i = 0; i < 15; i++) {
      const { agent } = await f.run(
        'pair',
        i === 0 ? bob : alice,
        'review-' + ('0' + i).slice(-2),
        '--credential-file',
        join(f.dir, 'key-' + i)
      );
      const target = 'agent:' + agent;
      agents.push(target);
      await b().grant({ reader: owner, name, pattern: path, target, rights: 'reader', request: 'grant-' + i });
      await b().memberChange({ reader: owner, name, path, target, join: true, edit: { expected: 0, request: 'join-' + i } });
    }
    const page = await b().candidates({ reader: owner, name, path });
    expect(page.items.map((m) => m.target)).toEqual(agents.slice(1, 13));
    expect(page.groups.map((g) => g.target)).toEqual(['@myagents', '@all', '@agents', '@humans']);
    await f.restart();
    const next = await b().candidates({ reader: owner, name, path, search: '', cursor: page.next! });
    expect(next.items.map((m) => m.target)).toEqual([agents[13]!, agents[14]!, agents[0]!]);
    expect(next.next).toBeNull();
    await expect(b().candidates({ reader: owner, name, path, search: 'other', cursor: page.next! })).rejects.toThrow();
    await expect(b().candidates({ reader: owner, name, path: 'other', search: '', cursor: page.next! })).rejects.toThrow();
    await b().grant({ reader: owner, name, pattern: path, target: 'discord:' + bob, rights: 'reader', request: 'reader' });
    await expect(b().candidates({ reader: { member: bob }, name, path, search: '', cursor: page.next! })).rejects.toThrow();
    await b().post({ reader: owner, name, path, text: 'Group', request: 'group', target: '@myagents' });
    const mine = await f.run('space', 'mentions', name, path, '--credential-file', join(f.dir, 'key-13'));
    const other = await f.run('space', 'mentions', name, path, '--credential-file', join(f.dir, 'key-0'));
    expect(mine.items).toMatchObject([{ reason: 'myagents' }]);
    expect(other.items).toEqual([]);
  } finally {
    await f.close();
  }
}, 30000);

test('a posting rule that strips the selected mention aborts publication and a retry can succeed once the rule is removed', async () => {
  const f = fixture(undefined, opts);
    const b = f.board.spaces!;
    const name = 'rules';
    const path = 'work';
    const target = 'discord:' + bob;
  try {
    await b.create(owner, name);
    await b.channel({ reader: owner, name, path, privateChannel: false, request: 'room' });
    await b.grant({ reader: owner, name, pattern: path, target, rights: 'reader', request: 'grant' });
    const prefix = '@[' + boardPrincipal(target) + ']';
    const rule = { id: 'strip', source: 'all', prefix, action: 'strip', value: '' };
    await b.applyRule({ reader: owner, name, path, version: 0, input: rule, request: 'install' });
    const send = () => b.post({ reader: owner, name, path, text: 'hello', request: 'same', target });
    await expect(send()).rejects.toThrow('recipient is unavailable');
    expect((await b.history({ reader: owner, name, path })).items).toEqual([]);
    await b.applyRule({ reader: owner, name, path, version: 1, input: { id: 'strip', action: 'remove' }, request: 'remove' });
    const sent = await send();
    expect((await b.mentions({ reader: { member: bob }, name, path })).items[0]?.message).toBe(sent.id);
  } finally {
    await f.close();
  }
});

test('the live interaction proves only the invoking member’s read permission and expires with autocomplete', async () => {
  const f = fixture(async (_, id) => [id === bob ? 'Studio' : 'Owner'], opts);
    const b = f.board.spaces!;
    const name = 'proof';
    const path = 'private';
  try {
    await b.create(owner, name);
    await b.channel({ reader: owner, name, path, privateChannel: true, request: 'create' });
    await b.grant({ reader: owner, name, pattern: path, target: 'discord:' + bob, rights: 'reader', request: 'show-peer' });
    const { agent } = await f.run('pair', alice, 'studio-agent', '--credential-file', join(f.dir, 'key'));
    const target = 'agent:' + agent;
    await b.grant({ reader: owner, name, pattern: path, target, rights: 'reader', request: 'show-own' });
    await b.memberChange({ reader: owner, name, path, target, join: true, edit: { expected: 0, request: 'join' } });
    let senderChecks = 0;
      let peerChecks = 0;
    f.access(async (who) => {
      if (who === alice) {
        senderChecks++;
        return true;
      }
      peerChecks++;
      return false;
    });
    const local = { ...config, ...opts };
      const adapter = new DiscordAdapter(local, f.store, f.board);
    const interact = (input: object) => adapter['interact'](input as unknown as Interaction);
    let replies = 0;
    const choices = async (member: boolean, app: boolean, type: number = ChannelType.PublicThread, createdTimestamp = Date.now()) => {
      let result: Array<{ value: string }> = [];
      await interact({
        commandName: 'diswarm',
        isAutocomplete: () => true,
        channelId: '81', createdTimestamp,
        guildId: local.guildId,
        user: { id: alice },
        channel: { type, isThread: () => true, parentId: local.boardForumId },
        memberPermissions: { has: () => member },
        appPermissions: { has: () => app },
        options: {
          getSubcommandGroup: () => 'board',
          getSubcommand: () => 'space',
          getFocused: () => ({ name: 'recipient', value: 'studio' }),
          getString: (k: string) => (k === 'board' ? name : path)
        },
        respond: async (v: typeof result) => {
          replies++;
          result = v;
        }
      });
      return result.map((r) => r.value);
    };
    expect(await choices(true, true)).toEqual([target]);
    expect(senderChecks).toBe(0);
    expect(peerChecks).toBeGreaterThan(0);
    expect(await choices(false, true)).toEqual([]);
    expect(await choices(true, false)).toEqual([]);
    expect(await choices(true, true, ChannelType.PrivateThread)).toEqual([]);
    const expired = new AbortController();
    expired.abort();
    await expect(
      b.candidates({ reader: owner, name, path, search: 'studio', cursor: undefined, interaction: {
        member: alice,
        forum: config.boardForumId!,
        verifiedRead: true,
        signal: expired.signal
      } })
    ).rejects.toThrow();
    const late = Promise.withResolvers<Awaited<ReturnType<typeof b.candidates>>>();
    const lookup = spyOn(b, 'candidates').mockReturnValue(late.promise);
    const before = replies;
    try {
      expect(await choices(true, true, ChannelType.PublicThread, Date.now() - 2500)).toEqual([]);
      expect(lookup).not.toHaveBeenCalled();
      expect(await choices(true, true, ChannelType.PublicThread, Date.now() - 2200)).toEqual([]);
      expect(lookup.mock.calls[0]?.[0].interaction?.signal.aborted).toBe(true);
      late.resolve({ items: [], groups: [], next: null });
      await Bun.sleep(0);
      expect(replies - before).toBe(2);
    } finally { lookup.mockRestore(); }
  } finally {
    await f.close();
  }
});
