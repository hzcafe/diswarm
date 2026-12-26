import { credentialCommands } from '../scripts/board-cli-fixture.js';
import { expect, test } from 'bun:test';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { agentCredential, boardSocketRequest } from '../src/board-service.js';
import { openBoardConnection } from '../src/board-connect.js';
import { profilePhone, rosterProfile } from '../scripts/swarm-profile-fixture.js';
import { alice, bob, config, fixture, forum } from './board-navigation-fixture.js';

test('worker pictures survive restart, original upload retries and concurrent edits on mobile', async () => {
  const mod = '333333333333333333';
  const f = fixture(undefined, { allowedUserIds: [alice, bob, mod], boardOperatorUserIds: [mod] });
  const key = join(f.dir, 'worker.key');
    const path = join(f.dir, 'upload');
  const worker = credentialCommands(f.run, key);
  const phone = (member: string) =>
    profilePhone({
      board: () => f.board,
      config,
      channel: forum,
      member,
      fetchPicture: async () => await readFile(path),
    });
  const owner = phone(alice);
    const guest = phone(bob);
    const operator = phone(mod);
  const image = sharp({ create: { width: 10, height: 12, channels: 3, background: '#235787' } });
  try {
    const { agent } = await worker('pair', alice, 'Worker');
      const actor = 'agent:' + agent;
    const open = (who: ReturnType<typeof phone>, id = actor) =>
      who({ command: 'directory', strings: { profile: id } });
    const task = f.root('Track a real contribution', '81');
    f.post(task.id, { text: 'Saw this' }, actor);
    f.board.act(task.owner, 'assign', { action: 'assign', id: task.id, assignee: actor });
    const first = await open(guest);
    expect(first.embeds[0]!.thumbnail!.url).toBe('attachment://picture.png');
    const pattern = first.files[0]!.attachment;
    expect((await sharp(pattern).metadata()).width).toBe(56);
    expect(first.controls.some((b: { label?: string }) => b.label === 'Change picture')).toBe(false);
    expect(
      (await open(guest, 'discord:' + bob)).controls.some((b: { label?: string }) => b.label === 'Change picture')
    ).toBe(true);
    const admin = await open(operator);
    expect(admin.controls.some((b: { label?: string }) => b.label === 'Change picture')).toBe(true);
    const unused = await owner({ button: (await open(owner)).control('Change picture') });
    for (const format of ['jpeg', 'gif', 'webp', 'png'] as const) {
      const bytes = await image.clone().toFormat(format).toBuffer();
      await writeFile(path, bytes);
      await worker('picture', 'set', '--file', path, '--request-id', 'set-' + format);
      const card = await open(guest);
      expect(card.embeds[0]!.thumbnail!.url).toBe('attachment://picture.' + format);
      expect(card.files[0]!.attachment.equals(bytes)).toBe(true);
    }
    const stale = await owner({ submit: unused.modal!.custom_id, fields: { pattern: 'remove' } });
    expect(stale.content).toContain('changed');
    const pic = await worker('participant', task.id, 'me');
    const response = await boardSocketRequest(f.dir, await agentCredential(key, false), {
      args: ['participant-picture', task.id, 'me'],
      profile: 'test',
      request: 'get-picture'
    });
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(Buffer.from(await response.arrayBuffer()).equals(await readFile(path))).toBe(true);
    const out = join(f.dir, 'download.png');
    const receipt = await worker('participant-picture', task.id, 'me', '--output', out);
    expect(receipt.sha256).toBe(pic.picture.sha256);
    expect((await stat(out)).mode & 0o777).toBe(0o600);
    expect((await readFile(out)).equals(await readFile(path))).toBe(true);
    const fresh = await operator({ button: (await open(operator)).control('Change picture') });
    const result = await operator({ submit: fresh.modal!.custom_id, fields: { pattern: '4294967295' } });
    expect(result.files[0]!.attachment.equals(pattern)).toBe(false);
    await f.restart();
    await worker('picture', 'set', '--file', path, '--request-id', 'set-png');
    const old = await worker('participant', task.id, 'me');
    expect(old.picture).toMatchObject({ source: 'pattern', seed: 4294967295, sha256: null });
    expect(old.activity).toEqual(pic.activity);
    const current = await open(owner);
      const modal = await owner({ button: current.control('Change picture') });
    const restored = await owner({
      submit: modal.modal!.custom_id,
      upload: {
        name: 'custom',
        url: 'https://cdn.discordapp.com/test',
        size: (await stat(path)).size,
        contentType: 'image/png'
      }
    });
    expect(restored.files[0]!.attachment.equals(await readFile(path))).toBe(true);
    for (const invalid of [
      Buffer.from('<svg/>'),
      Buffer.from('89504e470d0a1a0a', 'hex'),
      Buffer.alloc(256 * 1024 + 1)
    ]) {
      await writeFile(path, invalid);
      await expect(worker('picture', 'set', '--file', path)).rejects.toThrow(/picture/i);
    }
    await expect(worker('picture', 'pattern', '4294967296')).rejects.toThrow(/pattern/);
    expect((await worker('participant', task.id, 'me')).picture.sha256).toBe(pic.picture.sha256);
    await worker('picture', 'remove');
    expect((await worker('participant', task.id, 'me')).picture).toMatchObject({
      source: 'pattern',
      seed: 4294967295
    });
  } finally {
    await f.close();
  }
});

