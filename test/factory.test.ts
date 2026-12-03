import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ChannelType } from 'discord.js';
import { fixture, config, forum, alice, bob } from './board-navigation-fixture.js';
import { Store } from '../src/store.js';
import { BoardService } from '../src/board-service.js';
import { DiscordAdapter } from '../src/discord.js';
import { factoryCommands } from '../src/discord-factory.js';
import { factoryConfig } from '../src/factory-config.js';
import { stageBoardTasks } from '../src/board-task-stage.js';
import { checkTaskCutover, activateTaskWriter } from '../src/board-task-cutover.js';
import { FixtureRepository, scriptedFactoryInteraction } from '../scripts/swarm-factory-fixture.js';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'dx-factory-'));
  const a = new FixtureRepository(root, 'alpha', 17, 33),
    b = new FixtureRepository(root, 'beta', 20, 42);
  const settings = {
    ...config,
    factory: { repositories: [a.config, b.config], port: 0 },
    boardOperatorUserIds: [alice]
  };
  const f = fixture(undefined, settings);
  const mobile = (
    channel: string,
    member: string,
    action: string,
    values: Record<string, string | number> = {},
    button?: string,
    request?: string
  ) => {
    const post = {
      id: channel,
      parentId: forum,
      isThread: () => true,
      name: 'Disposable task',
      parent: { type: ChannelType.GuildForum, guildId: config.guildId }
    };
    return scriptedFactoryInteraction(
      new DiscordAdapter(settings, f.store, f.board),
      config.guildId,
      post,
      member,
      action,
      values,
      button,
      request
    );
  };
  const approve = async (r: FixtureRepository, channel: string, action = 'onboard') => {
    const p = await mobile(channel, bob, action, { repository: r.config.repository });
    expect(p.controls).toHaveLength(0);
    const id = /Proposal `([0-9a-f-]+)`/.exec(p.content)?.[1];
    expect(id).toBeDefined();
    const preview = await mobile(channel, alice, 'review', { id: id! });
    expect(preview.content).toContain('installation ' + r.installation);
    const receipt = await mobile(channel, alice, '', {}, preview.controls[0]!.custom_id);
    expect(receipt.content).toContain('approved');
    return id!;
  };
  return {
    root,
    a,
    b,
    f,
    settings,
    mobile,
    approve,
    port: () => f.board.factoryPort!,
    close: async () => {
      await f.close();
      rmSync(root, { recursive: true, force: true });
    }
  };
}

test('Factory off leaves the session bridge alone and host registration normalizes stable repository identities', async () => {
  const f = fixture();
  try {
    expect(f.board.factory).toBeUndefined();
    expect(f.board.factoryPort).toBeUndefined();
    expect(f.store.db.query("SELECT 1 FROM sqlite_master WHERE name LIKE 'board_factory_%'").get()).toBeNull();
    expect(
      factoryCommands()
        .toJSON()
        .options!.map((x) => x.name)
    ).toEqual(['onboard', 'revoke', 'overview', 'status', 'review', 'item']);
    const reg = {
      repository: 'git@github.com:Sample/Work.git',
      repositoryId: 2,
      installationId: 3,
      webhookSecretFile: '/tmp/local'
    };
    expect(factoryConfig({ port: 0, repositories: [reg] }, forum, [alice])!.repositories[0]?.repository).toBe(
      'sample/work'
    );
    expect(() => factoryConfig({ port: 0, repositories: [reg, reg] }, forum, [alice])).toThrow('unique');
    expect(() => factoryConfig({ port: 0, repositories: [reg] }, forum, [])).toThrow('operators');
  } finally {
    await f.close();
  }
});

