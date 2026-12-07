import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FixtureRepository } from '../scripts/swarm-factory-fixture.js';
import { PilotForge } from '../scripts/swarm-forge-fixture.js';
import type { BoardService } from '../src/board-service.js';
import type { Factory } from '../src/factory.js';
import { PublicationDenied, type GitHubHTTP } from '../src/github-app.js';
import { PipelineGitHub } from '../src/github-pipeline.js';
import { workflowAttempt } from '../src/github-workflow-retry.js';
import { PRFollowups } from '../src/pr-followups.js';

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'diswarm-ci-retry-')),
    db = new Database(join(dir, 'state.sqlite'));
  const seed = new FixtureRepository(dir, 'ci', 90, 20);
  const forge = new PilotForge(dir, seed.directory);
  forge.git('update-ref', 'refs/heads/work', seed.head);
  const github = await PipelineGitHub.connect(forge.config, forge);
  const pr = await github.open('Check browser suite', 'fixture', 'work', 'pilot');
  const workflow = forge.workflowResult(pr.number, null);
  const subject = { number: pr.number, pullId: pr.id, head: seed.head };
  const root = '/repos/' + forge.config.repository;
  const cleanup = () => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { db, forge, subject, workflow, root, cleanup };
}

test('a retry rejects a different PR, fork, commit, trigger and superseded workflow run', async () => {
  const f = await fixture();
  try {
    const read = async (rewrite: (route: string, data: any) => void) => {
      const io: GitHubHTTP = {
        request: async (url, init) => {
          const res = await f.forge.request(url, init);
          if (!url.includes(f.root + '/') || init.method !== 'GET') return res;
          const data = await res.json();
          rewrite(new URL(url).pathname.slice(f.root.length), data);
          return Response.json(data, { status: res.status });
        }
      };
      return workflowAttempt(f.forge.config, f.subject, f.workflow.id, false, async () => {}, io);
    };
    for (const override of [
      { event: 'workflow_dispatch' },
      { pull_requests: [{ number: 1, id: f.subject.pullId + 1 }] },
      { head_sha: 'a'.repeat(40) },
      { head_branch: 'lookalike' },
      { head_repository: { id: 23, full_name: f.forge.config.repository } }
    ])
      await expect(
        read((route, data) => {
          if (route.includes('/actions/runs/')) Object.assign(data, override);
        })
      ).rejects.toThrow('does not belong');
    await expect(
      read((route, data) => {
        if (route.startsWith('/pulls/')) data.user.id++;
      })
    ).rejects.toThrow('original PR');
    await expect(
      read((route, data) => {
        if (route.includes('/workflows/')) {
          data.workflow_runs.push({ ...data.workflow_runs[0], id: 999, run_number: 18 });
          data.total_count++;
        }
      })
    ).rejects.toThrow('newer run');
    const p = await read(() => {});
    await expect(p.retry(() => true)).rejects.toThrow('only read');
    expect(f.forge.snapshot().workflow!.submissions).toBe(0);
  } finally {
    f.cleanup();
  }
});

