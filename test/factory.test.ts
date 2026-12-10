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
import { ReplyProviderFixture } from '../scripts/swarm-reply-provider.js';

function setup(withReplies=false) {
  const root = mkdtempSync(join(tmpdir(), 'dx-factory-'));
  const a = new FixtureRepository(root, 'alpha', 17, 33),
    b = new FixtureRepository(root, 'beta', 20, 42);
  const settings = {
    ...config,
    factory: { repositories: [a.config, b.config], port: 0 },
    boardOperatorUserIds: [alice]
  };
  const provider=withReplies?new ReplyProviderFixture(root,[a,b]):undefined;
  const f = fixture(undefined, settings,provider);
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
    provider,
    approve,
    port: () => f.board.factoryPort!,
    close: async () => {
      await f.close();
      rmSync(root, { recursive: true, force: true });
    }
  };
}

test('signed workflow runs follow the imported PR revision and preserve delivery, workflow and audience boundaries', async () => {
  const s = setup(),
    { a, b, f, approve, mobile, port } = s;
  try {
    await mobile('81', bob, 'create', {}, undefined, '100');
    await mobile('82', bob, 'create', {}, undefined, '101');
    await approve(a, '81');
    await approve(b, '82');
    const now = Math.floor(Date.now() / 1000) * 1000 + 1000;
    const ci = async (number: number, page = 1) =>
      (await mobile('81', bob, 'item', { repository: a.config.repository, number, view: 'ci', page }))
        .content;
    const send = (run: ReturnType<typeof a.workflow>, id?: string) => a.send(port(), 'workflow_run', run, id);
    const failed = a.workflow([7, 8, 8], now + 1000);
    const id = randomUUID();
    expect(await send(failed, id)).toBe(204);
    expect(await ci(7)).toContain('unavailable');
    expect((await mobile('81', bob, 'status')).content).toContain('0 events on 0 items');
    const pr = a.item(7, now, 'pull_request');
    expect(await a.send(port(), 'pull_request', pr)).toBe(204);
    expect(await a.send(port(), 'pull_request', a.item(8, now, 'pull_request'))).toBe(204);
    const other = b.item(7, now, 'pull_request');
    (other.pull_request as any).head.sha = a.head;
    expect(await b.send(port(), 'pull_request', other)).toBe(204);
    const alias = randomUUID();
    expect(await send(failed, alias)).toBe(204);
    expect(await ci(7)).toContain('failure · [Run 501, attempt 1]');
    expect(await ci(8)).toContain('failure · [Run 501, attempt 1]');
    expect(
      (await mobile('82', bob, 'item', { repository: b.config.repository, number: 7, view: 'ci' })).content
    ).toContain('No CI results');
    expect((await mobile('81', bob, 'status')).content).toContain('3 events on 2 items');
    expect((await mobile('81', bob, 'overview')).content).toContain('4 deliveries · 3 active items');

    const passed = a.workflow([7], now + 2000);
    Object.assign(passed.workflow_run, { conclusion: 'success', run_number: 2, id: 502 });
    expect(await send(passed, alias)).toBe(409);
    expect(await send(passed)).toBe(204);
    const retry = a.workflow([7], now + 3000);
    retry.workflow_run.run_attempt = 2;
    expect(await send(retry)).toBe(204);
    expect(await ci(7)).toContain('success · [Run 502');
    expect(await ci(8)).toContain('failure');
    passed.workflow_run.run_attempt = 2;
    passed.workflow_run.conclusion = 'timed_out';
    expect(await send(passed)).toBe(204);
    const lint = a.workflow([7], now + 1500);
    Object.assign(lint.workflow_run, {
      workflow_id: 13,
      path: '.github/workflows/lint.yml',
      id: 503,
      conclusion: 'success'
    });
    expect(await send(lint)).toBe(204);
    expect(await ci(7)).toContain('timed out · [Run 502, attempt 2]');
    expect(await ci(7)).toContain('success · [Run 503');

    const next = 'f'.repeat(40);
    const updated = structuredClone(pr);
    Object.assign(updated, { action: 'synchronize', before: a.head, after: next });
    (updated.pull_request as any).head.sha = next;
    expect(await a.send(port(), 'pull_request', updated)).toBe(204);
    expect(await send(a.workflow([7], now + 4000))).toBe(204);
    expect(await ci(7)).toContain('No CI results');
    const wrong = a.workflow([7], now + 5000, next);
    wrong.workflow_run.pull_requests[0]!.head.sha = a.head;
    expect(await send(wrong)).toBe(204);
    wrong.workflow_run.pull_requests[0]!.head.sha = next;
    wrong.workflow_run.pull_requests[0]!.head.repo = b.identity();
    expect(await send(wrong)).toBe(204);
    wrong.workflow_run.pull_requests[0]!.head.repo = a.identity();
    wrong.workflow_run.pull_requests[0]!.id = 600;
    expect(await send(wrong)).toBe(204);
    expect(await ci(7)).toContain('No CI results');
    for (let i = 0; i < 5; i++) {
      const run = a.workflow([7], now + 6000, next);
      Object.assign(run.workflow_run, { workflow_id: 20 + i, path: 'job' + i, id: 900 + i });
      expect(await send(run)).toBe(204);
    }
    await f.restart();
    expect(await ci(7)).toContain('More workflows on page 2');
    expect(await ci(7, 2)).toContain('job4');
    f.access(async (member) => member !== alice);
    expect(await ci(7)).toContain('unavailable');
    const denied = a.workflow([7], now + 7000, next);
    Object.assign(denied.workflow_run, { workflow_id: 53, path: 'denied' });
    expect(await send(denied)).toBe(204);
    f.access(async () => true);
    expect(await ci(7)).not.toContain('denied');
    await approve(a, '81', 'revoke');
    expect(await ci(7)).toContain('unavailable');
  } finally {
    await s.close();
  }
});