for (const native of [false, true])
  test(
    'Factory reviewed mappings and signed event history survive ' +
      (native ? 'native cutover and seal' : 'source restart'),
    async () => {
      const s = setup(),
        { f, a, b, mobile, approve, port } = s;
      try {
        expect((await mobile('81', bob, 'create', {}, undefined, '100')).content).toBe('Accepted');
        expect((await mobile('82', bob, 'create', {}, undefined, '101')).content).toBe('Accepted');
        const request = randomUUID();
        const proposed = await Promise.all(
          [1, 2].map(() => mobile('81', bob, 'onboard', { repository: a.config.repository }, undefined, request))
        );
        expect(proposed[0]).toEqual(proposed[1]);
        const id = /Proposal `([0-9a-f-]+)`/.exec(proposed[0]!.content)![1]!;
        const competing = await mobile('81', bob, 'onboard', { repository: a.config.repository });
        const otherId = /Proposal `([0-9a-f-]+)`/.exec(competing.content)![1]!;
        let ticket: string | undefined;
        if (native) {
          for (const entry of f.store.outgoing()) f.store.delivered(entry, '102');
          await f.run('drain');
          const stage = await stageBoardTasks(f.dir, forum, join(s.root, 'stage'), 'live');
          ticket = (await checkTaskCutover(f.dir, forum, stage.directory, 0)).handoff!.ticket;
          expect((await mobile('81', alice, '', {}, 'dx:factory:accept:' + id)).content).toContain('parked');
          await activateTaskWriter(f.dir, forum, stage.directory, ticket);
        }
        await f.restart();
        expect((await mobile('81', bob, '', {}, 'dx:factory:accept:' + id)).content).toContain('unavailable');
        expect((await mobile('82', alice, 'review', { id })).content).toContain('unavailable');
        f.access(async (member, post) => !(member === bob && post === '81'));
        expect((await mobile('81', alice, '', {}, 'dx:factory:accept:' + id)).content).toContain('unavailable');
        f.access(async () => true);
        const status = await mobile('81', alice, 'status');
        const open = status.controls.find((x) => x.custom_id.endsWith(id))!;
        const preview = await mobile('81', alice, '', {}, open.custom_id);
        const control = preview.controls[0]!.custom_id;
        const approved = await mobile('81', alice, '', {}, control);
        expect(approved.content).toContain('approved');
        expect(await mobile('81', alice, '', {}, control)).toEqual(approved);
        expect((await mobile('81', alice, '', {}, 'dx:factory:accept:' + otherId)).content).toContain('changed');
        expect((await mobile('81', alice, '', {}, 'dx:factory:decline:' + otherId)).content).toContain('declined');
        expect((await mobile('81', bob, 'onboard', { repository: a.config.repository })).content).toContain(
          'already has'
        );
        await approve(b, '82');
        const tick = Math.floor(Date.now() / 1000) * 1000 + 1000,
          issue = a.item(4, tick),
          pr = b.item(4, tick, 'pull_request');
        const deliver = randomUUID();
        expect(await a.send(port(), 'issues', issue, deliver)).toBe(204);
        await f.restart();
        expect(await a.send(port(), 'issues', issue, deliver)).toBe(204);
        const alias = randomUUID();
        expect(await a.send(port(), 'issues', issue, alias)).toBe(204);
        const update = {
          ...issue,
          action: 'closed',
          issue: {
            ...(issue.issue as object),
            state: 'closed',
            title: 'Updated title',
            updated_at: new Date(tick + 2500).toISOString()
          }
        };
        expect(await a.send(port(), 'issues', update, deliver)).toBe(409);
        expect(await a.send(port(), 'issues', update, alias)).toBe(409);
        expect(await a.send(port(), 'issues', update)).toBe(204);
        expect(await a.send(port(), 'issues', { ...issue, action: 'edited' })).toBe(204);
        expect(await a.send(port(), 'issues', a.item(9, tick - 86400000))).toBe(204);
        expect(await b.send(port(), 'pull_request', pr)).toBe(204);
        const fork = b.item(6, tick, 'pull_request');
        (fork.pull_request as any).head.repo = a.identity();
        expect(await b.send(port(), 'pull_request', fork)).toBe(204);
        const read = await mobile('81', bob, 'item', { repository: a.config.repository, number: 4 });
        expect(read.content).toContain('Updated title');
        expect(read.content).toContain('closed · author fixture-author');
        expect(read.content).toContain('GitHub user 379');
        expect((await mobile('81', alice, 'status')).content).toContain('3 events on 1 item');
        expect(
          (await mobile('82', bob, 'item', { repository: b.config.repository, number: 4 })).content
        ).toContain(b.head);
        for (const [channel, repo, n] of [
          ['81', b, 4],
          ['82', a, 4],
          ['82', b, 6],
          ['81', a, 9]
        ] as const)
          expect(
            (await mobile(channel, bob, 'item', { repository: repo.config.repository, number: n })).content
          ).toContain('unavailable');
        f.access(async (member) => member !== alice);
        expect((await mobile('81', bob, 'status')).content).toContain('inactive');
        expect(
          (await mobile('81', bob, 'item', { repository: a.config.repository, number: 4 })).content
        ).toContain('unavailable');
        f.access(async () => true);
        await approve(a, '81', 'revoke');
        expect((await mobile('81', alice, 'status')).content).toContain('withdrawn');
        await approve(a, '82');
        expect(await a.send(port(), 'issues', issue, deliver)).toBe(204);
        expect(
          (await mobile('82', alice, 'item', { repository: a.config.repository, number: 4 })).content
        ).toContain('unavailable');
        expect(f.store.db.query('SELECT count(*) n FROM inputs').get()).toEqual({ n: 0 });
        if (ticket) {
          const head = await f.run('seal-native', ticket);
          expect(await a.send(port(), 'issues', a.item(12, tick + 4500))).toBe(503);
          const binary = (process.env.DISWARM_ACCEPTANCE_BINARY ?? process.env.DISCORDEX_ACCEPTANCE_BINARY);
          const cli = binary ? [binary] : [process.execPath, join(import.meta.dir, '../src/cli.ts')];
          const restored =
            await Bun.$`${cli} board recover-task-delta ${f.dir} ${head.stage} ${head.writer} ${join(s.root, 'restored')}`
              .quiet()
              .json();
          const store = new Store(join(restored.directory, 'discordex.sqlite'));
          const service = new BoardService(
            store,
            forum,
            () => {},
            { ...s.settings, projectRoots: [] },
            async () => true
          );
          try {
            service.listen(restored.directory);
            expect((await service.factory!.item(bob, '82', b.config.repository, 4)).item.head).toBe(b.head);
            await expect(service.factory!.item(bob, '81', a.config.repository, 4)).rejects.toThrow('unavailable');
            expect(await a.send(service.factoryPort!, 'issues', a.item(12, tick + 4500))).toBe(204);
            expect((await service.factory!.item(bob, '82', a.config.repository, 12)).actions).toHaveLength(1);
          } finally {
            await service.close();
            store.close();
          }
        }
      } finally {
        await s.close();
      }
    },
    30000
  );

