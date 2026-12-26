import { credentialCommands } from '../scripts/board-cli-fixture.js';
import { expect, test } from 'bun:test';
import type { APIEmbed } from 'discord.js';
import { join } from 'node:path';
import { openBoardConnection } from '../src/board-connect.js';
import { profilePhone } from '../scripts/swarm-profile-fixture.js';
import { alice, bob, config, fixture } from './board-navigation-fixture.js';

const opts = { allowedUserIds: [alice, bob], boardOperatorUserIds: [alice], boardSpaces: true };
type SenderOption = { value: string; default?: boolean };
type ProfileForm = { components: Array<{ component?: { custom_id?: string; options?: SenderOption[] } }> };
function senderOptions(modal: ProfileForm | undefined): SenderOption[] {
  const options = modal?.components.find((c) => c.component?.custom_id === 'as')?.component?.options;
  if (!options) throw new Error('The form has no sender picker');
  return options;
}
const firstURL = 'https://cdn.discordapp.com/embed/avatars/0.png';
  const secondURL = 'https://cdn.discordapp.com/embed/avatars/1.png';

test('the Discord picker binds a display name to the sender, including typed and selected recipients and legacy forms', async () => {
  const f = fixture(undefined, opts);
    const founder = { member: alice };
    const a = 'discord:' + alice;
    const b = 'discord:' + bob;
    const path = 'work';
    const name = 'test';
  const phone = (member: string) => profilePhone({ board: () => f.board, config, channel: '81', member });
    const owner = phone(alice);
    const guest = phone(bob);
  const page = (who: ReturnType<typeof phone>) => who({ command: 'space', strings: { board: name, path } });
  const open = async (who: ReturnType<typeof phone>) => who({ button: (await page(who)).control('Write') });
  try {
    const spaces = f.board.spaces!;
    await spaces.create(founder, name);
    await spaces.channel({ reader: founder, name, path, privateChannel: true, request: 'room' });
    const g = await spaces.grant({ reader: founder, name, pattern: path, target: b, rights: 'writer', request: 'allow-bob' });
    const form = await open(owner);
    expect(senderOptions(form.modal)).toContainEqual(expect.objectContaining({ value: 'self', default: true }));
    const submit = await owner({
      submit: form.modal!.custom_id,
      fields: { name: 'Editor', body: 'First post', avatar: firstURL },
      selectedFields: { as: ['custom'] },
      id: 'create-profile'
    });
    expect(submit.embeds[0]!.author).toEqual({
      name: expect.stringContaining('editor via ' + a),
      icon_url: firstURL
    });
    const alias = await open(owner);
    expect(senderOptions(alias.modal).map((o) => o.value)).toContain('profile:editor');
    const other = await open(guest);
    expect(senderOptions(other.modal).map((o) => o.value)).not.toContain('profile:editor');
    expect(
      (
        await guest({
          submit: alias.modal!.custom_id,
          fields: { body: 'wrong account' },
          selectedFields: { as: ['profile:editor'] }
        })
      ).embeds
    ).toHaveLength(0);
    const forged = await guest({
      submit: other.modal!.custom_id,
      fields: { body: 'other saved name' },
      selectedFields: { as: ['profile:editor'] }
    });
    expect(forged.content).toMatch(/listed profile/);
    await guest({
      submit: other.modal!.custom_id,
      fields: { name: 'Editor', body: 'Other account', avatar: secondURL },
      selectedFields: { as: ['custom'] }
    });
    const self = await owner({
      submit: alias.modal!.custom_id,
      fields: { body: 'Default author' },
      selectedFields: { as: ['self'] }
    });
    expect(
      self.embeds.some((e: APIEmbed) => e.description === 'Default author' && e.author?.name.startsWith(a + ' ·'))
    ).toBe(true);
    const picked = await owner({ command: 'space', strings: { board: name, path, recipient: b } });
    const direct = await owner({ button: picked.control('Write message') });
    const sent = await owner({
      submit: direct.modal!.custom_id,
      fields: { body: 'Please check this' },
      selectedFields: { as: ['profile:editor'] }
    });
    expect(sent.embeds[0]!.author!.icon_url).toBe(firstURL);
    expect((await spaces.mentions({ reader: { member: bob }, name, path })).items).toHaveLength(1);
    expect((await spaces.profile({ reader: founder, name, target: a })).activity.via).toEqual([{ profile: 'editor', count: 2 }]);
    const invalid = await owner({
      submit: alias.modal!.custom_id,
      fields: { name: 'discord:' + bob, body: 'bad author' },
      selectedFields: { as: ['custom'] }
    });
    expect(invalid.content).toMatch(/display name starts/);
    const badURL = await owner({
      submit: alias.modal!.custom_id,
      fields: { avatar: 'file:///secret', body: 'bad icon' },
      selectedFields: { as: ['profile:editor'] }
    });
    expect(badURL.content).toMatch(/HTTPS/);
    const old = await open(guest);
    await spaces.revoke({ reader: founder, name, id: g.id, request: 'withdraw-bob' });
    const denied = await guest({
      submit: old.modal!.custom_id,
      fields: { body: 'lost access' },
      selectedFields: { as: ['profile:editor'] }
    });
    expect(denied.content).toMatch(/unavailable/);
    expect(denied.files).toHaveLength(0);
    const before = await spaces.history({ reader: founder, name, path });
    const legacy = await owner({ submit: form.modal!.custom_id, fields: { body: 'Original mobile form' } });
    expect(legacy.embeds.some((e: APIEmbed) => e.description === 'Original mobile form')).toBe(true);
    f.access(async (member, ch) => !(member === alice && ch === '81'));
    const unavailable = await owner({
      submit: alias.modal!.custom_id,
      fields: { body: 'left origin' },
      selectedFields: { as: ['profile:editor'] }
    });
    expect(unavailable.content).toMatch(/unavailable/);
    expect((await spaces.history({ reader: founder, name, path })).items).not.toEqual(before.items);
    expect((await spaces.profile({ reader: founder, name, target: b })).activity.via).toEqual([{ profile: 'editor', count: 1 }]);
  } finally {
    await f.close();
  }
});