test('PR feedback keeps reviews and edited deployments on their signed source across denial, retry and restart', async () => {
  const s = setup(),
    { a, b, f, mobile, approve, port } = s;
  try {
    await mobile('81', bob, 'create', {}, undefined, '100');
    await mobile('82', bob, 'create', {}, undefined, '101');
    await approve(a, '81');
    await approve(b, '82');
    const now = Math.floor(Date.now() / 1000) * 1000 + 1000;
    const page = async (n = 1) =>
      (
        await mobile('81', bob, 'item', {
          repository: a.config.repository,
          number: 7,
          view: 'feedback',
          page: n
        })
      ).content;
    const review = a.review(7, now),
      threadReview = a.review(7, now, null);
    threadReview.review.id++;
    threadReview.review.state = 'commented';
    threadReview.review.body = 'Which target is preferred?';
    const comment = a.comment(7, now);
    const edit = structuredClone(comment);
    edit.action = 'edited';
    edit.comment.body = edit.comment.body.replaceAll('Building', 'Ready').replaceAll('building', 'ready');
    const edited = { ...edit, changes: { body: { from: comment.comment.body } } };
    const id = randomUUID(),
      alias = randomUUID();
    expect(await a.send(port(), 'issue_comment', edited, id)).toBe(204);
    expect(await a.send(port(), 'issue_comment', edited, alias)).toBe(204);
    expect(await a.send(port(), 'issue_comment', comment, alias)).toBe(409);
    expect(await a.send(port(), 'pull_request_review', review)).toBe(204);
    expect(await page()).toContain('unavailable');
    expect((await mobile('81', bob, 'status')).content).toContain('0 events');
    const pr = a.item(7, now, 'pull_request');
    expect(await a.send(port(), 'pull_request', pr)).toBe(204);
    expect(await b.send(port(), 'pull_request', b.item(7, now, 'pull_request'))).toBe(204);
    expect(
      (await mobile('82', bob, 'item', { repository: b.config.repository, number: 7, view: 'feedback' }))
        .content
    ).toContain('No reviews or comments');
    expect(await a.send(port(), 'issue_comment', comment)).toBe(204);
    expect(await page()).toContain('preview · Ready');
    expect(await page()).not.toContain('Building');
    expect(await page()).toContain('current head');
    expect(await page()).toContain('#pullrequestreview-901');
    expect((await mobile('81', bob, 'overview')).content).toContain('5 deliveries · 2 active items');

    const second = structuredClone(pr);
    const head = 'c'.repeat(40);
    Object.assign(second, { action: 'synchronize', before: a.head, after: head });
    (second.pull_request as any).head.sha = head;
    expect(await a.send(port(), 'pull_request', second)).toBe(204);
    expect(await page()).toContain('different head');
    expect(await a.send(port(), 'pull_request_review', threadReview)).toBe(204);
    const read = (await page()) + (await page(2));
    expect(read).toContain('Which target is preferred?');
    expect(read).toContain('PR conversation');
    const dismissed = structuredClone(review);
    dismissed.action = 'dismissed';
    dismissed.review.state = 'dismissed';
    dismissed.sender = { id: 558, login: 'moderator' };
    expect(await a.send(port(), 'pull_request_review', dismissed)).toBe(204);
    await f.restart();
    expect(await a.send(port(), 'pull_request_review', review)).toBe(204);
    const after = (await page()) + (await page(2));
    expect(after).toContain('Dismissed by GitHub user 558');
    expect(after).not.toContain('[approved]');

    const removed = { ...comment, action: 'deleted' };
    expect(await a.send(port(), 'issue_comment', removed)).toBe(204);
    expect(await a.send(port(), 'issue_comment', { ...edited, sender: { id: 778 } })).toBe(204);
    expect(await page()).not.toContain('preview ·');
    expect(
      f.store.db
        .query("SELECT count(*) n FROM board_factory_feedback WHERE kind='comment' AND excerpt<>''")
        .get()
    ).toEqual({ n: 0 });
    f.access(async (member, post) => !(member === bob && post === '81'));
    expect(await page()).toContain('unavailable');
    f.access(async () => true);
    await approve(a, '81', 'revoke');
    expect(await page()).toContain('unavailable');
    expect(f.store.db.query('SELECT count(*) n FROM inputs').get()).toEqual({ n: 0 });
  } finally {
    await s.close();
  }
});