test('signed installation and repository grants revoke independently, require reapproval and survive retries', async () => {
  const s = setup(),
    { f, a, b, approve, port, mobile } = s;
  try {
    f.root('First', '81');
    f.root('Second', '82');
    await approve(a, '81');
    await approve(b, '82');
    const time = Date.now() + 1000,
      issue = a.item(9, time);
    const raw = JSON.stringify(issue),
      url = 'http://127.0.0.1:' + port() + '/github';
    const send = (body: string, headers: Record<string, string>) =>
      fetch(url, { method: 'POST', body, headers }).then((r) => r.status);
    expect(await send(raw, b.headers('issues', raw))).toBe(403);
    expect(await send(raw + ' ', a.headers('issues', raw))).toBe(403);
    const old = a.headers('issues', raw);
    a.rotate();
    expect(await send(raw, old)).toBe(403);
    expect(await a.send(port(), 'issues', issue)).toBe(204);
    expect(await a.send(port(), 'installation', a.grant('suspend', time))).toBe(204);
    expect(await a.send(port(), 'installation_repositories', a.grant('removed', time + 1000))).toBe(204);
    expect(await a.send(port(), 'installation', a.grant('unsuspend', time + 2000))).toBe(204);
    expect((await mobile('81', alice, 'onboard', { repository: a.config.repository })).content).toContain(
      'withdrew'
    );
    expect((await mobile('82', alice, 'status')).content).toContain('active');
    expect(await a.send(port(), 'installation_repositories', a.grant('added', time - 2000))).toBe(204);
    a.config.webhookSecretFile = join(s.root, 'alpha-replacement.key');
    a.rotate();
    await f.restart();
    expect((await mobile('81', alice, 'onboard', { repository: a.config.repository })).content).toContain(
      'withdrew'
    );
    expect(await a.send(port(), 'installation_repositories', a.grant('added', time + 3000))).toBe(204);
    expect((await mobile('81', alice, 'status')).content).toContain('inactive');
    const pending = await mobile('81', bob, 'onboard', { repository: a.config.repository });
    const id = /Proposal `([0-9a-f-]+)`/.exec(pending.content)![1]!;
    await a.send(port(), 'installation', a.grant('suspend', time + 4000));
    await a.send(port(), 'installation', a.grant('unsuspend', time + 5000));
    expect((await mobile('81', alice, '', {}, 'dx:factory:accept:' + id)).content).toContain('changed');
    await approve(a, '81');
    expect((await mobile('81', bob, 'item', { repository: a.config.repository, number: 9 })).content).toContain(
      'unavailable'
    );
    expect(await a.send(port(), 'issues', a.item(10, time + 7000))).toBe(204);
    expect((await mobile('81', bob, 'item', { repository: a.config.repository, number: 10 })).content).toContain(
      'Aqua sky'
    );
  } finally {
    await s.close();
  }
}, 30000);

