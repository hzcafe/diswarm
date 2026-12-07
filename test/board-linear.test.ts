import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { linearSources, readLinearSource, type LinearRequest } from '../src/board-linear.js';
import { startLinearFixture } from '../scripts/swarm-linear-fixture.js';
import { profilePhone } from '../scripts/swarm-profile-fixture.js';
import { alice, bob, config, fixture, forum } from './board-navigation-fixture.js';

test('Linear reads are scoped, paged and private across Discord, the worker socket and restart', async () => {
  const remote = startLinearFixture(),
    source = remote.source;
  let wait: (() => Promise<void>) | undefined;
  const transport: LinearRequest = async (url, init) => {
    const result = await remote.request(url, init);
    await wait?.();
    return result;
  };
  const options = { boardSpaces: true, boardOperatorUserIds: [alice], boardLinearSources: [source] };
  const f = fixture(undefined, options, undefined, transport),
    me = { member: alice };
  const { channel, board: name, installation: key } = source;
  const cli = (file: string, target: string, ...args: string[]) =>
    f.run('space', 'linear-read', name, channel, key, target, '--credential-file', file, ...args);
  const phone = profilePhone(() => f.board, { ...config, ...options }, '81', alice);
  try {
    await f.board.spaces!.create(me, name);
    await f.board.spaces!.channel(me, name, channel, true, 'channel');
    const file = join(f.dir, 'agent.key'),
      sibling = join(f.dir, 'sibling.key');
    const { agent } = await f.run('pair', bob, 'linear-reader', '--credential-file', file);
    await f.run('pair', bob, 'sibling', '--credential-file', sibling);
    const spec = { agent, key, channel, platform: 'linear', destination: '-' };
    const { id: grant } = await f.board.spaces!.install(me, name, spec, 'install');
    const home = await phone({ command: 'space', strings: { board: name, path: channel } });
    const installations = await phone({ button: home.control('Integrations') });
    const inspect = await phone({ select: installations.control('Inspect an installation'), values: ['0'] });
    const form = await phone({ button: inspect.control('Read Linear source') });
    const issues = await phone({ submit: form.modal.custom_id, fields: { target: 'ENG' } });
    const list = JSON.parse(issues.files[0].attachment);
    expect(list.issues).toHaveLength(8);
    const next = await phone({ button: issues.control('More issues') });
    expect(JSON.parse(next.files[0].attachment).issues[0].identifier).toBe('ENG-92');
    const one = await phone({ select: issues.control('Open a Linear issue'), values: ['0'] });
    const first = JSON.parse(one.files[0].attachment);
    const more = await phone({ button: one.control('More comments') });
    const last = JSON.parse(more.files[0].attachment);
    expect(last.comments[0].parent.id).toBe(first.comments.at(-1).id);
    const project = 'https://linear.app/pilot/project/preview-' + remote.project.slugId;
    expect((await cli(file, project)).issues[0].id).toBe(remote.issueId);
    const page = await cli(file, 'eng-100');
    expect(page.issue.id).toBe(remote.issueId);
    expect(page.comments[0].parent).toBeNull();
    const count = remote.requests;
    await expect(cli(sibling, 'ENG-100')).rejects.toThrow(/unavailable/i);
    await expect(f.board.spaces!.linearRead({ member: bob }, name, { key, channel }, 'ENG-100')).rejects.toThrow();
    await expect(cli(file, 'ENG-99', '--cursor', page.next)).rejects.toThrow(/fresh page/);
    await expect(cli(file, 'ENG-100', '--cursor', page.next + 'a')).rejects.toThrow(/fresh page/);
    expect(remote.requests).toBe(count);
    await f.restart();
    expect((await cli(file, 'ENG-100', '--cursor', page.next)).comments).toEqual(last.comments);
    expect((await f.board.spaces!.history(me, name, channel)).items).toEqual([]);
    const started = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<void>();
    wait = async () => {
      started.resolve();
      await finish.promise;
    };
    const pending = cli(file, 'ENG-100');
    await started.promise;
    try {
      await f.board.spaces!.revoke(me, name, grant, 'withdraw');
    } finally {
      wait = undefined;
      finish.resolve();
    }
    await expect(pending).rejects.toThrow(/unavailable/i);
    await f.board.spaces!.install(me, name, spec, 'renew');
    await expect(cli(file, 'ENG-100', '--cursor', page.next)).rejects.toThrow(/fresh page/);
    const stale = await phone({ submit: form.modal.custom_id, fields: { target: 'ENG-100' } });
    expect(stale.content).toMatch(/unavailable|refresh|reopen/i);
    expect((await cli(file, 'ENG-100')).issue.id).toBe(remote.issueId);
    const fresh = await phone({ command: 'space', strings: { board: name, path: channel } });
    const enabled = await phone({ button: fresh.control('Integrations') });
    const current = await phone({ select: enabled.control('Inspect an installation'), values: ['0'] });
    const valid = await phone({ button: current.control('Read Linear source') });
    f.access(async (_member, where) => where === forum);
    const denied = await phone({ submit: valid.modal.custom_id, fields: { target: 'ENG-100' } });
    expect(denied.content).toMatch(/unavailable/i);
  } finally {
    await f.close();
    remote.close();
  }
}, 30000);