test('same-second comment edits resolve by predecessor, ambiguous edits link to GitHub, and new reviews cannot enroll a PR', async () => {
  const s = setup(),
    { a, b, f, mobile, approve, port } = s;
  try {
    await mobile('81', bob, 'create', {}, undefined, '100');
    await approve(a, '81');
    const now = Math.floor(Date.now() / 1000) * 1000 + 1000;
    await a.send(port(), 'pull_request', a.item(7, now, 'pull_request'));
    const page = async () =>
      (await mobile('81', bob, 'item', { repository: a.config.repository, number: 7, view: 'feedback' }))
        .content;
    const comment = a.comment(7, now);
    comment.comment.body = 'one';
    comment.comment.user = { id: 614, login: 'someone', type: 'User' };
    const edit = (from: string, to: string) => ({
      ...comment,
      action: 'edited',
      changes: { body: { from } },
      comment: { ...comment.comment, body: to }
    });
    await a.send(port(), 'issue_comment', edit('two', 'three'));
    await a.send(port(), 'issue_comment', edit('one', 'two'));
    expect(await page()).toContain('three');
    await a.send(port(), 'issue_comment', edit('unrelated', 'four'));
    expect(await page()).toContain('Edits share a timestamp');
    expect(await page()).not.toContain('three');
    const latest = edit('four', 'five');
    latest.comment.updated_at = new Date(now + 9000).toISOString();
    await a.send(port(), 'issue_comment', latest);
    expect(await page()).toContain('five');
    const wrong = a.review(7, now);
    (wrong.pull_request as any).id = 927;
    await a.send(port(), 'pull_request_review', wrong);
    expect(await page()).not.toContain('Reviewed the change');
    (wrong.pull_request as any).id = 1007;
    (wrong.pull_request as any).head.repo = b.identity();
    await a.send(port(), 'pull_request_review', wrong);
    expect(await page()).not.toContain('Reviewed the change');
    comment.issue.pull_request.url = 'https://api.github.com/repos/other/work/pulls/7';
    expect(await a.send(port(), 'issue_comment', comment)).toBe(422);
    const old = a.review(7, now - 100000);
    expect(await a.send(port(), 'pull_request_review', old)).toBe(204);
    expect(await page()).not.toContain('Reviewed the change');
    const spoof = a.comment(7, now);
    spoof.comment.user = { id: 22, login: 'vercel[bot]', type: 'Bot' };
    spoof.comment.id = 702;
    await a.send(port(), 'issue_comment', spoof);
    expect(await page()).not.toContain('preview · Building');
    expect(f.store.db.query('SELECT count(*) n FROM board_factory_items').get()).toEqual({ n: 1 });
  } finally {
    await s.close();
  }
});

test('inline review replies carry the reviewed file, side and commit; comment ID collisions cannot edit another conversation', async () => {
  const s = setup(),
    { a, f, mobile, approve, port } = s;
  try {
    await mobile('81', bob, 'create', {}, undefined, '100');
    await approve(a, '81');
    const now = Math.floor(Date.now() / 1000) * 1000 + 1000;
    await a.send(port(), 'pull_request', a.item(7, now, 'pull_request'));
    const general = a.comment(7, now),
      inline = a.inline(7, now);
    const name = 'pull_request_review_comment';
    expect(inline.comment.id).toBe(general.comment.id);
    expect(await a.send(port(), 'issue_comment', general)).toBe(204);
    expect(await a.send(port(), name, inline)).toBe(204);
    const page = async () =>
      (await mobile('81', bob, 'item', { repository: a.config.repository, number: 7, view: 'feedback' }))
        .content;
    const initial = await page();
    expect(initial).toContain('#discussion_r701');
    expect(initial).toContain('#issuecomment-701');
    expect(initial).toContain('line 12 (right) · reply to 700');
    expect(initial).toContain('current head');
    const update = structuredClone(inline);
    update.action = 'edited';
    update.comment.body = 'This was the original line.';
    update.comment.line = null;
    update.comment.original_commit_id = 'f'.repeat(40);
    update.comment.updated_at = new Date(now + 5000).toISOString();
    expect(await a.send(port(), name, update)).toBe(204);
    expect(await page()).toContain('line 11 (right)');
    expect(await page()).toContain('ffffffffffff` · different head');
    await a.send(port(), name, { ...update, action: 'deleted' });
    await f.restart();
    await a.send(port(), name, inline);
    expect(await page()).not.toContain('#discussion_r');
    expect(await page()).toContain('preview · Building');
    expect(f.store.db.query('SELECT count(*) n FROM board_factory_feedback_locations').get()).toEqual({
      n: 0
    });
  } finally {
    await s.close();
  }
});

test('deployment summaries distinguish skipped projects and third-party edits; an editor cannot become the dismissing reviewer', async () => {
  const s = setup(),
    { a, mobile, approve, port } = s;
  try {
    await mobile('81', bob, 'create', {}, undefined, '100');
    await approve(a, '81');
    const now = Math.floor(Date.now() / 1000) * 1000 + 1000;
    await a.send(port(), 'pull_request', a.item(7, now, 'pull_request'));
    const read = async () =>
      (await mobile('81', bob, 'item', { repository: a.config.repository, number: 7, view: 'feedback' }))
        .content;
    const deployment = a.comment(7, now);
    deployment.comment.body +=
      '\n<details><summary>1 Skipped Deployment</summary>\n| [docs](https://vercel.com/fixture/docs) | ![Ready](https://vercel.com/static/status/ready.svg) |\n</details>';
    await a.send(port(), 'issue_comment', deployment);
    expect(await read()).toContain('preview · Building / docs · Ready (skipped)');
    const edit = {
      ...deployment,
      action: 'edited',
      sender: { id: 87 },
      comment: { ...deployment.comment, updated_at: new Date(now + 9500).toISOString() }
    };
    await a.send(port(), 'issue_comment', edit);
    expect(await read()).toContain('Edited by GitHub user 87');
    expect(await read()).not.toContain('docs · Ready (skipped)');
    const ended = a.review(7, now);
    ended.review.state = 'dismissed';
    expect(
      await a.send(port(), 'pull_request_review', { ...ended, action: 'edited', sender: { id: 91 } })
    ).toBe(204);
    expect(await read()).not.toContain('Dismissed by GitHub user 91');
    expect(await read()).toContain('[dismissed]');
    expect(
      await a.send(port(), 'pull_request_review', { ...ended, action: 'dismissed', sender: { id: 744 } })
    ).toBe(204);
    expect(await read()).toContain('Dismissed by GitHub user 744');
  } finally {
    await s.close();
  }
});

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
    ).toEqual(['triage','pull-request','follow-pr','retry-ci','revise-pr','resume-review','implement','reply-access','reply','receipt','deployment-access','onboard', 'revoke', 'overview', 'status', 'review', 'item']);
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