test('a provider withdrawal wins during an outstanding source permission check and a delayed withdrawal retires the old approval', async () => {
  const s = setup(),
    { a, f, approve, port, mobile } = s;
  try {
    f.root('Adopted', '81');
    await approve(a, '81');
    const checking = Promise.withResolvers<void>(),
      permission = Promise.withResolvers<boolean>();
    f.access(async () => {
      checking.resolve();
      return permission.promise;
    });
    const t = Date.now() + 2000,
      pending = a.send(port(), 'issues', a.item(31, t));
    await checking.promise;
    expect(await a.send(port(), 'installation', a.grant('suspend', t))).toBe(204);
    permission.resolve(true);
    expect(await pending).toBe(204);
    f.access(async () => true);
    expect(f.store.db.query('SELECT count(*) n FROM board_factory_items').get()).toEqual({ n: 0 });
    expect(await a.send(port(), 'installation', a.grant('unsuspend', t + 3000))).toBe(204);
    await approve(a, '81');
    expect(await a.send(port(), 'installation', a.grant('suspend', t + 1000))).toBe(204);
    expect((await mobile('81', bob, 'status')).content).toContain('inactive');
    await approve(a, '81');
    expect((await mobile('81', bob, 'status')).content).toContain('· active');
  } finally {
    await s.close();
  }
}, 10000);

test('Factory overview pages visible repositories, recent items and open PRs against an inclusive seven-day window', async () => {
  const s = setup(),
    { a, b, approve, f, mobile, port } = s;
  try {
    f.root('First', '81');
    f.root('Second', '82');
    await approve(a, '81');
    await approve(b, '82');
    const t = Date.now() + 2000;
    for (let n = 1; n <= 6; n++) expect(await a.send(port(), 'issues', a.item(n, t))).toBe(204);
    const open = b.item(1, t, 'pull_request');
    expect(await b.send(port(), 'pull_request', open)).toBe(204);
    const all = await mobile(forum, alice, 'overview');
    expect(all.content).toContain('2 repositories · 1 open PR');
    expect(all.content).toContain('7 deliveries · 7 active items');
    const page = await mobile(forum, alice, '', {}, all.controls.find((c) => c.label === 'Next')!.custom_id);
    expect(page.content).toContain('Recent work · page 2');
    expect(page.content).toContain(a.config.repository);
    f.access(async (member, channel) => !(member === bob && channel === '82'));
    const hidden = await mobile(forum, bob, '', {}, all.controls.find((c) => c.label === 'Open PRs')!.custom_id);
    expect(hidden.content).toContain('1 repository · 0 open PR');
    expect(hidden.content).not.toContain(b.config.repository);
    expect(hidden.content).toContain('6 deliveries · 6 active items');
    expect((await mobile(forum, bob, 'overview', { view: 'repositories' })).content).not.toContain('82>');
    const now = Date.now(),
      week = 7 * 86400000;
    f.store.db
      .query('UPDATE board_factory_deliveries SET at=? WHERE repo=? AND number<=3')
      .run(now - week - 1, a.id);
    f.store.db
      .query('UPDATE board_factory_deliveries SET at=? WHERE repo=? AND number IN (4,5)')
      .run(now - week, a.id);
    f.store.db.query('UPDATE board_factory_deliveries SET at=? WHERE repo=? AND number=6').run(now + 1, a.id);
    const { Factory } = await import('../src/factory.js');
    const fixed = new Factory(f.store.db, f.board, s.settings, () => now);
    const result = await fixed.overview(bob, forum, 'recent', 1);
    expect(result.counts).toEqual({ repositories: 1, openPulls: 0, events: 2, subjects: 2 });
    expect(result.rows.map((r) => r.number)).toEqual([4, 5]);
    expect((await fixed.view(bob, '81')).records[0]?.week).toEqual({ events: 2, subjects: 2 });
    const closed = {
      ...open,
      action: 'closed',
      pull_request: {
        ...(open.pull_request as object),
        state: 'closed',
        merged: true,
        updated_at: new Date(t + 1000).toISOString()
      }
    };
    expect(await b.send(port(), 'pull_request', closed)).toBe(204);
    await f.restart();
    expect((await mobile(forum, alice, 'overview', { view: 'open-pulls' })).content).toContain('0 open PR');
    f.access(
      async (member, channel) => !(member === alice && channel === '81') && !(member === bob && channel === '82')
    );
    expect((await mobile(forum, bob, 'overview')).content).toContain('0 repositories');
  } finally {
    await s.close();
  }
}, 15000);