test('a failure after restart spends one approval, respects a rate limit and recovers a lost publication receipt', async () => {
  const f = await fixture();
  const actor = '9',
    channel = '11',
    task = 'task';
  let now = Date.now(),
    authorized = true,
    limited = true,
    discard = true;
  const notes = new Map<string, string>();
  const source = {
    scope: 'current',
    route: { ...f.subject, run: 'pipeline', task, channel, boundary: '8' },
    target: f.forge.config
  };
  const factory = {
    writable: () => true,
    followAccess: async (member: string, post: string) => {
      if (!authorized || member !== actor || post !== channel) throw new PublicationDenied('unavailable');
      return source;
    }
  } as unknown as Factory;
  const board = {
    tasks: { forum: '10' },
    factory,
    postLocal: async (
      _actor: string,
      id: string,
      _task: string,
      text: string,
      options: { withAccess: (fn: () => Promise<void>) => Promise<void> }
    ) =>
      options.withAccess(async () => {
        if (notes.has(id)) expect(notes.get(id)).toBe(text);
        notes.set(id, text);
        if (id.startsWith('ci-retry-') && discard) {
          discard = false;
          throw Error('Lost note acknowledgement');
        }
      })
  } as unknown as BoardService;
  const io: GitHubHTTP = {
    request: async (url, init) => {
      if (limited && url.endsWith('/rerun-failed-jobs')) {
        limited = false;
        return new Response(null, { status: 429, headers: { 'retry-after': '100' } });
      }
      return f.forge.request(url, init);
    }
  };
  const create = () => new PRFollowups(f.db, board, factory, io, () => now);
  let follow = create();
  const control = async (action: string) => {
    const p = await follow.panel(actor, channel, 1);
    return follow.act(actor, channel, 1, action, p.token);
  };
  try {
    await control('start');
    const withdrawn = await follow.retries.propose(
      actor,
      channel,
      1,
      f.workflow.id,
      'Runner service unavailable',
      'earlier'
    );
    await follow.retries.decide(actor, channel, withdrawn.id, 'confirm');
    expect((await follow.retries.decide(actor, channel, withdrawn.id, 'withdraw')).state).toBe('withdrawn');
    expect((await follow.retries.decide(actor, channel, withdrawn.id, 'confirm')).state).toBe('withdrawn');
    const r = await follow.retries.propose(
      actor,
      channel,
      1,
      f.workflow.id,
      'Runner service unavailable',
      'request-1'
    );
    expect(r.id).not.toBe(withdrawn.id);
    const other = await follow.retries.propose(
      actor,
      channel,
      1,
      f.workflow.id,
      'Another diagnosis',
      'request-2'
    );
    await expect(follow.retries.decide(actor, '99', r.id, 'confirm')).rejects.toThrow('unavailable');
    await expect(follow.retries.decide('99', channel, r.id, 'confirm')).rejects.toThrow('unavailable');
    authorized = false;
    const requests = f.forge.requests;
    await expect(follow.retries.decide(actor, channel, r.id, 'confirm')).rejects.toThrow('unavailable');
    expect(f.forge.requests).toBe(requests);
    authorized = true;
    expect((await follow.retries.decide(actor, channel, r.id, 'confirm')).state).toBe('armed');
    await expect(follow.retries.decide(actor, channel, other.id, 'confirm')).rejects.toThrow('already');
    await follow.close();
    follow = create();
    f.forge.workflowResult(1, 'failure');
    await control('check');
    const receipt = () => follow.retries.receipt(actor, channel, 1, f.workflow.id);
    expect((await receipt()).after).toBeGreaterThan(now);
    expect((await receipt()).spent).toBe(0);
    await follow.retries.decide(actor, channel, r.id, 'confirm');
    expect(f.forge.snapshot().workflow!.submissions).toBe(0);
    now += 120000;
    f.forge.loseWorkflowReceipt = true;
    await Promise.all([
      follow.retries.decide(actor, channel, r.id, 'confirm'),
      follow.retries.decide(actor, channel, r.id, 'confirm')
    ]);
    expect((await receipt()).state).toBe('submitted');
    expect(f.forge.snapshot().workflow!.submissions).toBe(1);
    await follow.close();
    f.forge.workflowResult(1, 'failure');
    follow = create();
    await control('check');
    expect((await receipt()).state).toBe('notifying');
    await follow.close();
    follow = create();
    await control('check');
    const done = await receipt();
    expect(done.state).toBe('finished');
    expect(done.detail).toContain('Investigate the repeated failure');
    expect([...notes.keys()].filter((k) => k.startsWith('ci-retry-'))).toHaveLength(1);
    expect(f.forge.snapshot().workflow!.submissions).toBe(1);
    await control('stop');
    await control('start');
    await expect(follow.retries.decide(actor, channel, r.id, 'confirm')).rejects.toThrow('changed');
    await expect(
      follow.retries.propose(actor, channel, 1, f.workflow.id, 'Again', 'request-3')
    ).rejects.toThrow('already');
  } finally {
    await follow.close();
    f.cleanup();
  }
});

test('a refused submission can be reapproved and an uncertain submission is never sent twice', async () => {
  const f = await fixture();
  const { PRWorkflowRetries } = await import('../src/pr-ci-retries.js');
  const actor = '9',
    post = '11';
  const panel = {
    owner: actor,
    state: 'watching',
    generation: 3,
    token: 'proposal',
    last: { state: 'open', head: f.subject.head },
    source: {
      scope: 'reviewed-scope',
      target: f.forge.config,
      route: { ...f.subject, task: 'original', channel: post, boundary: '8' }
    }
  };
  const follows = { panel: async () => panel } as unknown as PRFollowups;
  const board = { tasks: { forum: '10' }, factory: { writable: () => true } } as unknown as BoardService;
  let attempts = 0;
  const io: GitHubHTTP = {
    request: async (url, init) => {
      if (url.endsWith('/rerun-failed-jobs')) {
        attempts++;
        if (attempts === 1) return new Response(null, { status: 403 });
        throw Error('Connection ended without a response');
      }
      return f.forge.request(url, init);
    }
  };
  const create = () => new PRWorkflowRetries(f.db, board, follows, io);
  let retries = create();
  try {
    f.forge.workflowResult(1, 'timed_out');
    const propose = (key: string) => retries.propose(actor, post, 1, f.workflow.id, 'Runner timed out', key);
    const first = await propose('first');
    const denied = await retries.decide(actor, post, first.id, 'confirm');
    expect(denied.state).toBe('stopped');
    expect(denied.spent).toBe(0);
    const next = await propose('new after restoring access');
    const uncertain = await retries.decide(actor, post, next.id, 'confirm');
    expect(uncertain.spent).toBe(1);
    expect(uncertain.state).toBe('submitted');
    await retries.close();
    retries = create();
    await retries.observe('original', 3);
    await retries.decide(actor, post, next.id, 'confirm');
    const unchanged = await retries.receipt(actor, post, 1, f.workflow.id);
    expect(unchanged.state).toBe('submitted');
    expect(attempts).toBe(2);
    expect(f.forge.snapshot().workflow!.attempt).toBe(1);
    const grant = await workflowAttempt(
      f.forge.config,
      f.subject,
      f.workflow.id,
      true,
      async () => {},
      f.forge
    );
    const moved = f.forge.advancePull(1);
    expect(moved).not.toBe(f.subject.head);
    await expect(grant.retry(() => true)).rejects.toThrow('original PR');
    expect(f.forge.snapshot().workflow!.submissions).toBe(0);
  } finally {
    await retries.close();
    f.cleanup();
  }
});