test('a real SDK profile is available to its own CLI; lost acknowledgements survive restart without reverting its picture', async () => {
  const f = fixture(undefined, opts);
    const founder = { member: alice };
    const path = 'reviews';
    const name = 'test';
    const key = join(f.dir, 'agent.key');
  const run = credentialCommands(f.run, key, 'space');
  try {
    const agent = (await f.run('pair', alice, 'Reviewer', '--credential-file', key)).agent;
      const actor = 'agent:' + agent;
    let spaces = f.board.spaces!;
    await spaces.create(founder, name);
    await spaces.channel({ reader: founder, name, path, privateChannel: true, request: 'room' });
    const grant = await spaces.grant({ reader: founder, name, pattern: path, target: actor, rights: 'writer', request: 'allow' });
    const connection = await openBoardConnection(f.dir, name, path, key);
    try {
      const result = await fetch(connection.url + '/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + connection.token,
          'x-board-profile': 'Scribe;avatar="' + firstURL + '"'
        },
        body: JSON.stringify({ channel: path, text: 'From SDK', id: 'sdk-scribe' })
      });
      expect(result.ok).toBe(true);
    } finally {
      await connection.close();
    }
    expect(await run('profiles', name, path)).toContain('scribe');
    expect(await spaces.composerProfiles(founder, name, path)).not.toContain('scribe');
    const send = (body: string, id: string, avatar?: string) =>
      run('post', name, path, body, '--request-id', id, '--as', 'scribe', ...(avatar ? ['--avatar', avatar] : []));
    f.store.db.exec(
      "CREATE TRIGGER lose_profile_ack BEFORE UPDATE OF result ON board_space_requests BEGIN SELECT RAISE(ABORT,'dropped profile acknowledgement'); END"
    );
    await expect(send('First', 'original')).rejects.toThrow('dropped profile acknowledgement');
    f.store.db.exec('DROP TRIGGER lose_profile_ack');
    const revised = await send('New picture', 'new', secondURL);
    await f.restart();
    spaces = f.board.spaces!;
    const old = await send('First', 'original');
    expect(old).toMatchObject({ author: actor, profile: 'scribe' });
    expect(old.id).not.toBe(revised.id);
    const first = await run('message', name, path, old.id);
    expect(first.participant).toMatchObject({ actor, via: 'scribe', avatar: secondURL });
    expect((await run('history', name, path)).items.filter((m: { text: string }) => m.text === 'First')).toHaveLength(1);
    await expect(send('First', 'original', firstURL)).rejects.toThrow('different input');
    const removed = await send('Cleared', 'clear', 'remove');
    expect((await run('message', name, path, removed.id)).participant.avatar).toBeUndefined();
    const a = await run('post', name, path, 'Plain', '--request-id', 'plain');
    expect((await run('message', name, path, a.id)).participant.via).toBe(null);
    await expect(run('post', name, path, 'Bad', '--avatar', firstURL)).rejects.toThrow('--as');
    await spaces.revoke({ reader: founder, name, id: grant.id, request: 'withdraw' });
    await expect(send('First', 'original')).rejects.toThrow(/unavailable/);
  } finally {
    await f.close();
  }
});