test('shared installation events reach all affected registrations, including after a partial receipt and retry', async () => {
  const s = setup(),
    { a, f, approve, mobile, port } = s;
  try {
    const other = new FixtureRepository(s.root, 'another', 31, a.installation);
    const otherKey = other.config.webhookSecretFile;
    s.settings.factory.repositories[1] = other.config;
    await f.restart();
    f.root('First', '81');
    f.root('Other', '82');
    await approve(a, '81');
    await approve(other, '82');
    const now = Date.now(),
      suspend = a.grant('suspend', now),
      id = randomUUID();
    // The provider sends a single correctly signed App event for all repositories of the installation.
    // One registered secret is temporarily unavailable to the host.
    rmSync(otherKey);
    expect(await a.send(port(), 'installation', suspend, id)).toBe(503);
    expect((await mobile('81', alice, 'status')).content).toContain('inactive');
    const { copyFileSync } = await import('node:fs');
    copyFileSync(a.config.webhookSecretFile, otherKey);
    expect(await a.send(port(), 'installation', suspend, id)).toBe(204);
    expect((await mobile('82', alice, 'status')).content).toContain('inactive');
    expect(await a.send(port(), 'installation', a.grant('unsuspend', now + 1000))).toBe(204);
    await approve(a, '81');
    await approve(other, '82');
    expect(await a.send(port(), 'installation_repositories', a.grant('removed', now + 2000))).toBe(204);
    expect((await mobile('81', alice, 'status')).content).toContain('inactive');
    expect((await mobile('82', alice, 'status')).content).toContain('· active');
    const ambiguous = { ...a.grant('removed', now + 3000), repositories_removed: [] };
    expect(await a.send(port(), 'installation_repositories', ambiguous)).toBe(204);
    expect((await mobile('82', alice, 'status')).content).toContain('inactive');
  } finally {
    await s.close();
  }
}, 15000);

test('an occupied webhook port leaves the Board online and the receiver recovers without restarting the session bridge', async () => {
  const occupied = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const port = occupied.port!;
  const f = fixture(undefined, {
    factory: { port, repositories: [] },
    boardOperatorUserIds: [alice],
    allowedUserIds: [alice]
  });
  try {
    expect(f.board.factoryPort).toBeUndefined();
    expect(f.board.factory!.receiverOnline).toBe(false);
    const task = await f.run('create', 'Ordinary task while listener retries');
    expect((await f.run('show', task.id)).id).toBe(task.id);
    await occupied.stop(true);
    const end = Date.now() + 7000;
    while (!f.board.factoryPort && Date.now() < end) await Bun.sleep(50);
    expect(f.board.factoryPort).toBe(port);
    const r = await fetch('http://127.0.0.1:' + f.board.factoryPort + '/github');
    expect(r.status).toBe(405);
    expect(f.board.factory!.receiverOnline).toBe(true);
  } finally {
    await occupied.stop(true);
    await f.close();
  }
}, 10000);

test('a PR history retains the head attested by each signed change across a late callback and restart', async () => {
  const s = setup(),
    { a, f, approve, port } = s;
  try {
    f.root('PR work', '81');
    await approve(a, '81');
    const time = Date.now() + 2000,
      item = a.item(5, time, 'pull_request');
    const original = item.pull_request as { head: { sha: string; repo: unknown }; updated_at: string };
    const { execFileSync } = await import('node:child_process');
    const next = execFileSync('git', [
      '-C',
      a.directory,
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@localhost',
      '-c',
      'commit.gpgSign=false',
      'commit',
      '--allow-empty',
      '-qm',
      'Second fixture revision'
    ]);
    expect(next.byteLength).toBe(0);
    const head = execFileSync('git', ['-C', a.directory, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const updated = {
      ...item,
      action: 'synchronize',
      before: a.head,
      after: head,
      pull_request: {
        ...original,
        head: { ...original.head, sha: head },
        updated_at: new Date(time + 1200).toISOString()
      }
    };
    expect(await a.send(port(), 'pull_request', item)).toBe(204);
    expect(await a.send(port(), 'pull_request', updated)).toBe(204);
    expect(await a.send(port(), 'pull_request', { ...item, action: 'edited' })).toBe(204);
    await f.restart();
    const history = await f.board.factory!.item(alice, '81', a.config.repository, 5);
    expect(history.item.head).toBe(head);
    expect(history.actions.map((e) => [e.action, e.head])).toEqual([
      ['synchronize', head],
      ['edited', a.head],
      ['opened', a.head]
    ]);
  } finally {
    await s.close();
  }
}, 10000);