test('an issue post has no start action once the host stops configuring Factory', async () => {
  const s = setup(),
    { f, a, mobile } = s;
  try {
    a.config.triageCheckout = { repository: a.directory, revision: a.head };
    Object.assign(s.settings, {
      projectRoots: [s.root],
      swarm: { repository: s.b.directory, revision: s.b.head, workspaceRoot: join(s.root, 'workers'), launcherUserIds: [alice], timeoutMinutes: 3, maxWorkers: 1 }
    });
    await f.restart();
    f.root('Triage setup', '81');
    const proposal = await mobile('81', alice, 'onboard', { repository: a.config.repository, destination: 'triage' });
    const id = /Proposal `([0-9a-f-]+)`/.exec(proposal.content)![1]!;
    expect((await mobile('81', alice, '', {}, 'dx:factory:accept:' + id)).content).toContain('approved');
    const opened = a.item(7, Date.now() + 2000);
    const issue = { ...(opened.issue as object), body: 'Look up the fixture name.' };
    expect(await a.send(s.port(), 'issues', { ...opened, issue })).toBe(204);
    await f.board.factory!.posts.deliver(async (_step, begin, authorize) => {
      await authorize();
      expect(begin()).toBe(true);
      return '701';
    });
    expect(f.board.issueAction(f.board.inThread('701')!)).toBe('triage');
    delete (s.settings as { factory?: unknown }).factory;
    await f.restart();
    expect(f.board.factory).toBeUndefined();
    expect(f.board.issueAction(f.board.inThread('701')!)).toBe('inactive');
    expect(f.board.issueAction(f.board.inThread('81')!)).toBeUndefined();
  } finally {
    await s.close();
  }
});