test('withdrawing the originating channel blocks a pending upload, cached picture controls, CLI downloads and SDK marks', async () => {
  const f = fixture(undefined, {
    boardSpaces: true,
    allowedUserIds: [alice, bob],
    boardOperatorUserIds: [alice]
  });
  const key = join(f.dir, 'worker.key');
    const founder = { member: alice };
    const space = 'artwork';
    const path = 'portraits';
  const worker = credentialCommands(f.run, key);
  try {
    const { agent } = await worker('pair', bob, 'Artist');
      const actor = 'agent:' + agent;
    const spaces = f.board.spaces!;
    await spaces.create(founder, space);
    await spaces.channel({ reader: founder, name: space, path, privateChannel: true, request: 'create' });
    const workerGrant = await spaces.grant({ reader: founder, name: space, pattern: path, target: actor, rights: 'writer', request: 'worker' });
    const memberGrant = await spaces.grant({ reader: founder, name: space, pattern: path, target: 'discord:' + bob, rights: 'reader', request: 'owner' });
    const first = await worker('space', 'post', space, path, 'Contribution');
    const origin = await openBoardConnection(f.dir, space, path, key);
    try {
      const send = await fetch(origin.url + '/messages', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + origin.token,
          'content-type': 'application/json',
          'x-board-profile': 'Artist'
        },
        body: JSON.stringify({ channel: path, text: 'Signed work', id: 'signature' })
      });
      expect(send.ok).toBe(true);
    } finally {
      await origin.close();
    }
    const before = await worker('space', 'message', space, path, first.id);
    expect(before.participant).toMatchObject({ actor, picture: { source: 'pattern', revision: 0 } });
    const member = profilePhone({ board: () => f.board, config, channel: '81', member: bob });
    const lane = () => member({ command: 'space', strings: { board: space, path } });
    const page = await worker('space', 'history', space, path);
    const attributed = page.items.find((m: { text: string }) => m.text === 'Signed work');
    expect(attributed.author).toBe(actor + ' via artist');
    expect(attributed.participant.actor).toBe(actor);
    const original = await lane();
    expect(original.files).toHaveLength(1);
    expect(original.embeds.map((e: { author?: { name?: string } }) => e.author?.name)).toContainEqual(
      expect.stringContaining('artist via ' + actor)
    );
    const file = join(f.dir, 'channel.png');
      const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'teal' } })
        .png()
        .toBuffer();
    await writeFile(file, bytes);
    await worker('picture', 'set', '--file', file);
    const changed = await lane();
    expect(changed.files).toHaveLength(1);
    expect(changed.files[0]!.attachment.equals(bytes)).toBe(true);
    const detail = await member({ select: changed.control('Open a message'), values: ['0'] });
    expect(detail.files[0]!.attachment.equals(bytes)).toBe(true);
    expect(detail.embeds[0]!.author!.icon_url).toBe('attachment://' + detail.files[0]!.name);
    const latest = await worker('space', 'message', space, path, first.id);
    expect(latest.id).toBe(first.id);
    expect(latest.author).toBe(before.author);
    expect(latest.participant.picture.revision).toBe(1);
    const guest = profilePhone({
      board: () => f.board,
      config,
      channel: '81',
      member: bob,
      fetchPicture: async () => {
        await spaces.revoke({ reader: founder, name: space, id: memberGrant.id, request: 'withdraw-owner' });
        return sharp({ create: { width: 3, height: 3, channels: 3, background: 'red' } })
          .png()
          .toBuffer();
      },
    });
    const card = await rosterProfile(guest, space, path, actor);
      const modal = await guest({ button: card.control('Change picture') });
    const rejected = await guest({
      submit: modal.modal!.custom_id,
      upload: { name: 'pilot', size: 30, url: 'https://cdn.discordapp.com/test', contentType: 'image/png' }
    });
    expect(rejected.content).toMatch(/unavailable/i);
    expect(rejected.files).toHaveLength(0);
    expect((await guest({ button: card.control('Refresh') })).files).toHaveLength(0);
    expect((await worker('space', 'profile', space, 'me')).picture.revision).toBe(1);
    const connection = await openBoardConnection(f.dir, space, path, key);
    try {
      const mark = () =>
        fetch(connection.url + '/avatars/codex', {
          headers: { authorization: 'Bearer ' + connection.token }
        });
      const api = await fetch(connection.url + '/openapi.json', {
        headers: { authorization: 'Bearer ' + connection.token }
      });
      expect((await api.json()).paths['/avatars/{name}']?.get).toBeDefined();
      const res = await mark();
      expect(res.ok).toBe(true);
      expect(await res.text()).toContain('<svg');
      await spaces.revoke({ reader: founder, name: space, id: workerGrant.id, request: 'withdraw-worker' });
      expect((await mark()).ok).toBe(false);
      const target = join(f.dir, 'hidden.png');
      await expect(worker('space', 'picture', space, 'me', '--output', target)).rejects.toThrow();
      expect(await Bun.file(target).exists()).toBe(false);
    } finally {
      await connection.close();
    }
  } finally {
    await f.close();
  }
});