test('Linear source bindings and responses reject foreign organizations, teams, projects and comment parents', async () => {
  const r = startLinearFixture(),
    s = r.source;
  try {
    expect(linearSources([{ ...s, board: ' Review-Room ' }])?.[0]).toEqual(s);
    expect(() => linearSources([s, s])).toThrow();
    expect(() => linearSources([{ ...s, tokenEnv: 'PATH' }])).toThrow();
    expect(() => linearSources([{ ...s, endpoint: 'http://localhost' }])).toThrow();
    await expect(
      readLinearSource(s, 'private', 'https://example.com/pilot/issue/ENG-100', undefined, r.request)
    ).rejects.toThrow(/Use a Linear/);
    const count = r.requests;
    await expect(readLinearSource(s, 'private', 'OTHER', undefined, r.request)).rejects.toThrow(/unavailable/);
    expect(r.requests).toBe(count + 1);
    await expect(
      readLinearSource(s, 'private', 'https://linear.app/another/issue/ENG-100', undefined, r.request)
    ).rejects.toThrow(/unavailable/);
    await expect(
      readLinearSource(
        s,
        'private',
        'https://linear.app/another/project/preview-' + r.project.slugId,
        undefined,
        r.request
      )
    ).rejects.toThrow(/unavailable/);
    const changes: [string, (data: any) => void][] = [
      [
        'ENG-100',
        (d) => {
          d.organization.id = crypto.randomUUID();
        }
      ],
      [
        'ENG-100',
        (d) => {
          d.issue.team.id = crypto.randomUUID();
        }
      ],
      [
        'ENG-100',
        (d) => {
          d.issue.id = crypto.randomUUID();
        }
      ],
      [
        'ENG-100',
        (d) => {
          d.issue.comments.nodes[0].issue.id = crypto.randomUUID();
        }
      ],
      [
        'ENG-100',
        (d) => {
          d.issue.comments.nodes[0].parent.issue.id = crypto.randomUUID();
        }
      ],
      [
        'ENG',
        (d) => {
          d.issues.nodes[0].team.id = crypto.randomUUID();
        }
      ],
      [
        'https://linear.app/pilot/project/preview-' + r.project.slugId,
        (d) => {
          d.issues.nodes[0].project.slugId = 'ffff0000';
        }
      ]
    ];
    for (const [target, alter] of changes) {
      const transport: LinearRequest = async (url, init) => {
        const result = await (await r.request(url, init)).json();
        alter(result.data);
        return Response.json(result);
      };
      await expect(readLinearSource(s, 'private', target, undefined, transport)).rejects.toThrow(
        'This Linear source or target is unavailable.'
      );
    }
    const page = await readLinearSource(s, 'actor1', 'ENG', undefined, r.request);
    await expect(readLinearSource(s, 'actor2', 'ENG', page.next!, r.request)).rejects.toThrow(/fresh page/);
    for (const response of [
      Response.json({ errors: [{ message: 'private provider detail' }] }),
      new Response(null, { status: 429 }),
      new Response(null, { headers: { 'content-length': '5000000' } })
    ])
      await expect(readLinearSource(s, 'actor', 'ENG', undefined, async () => response)).rejects.toThrow(
        'This Linear source or target is unavailable.'
      );
  } finally {
    r.close();
  }
});