test('CI pages fit a Discord reply with a long repository, workflow paths and run numbers', async () => {
  const s = setup(), { a, f, approve, mobile, port } = s;
  try {
    a.config.repository = 'o'.repeat(39) + '/' + 'r'.repeat(100);
    await mobile('81', bob, 'create', {}, undefined, '100');
    await approve(a, '81');
    const now = Math.floor(Date.now() / 1000) * 1000 + 1000;
    const number = Number.MAX_SAFE_INTEGER - 2000;
    await a.send(port(), 'pull_request', a.item(number, now, 'pull_request'));
    for (let i = 0; i < 5; i++) {
      const run = a.workflow([number], now);
      Object.assign(run.workflow_run, {
        workflow_id: i + 1, path: '_'.repeat(240) + 'test.yml', conclusion: 'startup_failure',
        id: Number.MAX_SAFE_INTEGER - i, run_attempt: Number.MAX_SAFE_INTEGER
      });
      expect(await a.send(port(), 'workflow_run', run)).toBe(204);
    }
    f.board.factory!.receiverOnline = false;
    const response = await mobile('81', bob, 'item', { repository: a.config.repository, number, view: 'ci' });
    expect(response.content).toContain('More workflows on page 2');
    expect(response.content).toContain('test.yml');
    expect(response.content.length).toBeLessThanOrEqual(2000);
  } finally {
    await s.close();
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

for (const native of [false, true]) {
  test(
    'one reviewed forum post per external item survives lost creation on ' + (native ? 'native' : 'source'),
    async () => {
      const s = setup(),
        { a, b, f, mobile, port } = s;
      try {
        if (native) {
          await f.run('create', 'Seed registry', '--request-id', 'seed');
          for (const e of f.store.outgoing()) f.store.delivered(e, '102');
          await f.run('drain');
          const stage = await stageBoardTasks(f.dir, forum, join(s.root, 'stage'), 'live');
          const ticket = (await checkTaskCutover(f.dir, forum, stage.directory, 0)).handoff!.ticket;
          await activateTaskWriter(f.dir, forum, stage.directory, ticket);
          await f.restart();
          await f.run('resume', '--request-id', 'admit');
        }
        await mobile('81', bob, 'create', {}, undefined, '100');
        await mobile('82', bob, 'create', {}, undefined, '101');
        const request = randomUUID();
        const proposal = await mobile(
          '81',
          bob,
          'onboard',
          { repository: a.config.repository, destination: 'posts' },
          undefined,
          request
        );
        const id = /Proposal `([0-9a-f-]+)`/.exec(proposal.content)![1]!;
        expect(proposal.content).toContain('Everyone who can read the forum');
        expect(
          (await mobile('81', bob, 'onboard', { repository: a.config.repository }, undefined, request))
            .content
        ).toContain('unavailable');
        await mobile('81', alice, '', {}, 'dx:factory:accept:' + id);
        await s.approve(b, '82');
        const now = Date.now() + 1000,
          delivery = randomUUID();
        const issue = a.item(7, now),
          pr = a.item(8, now, 'pull_request');
        const issueDelivery = () => a.send(port(), 'issues', issue, delivery);
        expect(await issueDelivery()).toBe(204);
        expect(await b.send(port(), 'issues', b.item(7, now))).toBe(204);
        let attempts = 0,
          lookups = 0;
        const persisted = new Map<string, string>();
        const publish: import('../src/pipeline-planner.js').PublishPlanPost = async (
          step,
          begin,
          authorize
        ) => {
          await authorize();
          expect(step.launcher).toBe(alice);
          expect(step.origin).toBe('81');
          if (begin()) {
            attempts++;
            const existing = persisted.has(step.marker);
            expect(existing).toBe(false);
            persisted.set(step.marker, String(7000 + attempts));
            if (attempts === 1) throw Error('Lost the Discord receipt after creating the original.');
          } else lookups++;
          return persisted.get(step.marker)!;
        };
        const posts = () => f.board.factory!.posts;
        await Promise.all([posts().deliver(publish), posts().deliver(publish)]);
        expect(attempts).toBe(1);
        expect((await mobile('81', bob, 'status')).content).toContain('1 waiting');
        expect(await issueDelivery()).toBe(204);
        // Advance only the disposable queue's retry deadline.
        f.store.db.query('UPDATE board_factory_posts SET retryAt=0').run();
        await f.restart();
        // A submitted review carries a full signed PR snapshot, so the review of PR 8 opens its post. The inline
        // comment on PR 21 and the review of PR 22 without a title open none: two posts are attempted in all.
        expect(await a.send(port(),'pull_request_review_comment',a.inline(21,now))).toBe(204);
        const partial=a.review(22,now);
        delete (partial.pull_request as Record<string,unknown>).title;
        expect(await a.send(port(),'pull_request_review',partial)).toBe(204);
        const review=a.review(8,now);
        review.review.id=908;
        expect(await a.send(port(),'pull_request_review',review)).toBe(204);
        await posts().deliver(publish);
        expect((await mobile('7002',bob,'item',{repository:a.config.repository,number:8,view:'feedback'})).content).toContain('current head');
        expect(await a.send(port(), 'pull_request', pr)).toBe(204);
        await posts().deliver(publish);
        expect([attempts, lookups]).toEqual([2, 1]);
        for (const [number, channel] of [
          [7, '7001'],
          [8, '7002']
        ] as const) {
          const task = f.board.inThread(channel);
          expect(task?.recordAfter).toBe(channel);
          expect(task?.owner).toBe('discord:' + alice);
          expect(task?.text).toContain(a.config.repository + '#' + number);
          expect(
            (await mobile(channel, bob, 'item', { repository: a.config.repository, number })).content
          ).toContain(a.config.repository + '#' + number);
          expect(
            (await mobile(channel, bob, 'item', { repository: b.config.repository, number: 7 })).content
          ).toContain('unavailable');
          expect(
            (
              await mobile(channel, bob, 'item', {
                repository: a.config.repository,
                number: number === 7 ? 8 : 7
              })
            ).content
          ).toContain('unavailable');
        }
        const opened = await mobile('7002', bob, '', {}, 'dx:factory:subject:' + id + ':activity:1');
        expect(opened.content).toContain(a.config.repository + '#8');
        const feedback = opened.controls.find((c) => c.label === 'Reviews and comments')!;
        expect((await mobile('7002', bob, '', {}, feedback.custom_id)).content).toContain('PR feedback');
        expect((await mobile('81', bob, '', {}, feedback.custom_id)).content).toContain('unavailable');
        expect((await mobile('81', bob, 'status')).content).toContain('2 linked · 0 waiting');
        expect((await mobile(forum, bob, 'overview', { view: 'open-pulls' })).content).toContain('<#7002>');
        f.access(async (user, channel) => !(user === bob && channel === '7002'));
        expect((await mobile(forum, bob, 'overview', { view: 'open-pulls' })).content).not.toContain(
          '<#7002>'
        );
        expect(
          (await mobile('7002', bob, 'item', { repository: a.config.repository, number: 8 })).content
        ).toContain('unavailable');
        f.access(async () => true);
        expect(await a.send(port(), 'issues', a.item(9, now))).toBe(204);
        await s.approve(a, '81', 'revoke');
        await posts().deliver(publish);
        expect(attempts).toBe(2);
        expect(
          (await mobile('7002', bob, 'item', { repository: a.config.repository, number: 8 })).content
        ).toContain('unavailable');
        expect(f.board.inThread('7002')?.recordAfter).toBe('7002');
        expect(f.store.db.query('SELECT count(*) n FROM inputs').get()).toEqual({ n: 0 });
      } finally {
        await s.close();
      }
    }
  );
}

test('Factory retries a rejected creation and recovers a committed adoption without sending another post', async () => {
  const s = setup(),
    { a, f, mobile, port } = s;
  try {
    await mobile('81', bob, 'create', {}, undefined, '100');
    const p = await f.board.factory!.propose(bob, '81', 'posts', a.config.repository, 'onboard', true);
    await f.board.factory!.review(alice, '81', p.id, true);
    expect(await a.send(port(), 'issues', a.item(9, Date.now() + 1000))).toBe(204);
    const { RejectedForumPost } = await import('../src/pipeline-planner.js');
    const ready = () => f.store.db.query('UPDATE board_factory_posts SET retryAt=0').run();
    const receipt = () =>
      f.store.db.query('SELECT attempted,post,task FROM board_factory_posts WHERE mapping=?').get(p.id);
    let sends = 0;
    await f.board.factory!.posts.deliver(async (_step, begin, authorize) => {
      await authorize();
      if (begin()) sends++;
      throw new RejectedForumPost('HTTP 403');
    });
    expect(sends).toBe(1);
    expect(receipt()).toEqual({ attempted: 0, post: null, task: null });
    ready();
    const board = f.board,
      create = board.createTask.bind(board);
    board.createTask = async (...args) => {
      await create(...args);
      throw Error('Lost adoption receipt after the Board committed.');
    };
    await board.factory!.posts.deliver(async (_step, begin, authorize) => {
      await authorize();
      if (begin()) sends++;
      return '7010';
    });
    const first = board.inThread('7010')!;
    expect(first.text).toContain('alpha#9');
    expect(receipt()).toEqual({ attempted: 1, post: '7010', task: null });
    ready();
    await f.restart();
    await f.board.factory!.posts.deliver(async () => {
      sends++;
      throw Error('Unexpected second post');
    });
    expect(sends).toBe(2);
    expect(receipt()).toEqual({ attempted: 1, post: '7010', task: first.id });
  } finally {
    await s.close();
  }
});

test('an issue retitled on GitHub while its forum post awaits adoption is adopted under its first title', async () => {
  const s = setup(),
    { a, f, port } = s;
  try {
    await s.mobile('81', bob, 'create', {}, undefined, '100');
    const p = await f.board.factory!.propose(bob, '81', 'posts', a.config.repository, 'onboard', true);
    await f.board.factory!.review(alice, '81', p.id, true);
    const now = Date.now() + 1000,
      opened = a.item(9, now);
    expect(await a.send(port(), 'issues', opened)).toBe(204);
    const board = f.board,
      create = board.createTask.bind(board);
    board.createTask = async (...args) => {
      await create(...args);
      throw Error('Lost adoption receipt after the Board committed.');
    };
    const publish: import('../src/pipeline-planner.js').PublishPlanPost = async (_step, begin, authorize) => {
      await authorize();
      begin();
      return '7010';
    };
    await board.factory!.posts.deliver(publish);
    const first = board.inThread('7010')!;
    expect(first.text).toContain('Aqua sky');
    board.createTask = create;
    const edited = structuredClone(opened) as any;
    edited.action = 'edited';
    edited.changes = { title: { from: edited.issue.title } };
    edited.issue.title = 'Renamed during recovery';
    edited.issue.updated_at = new Date(now + 1000).toISOString();
    expect(await a.send(port(), 'issues', edited)).toBe(204);
    expect(f.store.db.query('SELECT title FROM board_factory_items WHERE mapping=?').get(p.id)).toEqual({
      title: 'Renamed during recovery'
    });
    f.store.db.query('UPDATE board_factory_posts SET retryAt=0').run();
    await board.factory!.posts.deliver(publish);
    expect(f.store.db.query('SELECT post,task FROM board_factory_posts WHERE mapping=?').get(p.id)).toEqual({
      post: '7010',
      task: first.id
    });
    expect(board.inThread('7010')!.text).toBe(first.text);
  } finally {
    await s.close();
  }
});

test('a pull authored by the publishing app stays out of the repository import while its publication target is disabled', async () => {
  const s = setup(),
    { a, f, mobile, port, settings } = s;
  try {
    const author = 701;
    settings.swarm = {
      repository: s.root,
      revision: a.head,
      workspaceRoot: join(s.root, 'work'),
      launcherUserIds: [alice],
      maxWorkers: 1,
      timeoutMinutes: 5,
      pullRequests: {
        repository: a.config.repository,
        repositoryId: a.id,
        baseBranch: 'main',
        appId: 78,
        installationId: a.installation,
        botUserId: author,
        privateKeyFile: join(s.root, 'key.pem')
      }
    } as typeof settings.swarm;
    await f.restart();
    delete settings.swarm;
    await f.restart();
    await mobile('81', bob, 'create', {}, undefined, '100');
    const p = await f.board.factory!.propose(bob, '81', 'posts', a.config.repository, 'onboard', true);
    await f.board.factory!.review(alice, '81', p.id, true);
    const now = Date.now() + 1000,
      published = a.item(8, now, 'pull_request'),
      ordinary = a.item(9, now, 'pull_request');
    expect((published.pull_request as any).user.id).toBe(author);
    (ordinary.pull_request as any).user.id = author + 1;
    expect(await a.send(port(), 'pull_request', published)).toBe(204);
    expect(f.board.factory!.posts.counts(p.id).waiting).toBe(0);
    const item = async (number: number) =>
      (await mobile('81', bob, 'item', { repository: a.config.repository, number })).content;
    expect(await item(8)).toContain('unavailable');
    expect(await a.send(port(), 'pull_request', ordinary)).toBe(204);
    expect(f.board.factory!.posts.counts(p.id).waiting).toBe(1);
    expect(f.store.db.query('SELECT number FROM board_factory_posts WHERE mapping=?').all(p.id)).toEqual([
      { number: 9 }
    ]);
  } finally {
    await s.close();
  }
});

test('reviewed member replies select the precise external conversation and reconcile one comment after restart', async () => {
  const s=setup(true), {a,b,mobile,f,approve}=s, provider=s.provider!;
  try {
    for(const [channel,repo] of [['81',a],['82',b]] as const) {
      await mobile(channel,alice,'create',{},undefined,'100'+channel);
      await approve(repo,channel);
    }
    const now=Math.floor(Date.now()/1000)*1000+1000;
    await a.send(s.port(),'issues',a.item(7,now));
    await b.send(s.port(),'pull_request',b.item(7,now,'pull_request'));
    await b.send(s.port(),'pull_request_review_comment',b.inline(7,now));
    const use=(r:FixtureRepository)=>({repository:r.config.repository,number:7});
    const opts={...use(b),text:'The fixture confirms the file.'};
    const perm=(r:FixtureRepository,access:string)=>({...use(r),access,author:bob});
    const click=(channel:string,user:string,button:string)=>mobile(channel,user,'',{},button);
    const access=async(channel:string,r:FixtureRepository,v:string)=>{
      const g=await mobile(channel,alice,'reply-access',perm(r,v));
      expect(g.content).toContain(v==='allow'?'Allow replies':'Withdraw replies');
      expect((await click(channel,bob,g.controls[0]!.custom_id)).content).toContain('unavailable');
      const ok=await click(channel,alice,g.controls[0]!.custom_id);
      expect(ok.content).toContain('Confirmed');
      return g.controls[0]!.custom_id;
    };
    expect((await mobile('82',bob,'reply',opts)).content).toContain('unavailable');
    expect((await mobile('82',bob,'reply-access',perm(b,'allow'))).controls).toHaveLength(0);
    await access('81',a,'allow');
    const grant=await access('82',b,'allow');
    const issue=await mobile('81',bob,'reply',{...use(a),text:'Issue reply.'});
    expect((await click('81',bob,issue.controls[0]!.custom_id)).content).toContain('#issuecomment-2000');
    const timeline=await mobile('82',bob,'reply',opts);
    provider.wrongRead=true;
    expect((await click('82',bob,timeline.controls[0]!.custom_id)).content).toContain('differs');
    provider.wrongRead=false;
    await f.board.factory!.replies.reconcile();
    expect((await mobile('82',bob,'receipt',{id:timeline.controls[0]!.custom_id.split(':').at(-1)!})).content).toContain('#issuecomment-2000');
    const draft=await mobile('82',bob,'reply',{...opts,inline:701},undefined,'draft-once');
    expect(draft.content).toContain('Inline review #700');
    expect(draft).toEqual(await mobile('82',bob,'reply',{...opts,inline:701},undefined,'draft-once'));
    expect((await mobile('82',bob,'reply',{...opts,text:'changed',inline:701},undefined,'draft-once')).controls).toHaveLength(0);
    const send=draft.controls[0]!.custom_id, id=send.split(':').at(-1)!;
    expect((await click('81',bob,send)).content).toContain('unavailable');
    expect((await click('82',alice,send)).content).toContain('unavailable');
    provider.loseResponse=true;
    const lost=await click('82',bob,send);
    expect(lost.content).toContain('Awaiting GitHub confirmation');
    await f.restart();
    const saved=await mobile('82',bob,'receipt',{id});
    const [ack]=await Promise.all([click('82',bob,saved.controls[0]!.custom_id),click('82',bob,send)]);
    expect(ack.content).toContain('#discussion_r2000');
    expect(provider.sent.map(x=>x.path)).toEqual(['/issues/7/comments','/issues/7/comments','/pulls/7/comments/700/replies']);
    const echo=b.inline(7,now);
    const actual=provider.sent[2]!.comment;
    Object.assign(echo.comment,{id:actual.id,body:actual.body,user:{id:7801,login:'fixture-reply[bot]'}});
    Object.assign(echo.sender,echo.comment.user);
    expect(await b.send(s.port(),'pull_request_review_comment',echo)).toBe(204);
    expect(f.store.db.query('SELECT count(*) n FROM board_factory_feedback WHERE objectId=2000').get()).toEqual({n:0});
    echo.sender.id=907;echo.comment.user.id=907;
    expect(await b.send(s.port(),'pull_request_review_comment',echo)).toBe(204);
    expect(f.store.db.query('SELECT count(*) n FROM board_factory_feedback WHERE objectId=2000').get()).toEqual({n:1});
    const stale=await mobile('82',bob,'reply',opts);
    await access('82',b,'withdraw');
    await access('82',b,'allow');
    expect((await click('82',alice,grant)).content).toContain('changed');
    expect((await click('82',bob,stale.controls[0]!.custom_id)).content).toContain('unavailable');
    const revoke=await mobile('82',alice,'reply-access',perm(b,'withdraw'));
    const active=await mobile('82',bob,'reply',{...opts,inline:701});
    let revokePromise:Promise<unknown>|undefined;
    provider.beforePostCheck=()=>{revokePromise??=click('82',alice,revoke.controls[0]!.custom_id);};
    await click('82',bob,active.controls[0]!.custom_id);
    await revokePromise;
    expect(provider.sent).toHaveLength(3);
    const issueOpts={...use(a),text:'Temporary rejection.'};
    const throttled=await mobile('81',bob,'reply',issueOpts);
    provider.rejectNext=429;
    expect((await click('81',bob,throttled.controls[0]!.custom_id)).content).toContain('Rate limited');
    expect((await click('81',bob,throttled.controls[0]!.custom_id)).content).toContain('Rate limited');
    const refused=await mobile('81',bob,'reply',issueOpts);
    provider.rejectNext=422;
    expect((await click('81',bob,refused.controls[0]!.custom_id)).content).toContain('Declined by GitHub');
    expect((await click('81',bob,refused.controls[0]!.custom_id)).controls).toHaveLength(0);
    const uncertain=await mobile('81',bob,'reply',issueOpts);
    provider.rejectNext=502;
    expect((await click('81',bob,uncertain.controls[0]!.custom_id)).content).toContain('Awaiting GitHub confirmation');
    await f.restart();
    await f.board.factory!.replies.reconcile();
    expect((await click('81',bob,uncertain.controls[0]!.custom_id)).content).toContain('Awaiting GitHub confirmation');
    expect(provider.sent).toHaveLength(3);
  } finally {await s.close();}
},30000);

test('GitHub deployments retain their own revisions and reviewed scope across ambiguous refs, late statuses and restart', async () => {
  const s = setup(),
    { a, b, f, mobile, approve, port } = s;
  const permit = async (access: string) => {
    const preview = await mobile('81', alice, 'deployment-access', {
      repository: a.config.repository,
      access
    });
    const key = preview.controls[0]!.custom_id;
    expect((await mobile('82', alice, '', {}, key)).content).toContain('unavailable');
    expect((await mobile('81', bob, '', {}, key)).content).toContain('unavailable');
    const confirmed = await mobile('81', alice, '', {}, key);
    expect(confirmed.content).toContain('Confirmed');
    expect(await mobile('81', alice, '', {}, key)).toEqual(confirmed);
    return key;
  };
  const page = (num: number, p = 1) =>
    mobile('81', bob, 'item', {
      repository: a.config.repository,
      number: num,
      view: 'deployments',
      page: p
    }).then((x) => x.content);
  try {
    for (const [channel, r] of [
      ['81', a],
      ['82', b]
    ] as const) {
      await mobile(channel, alice, 'create', {}, undefined, '100' + channel);
      await approve(r, channel);
    }
    const opened = Math.floor(Date.now() / 1000) * 1000 + 1000;
    const pr = (n: number, ref: string) => {
      const p = a.item(n, opened, 'pull_request');
      Object.assign((p.pull_request as { head: object }).head, { ref });
      return p;
    };
    await a.send(port(), 'pull_request', pr(7, 'mobile'));
    await a.send(port(), 'pull_request', pr(8, 'same-commit'));
    await b.send(port(), 'pull_request', b.item(7, opened, 'pull_request'));
    const time = opened + 5000,
      sample = a.deployment(7, time);
    await a.send(port(), 'deployment_status', sample);
    expect(await page(7)).toContain('imports are off');
    expect(f.store.db.query('SELECT count(*) n FROM board_factory_deployment_events').get()).toEqual({
      n: 0
    });
    const enable = await permit('enable');
    const { workflow_run, ...unbound } = sample;
    expect(await a.send(port(), 'deployment_status', unbound)).toBe(204);
    expect(await page(7)).toContain('No linked deployment');
    await f.restart();
    const { deployment_status, ...created } = sample;
    const otherHead = 'e'.repeat(40);
    const sync = pr(7, 'mobile');
    Object.assign(sync, { action: 'synchronize', before: a.head, after: otherHead });
    Object.assign((sync.pull_request as { head: object }).head, { sha: otherHead });
    Object.assign(sync.pull_request as object, { updated_at: new Date(time).toISOString() });
    await a.send(port(), 'pull_request', sync);
    expect(await a.send(port(), 'deployment', created)).toBe(204);
    const old = await page(7);
    const linked=await mobile('81',bob,'item',{repository:a.config.repository,number:7,view:'deployments'});
    expect(linked.controls.filter(c=>c.url).map(c=>c.url)).toEqual(['https://preview.example.test/deployments/41']);
    expect(old).toContain('success');
    expect(old).toContain('requested');
    expect(old).toContain('different revision');
    expect(old).toContain('workflow');
    expect(await page(8)).toContain('No linked deployment');
    expect(
      (await mobile('82', bob, 'item', { repository: a.config.repository, number: 7, view: 'deployments' }))
        .content
    ).toContain('unavailable');
    expect(await a.send(port(), 'deployment_status', { ...unbound, extra: 'alternate delivery' })).toBe(204);
    expect(await page(7)).toBe(old);
    const changed = structuredClone(unbound);
    changed.deployment_status.state = 'failure';
    expect(await a.send(port(), 'deployment_status', changed)).toBe(409);
    expect(await page(7)).toBe(old);
    const malformed = structuredClone(unbound);
    malformed.deployment_status.repository_url = 'https://api.github.com/repos/' + b.config.repository;
    expect(await a.send(port(), 'deployment_status', malformed)).toBe(422);
    const branched = a.deployment(8, time, a.head, 42, 82, 'in_progress');
    branched.deployment.ref = 'refs/heads/same-commit';
    const { workflow_run: unused, ...branchOnly } = branched;
    await a.send(port(), 'deployment_status', branchOnly);
    expect(await page(8)).toContain('branch and commit');
    expect(await page(7)).not.toContain('deployment 42');
    await a.send(port(), 'pull_request', pr(9, 'same-commit'));
    expect(await page(8)).toContain('No linked deployment');
    expect(await page(9)).toContain('No linked deployment');
    const merge = a.deployment(9, time, 'd'.repeat(40), 44, 84, 'queued');
    merge.deployment_status.environment_url='https://user:secret@preview.example.test/';
    merge.workflow_run.pull_requests[0]!.head.sha = a.head;
    await a.send(port(), 'deployment_status', merge);
    expect(await page(9)).toContain('dddddddddddd');
    expect(await page(9)).toContain('different revision');
    expect((await mobile('81',bob,'item',{repository:a.config.repository,number:9,view:'deployments'})).controls.some(c=>c.url)).toBe(false);
    const fork = a.deployment(7, time, a.head, 45);
    fork.deployment.ref = 'refs/heads/mobile';
    fork.workflow_run.pull_requests[0]!.head.repo.id = b.id;
    await a.send(port(), 'deployment_status', fork);
    expect(await page(7)).not.toContain('deployment 45');
    const already = a.deployment(7, opened - 60000, a.head, 46);
    await a.send(port(), 'deployment_status', already);
    expect(await page(7)).not.toContain('deployment 46');
    await permit('withdraw');
    expect(await page(7)).toContain('imports are off');
    await f.restart();
    expect((await mobile('81', alice, '', {}, enable)).content).toContain('changed');
    await permit('enable');
    await a.send(port(), 'deployment_status', { ...unbound, extra: 'old across approval' });
    expect(await page(7)).toContain('No linked deployment');
    expect(
      f.store.db.query('SELECT count(*) n FROM board_factory_deployment_events WHERE deployment=41').get()
    ).toEqual({ n: 2 });
    const renewed = a.deployment(7, time, a.head, 41, 85, 'error');
    renewed.deployment_status.created_at = new Date(time + 12000).toISOString();
    expect(await a.send(port(), 'deployment_status', renewed)).toBe(204);
    expect(await page(7)).toContain('**error**');
    expect(await page(7)).not.toContain('success');
    const next = b.deployment(7, time, b.head, 41, 85, 'failure');
    expect(await b.send(port(), 'deployment_status', next)).toBe(204);
    expect(
      (await mobile('82', bob, 'item', { repository: b.config.repository, number: 7, view: 'deployments' }))
        .content
    ).toContain('imports are off');
  } finally {
    await s.close();
  }
});
