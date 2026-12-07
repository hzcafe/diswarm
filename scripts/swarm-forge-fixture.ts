// Only the forge is scripted. Branch pushes and subsequent fetches use an actual disposable bare Git repository.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PullRequestConfig } from '../src/config.js';
import type { ForgeTransport } from '../src/github-pipeline.js';

type Pull = {
  number: number;
  title: string;
  body: string;
  head: string;
  base: string;
  author: number;
  state: string;
  draft: boolean;
};
type Comment = { id: number; body: string; user: { id: number } };
type FollowData = { reviewHead?: string; fail?: boolean; merged?: boolean; inline?: boolean };
type FixtureWorkflow = { number: number; id: number; head: string; branch: string; attempt: number; submissions: number; result: string | null };
type Journal = { pulls: Pull[]; comments: { number: number; comment: Comment }[]; follow?: Record<number, FollowData>; workflow?: FixtureWorkflow };
type Lost = 'branch' | 'pull' | 'comment';
export function issueForge(root: string, source: { directory: string; config: { repository: string; repositoryId: number; installationId: number } }, number: number, losses: Lost[] = []) {
  const forge = new PilotForge(root, source.directory, losses);
  const { repository, repositoryId, installationId } = source.config;
  Object.assign(forge.config, { repository, repositoryId, installationId });
  forge.issue = { number, id: 1000 + number, state: 'open' };
  return forge;
}
export class PilotForge implements ForgeTransport {
  readonly config: PullRequestConfig;
  readonly bare: string;
  private readonly journal: string;
  private readonly publicKey: string;
  private readonly lost: Set<Lost>;
  readonly dropped: Lost[] = [];
  revoked = false;
  loseWorkflowReceipt = false;
  requests = 0;
  issue?: { number: number; id: number; state: string; title?: string; body?: string | null };
  constructor(
    private root: string,
    repository: string,
    losses: Lost[] = []
  ) {
    this.bare = join(root, 'forge.git');
    this.journal = join(root, 'forge.json');
    const privateKeyFile = join(root, 'fixture-app.pem'),
      publicPath = privateKeyFile + '.pub';
    this.config = {
      repository: 'discordex-fixture/offline-pilot',
      repositoryId: 391,
      baseBranch: 'pilot',
      appId: 582,
      installationId: 37,
      botUserId: 705,
      privateKeyFile
    };
    this.lost = new Set(losses);
    if (!existsSync(this.journal)) {
      execFileSync('git', ['clone', '--quiet', '--bare', '--no-local', '--', repository, this.bare]);
      this.git('update-ref', 'refs/heads/pilot', 'HEAD');
      const keys = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
      });
      writeFileSync(privateKeyFile, keys.privateKey, { mode: 0o600, flag: 'wx' });
      writeFileSync(publicPath, keys.publicKey, { mode: 0o600, flag: 'wx' });
      this.save({ pulls: [], comments: [] });
    }
    this.publicKey = readFileSync(publicPath, 'utf8');
  }
  git(...args: string[]) {
    return execFileSync('git', ['-C', this.bare, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
  }
  snapshot(): Journal {
    return JSON.parse(readFileSync(this.journal, 'utf8'));
  }
  workflowResult(number: number, result: string | null) {
    const journal=this.snapshot(), pull=journal.pulls.find(p=>p.number===number)!;
    assert(pull);
    const run=journal.workflow ??= {number,id:8041,head:this.git('rev-parse',pull.head),branch:pull.head,attempt:1,submissions:0,result:null};
    assert.equal(run.number,number);
    run.result=result;
    this.save(journal);
    return run;
  }
  followData(number: number, data: FollowData) {
    const j = this.snapshot(), pull = j.pulls.find(p => p.number === number)!;
    assert(pull);
    (j.follow ??= {})[number] = data;
    if (data.merged !== undefined) pull.state = 'closed';
    this.save(j);
  }
  advancePull(number: number) {
    const p = this.snapshot().pulls.find(p => p.number === number)!;
    const old = this.git('rev-parse',p.head);
    const next = this.git('-c','user.name=Fixture','-c','user.email=fixture@localhost','commit-tree',old+'^{tree}','-p',old,'-m','New revision on fixture PR');
    this.git('update-ref','refs/heads/'+p.head,next,old);
    return next;
  }
  readBack(run: string, task: string, reviewer: string, turn: string, patch: Buffer, expectedSummary: string, namespace = 'diswarm', originalHead?: string) {
    const journal = this.snapshot(),
      branch = namespace + '/' + run + '/' + task + '/work';
    const matches = journal.pulls.filter((p) => p.head === branch);
    assert.equal(matches.length, 1);
    const pull = matches[0]!;
    assert.equal(pull.author, this.config.botUserId);
    assert.equal(pull.draft, true);
    const head = originalHead ?? this.git('rev-parse', branch),
      base = this.git('rev-parse', pull.base);
    if (originalHead) this.git('merge-base','--is-ancestor',originalHead,branch);
    assert.equal(this.git('rev-parse', head + '^'), base);
    const comments = journal.comments.filter((c) => c.number === pull.number && (!originalHead || !c.comment.body.startsWith('<!-- diswarm revision ')));
    assert.equal(comments.length, 1);
    const comment = comments[0]!.comment;
    const sha256 = Bun.SHA256.hash(patch, 'hex');
    assert.equal(comment.user.id, this.config.botUserId);
    assert(comment.body.includes('<!-- ' + namespace + ' verdict ' + run + ' ' + task + ' ' + reviewer + ' ' + turn + ' -->'));
    assert(comment.body.includes(head) && comment.body.includes(sha256));
    assert(comment.body.endsWith('    ' + expectedSummary.replace(/\r\n?/g, '\n').replaceAll('\n', '\n    ')));
    const checkout = mkdtempSync(join(this.root, 'forge-readback-'));
    try {
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', checkout, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim();
      git('clone', '--quiet', '--no-local', '--no-checkout', '--', this.bare, '.');
      git('read-tree', base);
      const file = join(checkout, '.git', 'expected.patch');
      writeFileSync(file, patch);
      git('apply', '--binary', '--cached', '--', file);
      assert.equal(git('write-tree'), git('rev-parse', head + '^{tree}'));
      return {
        run,
        task,
        reviewer,
        turn,
        base,
        head,
        branch,
        sha256,
        pull: pull.number,
        comment: comment.id,
        tree: git('write-tree'),
        forge: 'disposable local fixture'
      };
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  }
  private save(journal: Journal) {
    writeFileSync(this.journal + '.tmp', JSON.stringify(journal), { mode: 0o600 });
    renameSync(this.journal + '.tmp', this.journal);
  }
  private drop(key: Lost) {
    if (this.lost.delete(key)) {
      this.dropped.push(key);
      throw new Error('Fixture discarded the accepted ' + key + ' acknowledgement.');
    }
  }
  remote = (target: PullRequestConfig) => {
    assert.deepEqual(target, this.config);
    return this.bare;
  };
  request = async (address: string, init: RequestInit) => {
    this.requests++;
    const url = new URL(address),
      c = this.config,
      repo = { id: c.repositoryId, full_name: c.repository };
    assert.equal(url.origin, 'https://api.github.com');
    const path = url.pathname,
      method = init.method;
    const payload = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const token = new Headers(init.headers).get('authorization')?.replace(/^Bearer /, '');
    if (this.revoked) return Response.json({}, { status: 403 });
    const slug = 'fixture-publisher';
    if (
      (path === '/app' && method === 'GET') ||
      (path === '/app/installations/' + c.installationId + '/access_tokens' && method === 'POST')
    ) {
      const [header, claims, sig] = token!.split('.');
      assert.equal(JSON.parse(Buffer.from(header!, 'base64url').toString()).alg, 'RS256');
      assert.equal(JSON.parse(Buffer.from(claims!, 'base64url').toString()).iss, String(c.appId));
      assert(verify('RSA-SHA256', Buffer.from(header + '.' + claims), this.publicKey, Buffer.from(sig!, 'base64url')));
      if (path === '/app') return Response.json({ id: c.appId, slug });
      const checking = payload.permissions.pull_requests === 'read';
      const checkout = checking && payload.permissions.contents === 'read';
      const actions = payload.permissions.actions;
      if (actions) assert(['read','write'].includes(actions));
      assert.deepEqual(payload, {
        repository_ids: [c.repositoryId],
        permissions: actions ? {actions,pull_requests:'read'} : checkout ? {contents:'read',pull_requests:'read'} : checking ? { pull_requests:'read', checks:'read', statuses:'read' } :
          { contents: 'write', pull_requests: 'write', ...(this.issue && payload.permissions.issues && {issues:'read'}) }
      });
      return Response.json({ token: actions ? 'workflow-'+actions : checking ? 'disposable-read' : 'disposable-installation', permissions: payload.permissions }, { status: 201 });
    }
    if (token === 'disposable-read' || token === 'workflow-read') assert.equal(method,'GET');
    else if (token === 'workflow-write' && method==='POST') assert(path.endsWith('/rerun-failed-jobs'));
    else assert(token === 'disposable-installation' || token==='workflow-write');
    if (decodeURIComponent(path) === '/users/' + slug + '[bot]' && method === 'GET')
      return Response.json({ id: c.botUserId, login: slug + '[bot]', type: 'Bot' });
    if (path === '/installation/repositories' && method === 'GET')
      return Response.json({ total_count: 1, repositories: [repo] });
    const prefix = '/repos/' + c.repository + '/';
    assert(path.startsWith(prefix));
    const route = decodeURIComponent(path.slice(prefix.length));
    const branchSha = (ref: string) => {
      try {
        return this.git('rev-parse', '--verify', 'refs/heads/' + ref);
      } catch {
        return null;
      }
    };
    if (route.startsWith('git/ref/heads/') && method === 'GET') {
      const ref = route.slice('git/ref/heads/'.length),
        sha = branchSha(ref);
      if (sha && ref.endsWith('/work')) this.drop('branch');
      return sha
        ? Response.json({ ref: 'refs/heads/' + ref, object: { type: 'commit', sha } })
        : Response.json({}, { status: 404 });
    }
    const journal = this.snapshot();
    if (route.startsWith('actions/')) {
      assert(token==='workflow-read' || token==='workflow-write');
      const w=journal.workflow;
      if(!w) return Response.json({}, {status:404});
      const item={id:w.id,workflow_id:804,path:'.github/workflows/browser.yml',event:'pull_request',
        run_number:17,run_attempt:w.attempt,head_sha:w.head,head_branch:w.branch,
        status:w.result?'completed':'in_progress',conclusion:w.result,repository:repo,head_repository:repo,
        pull_requests:[{number:w.number,id:1000+w.number}]};
      if (method==='GET' && route==='actions/runs/'+w.id) return Response.json(item);
      if (method==='GET' && route==='actions/workflows/804/runs') {
        assert.equal(url.searchParams.get('head_sha'),w.head);
        assert.equal(url.searchParams.get('branch'),w.branch);
        assert.equal(url.searchParams.get('event'),'pull_request');
        return Response.json({total_count:1,workflow_runs:[item]});
      }
      if(method==='POST' && route==='actions/runs/'+w.id+'/rerun-failed-jobs') {
        assert.equal(token,'workflow-write'); assert.equal(w.attempt,1); assert(['failure','timed_out'].includes(w.result!));
        w.attempt++; w.submissions++; w.result=null; this.save(journal);
        if(this.loseWorkflowReceipt) {this.loseWorkflowReceipt=false; throw Error('Fixture lost the accepted workflow retry acknowledgement.');}
        return new Response(null,{status:201});
      }
      return Response.json({}, {status:404});
    }
    if (this.issue && route === 'issues/' + this.issue.number && method === 'GET')
      return Response.json({ ...this.issue, url: address });
    const pull = (p: Pull) => ({
      id: 1000 + p.number,
      ...p,
      merged: journal.follow?.[p.number]?.merged ?? false,
      user: { id: p.author },
      head: { ref: p.head, sha: branchSha(p.head), repo },
      base: { ref: p.base, sha: branchSha(p.base), repo }
    });
    if (token === 'disposable-read') {
      for (const p of journal.pulls) {
        const data = journal.follow?.[p.number] ?? {}, base = 'pulls/' + p.number;
        const url = 'https://api.github.com' + prefix + base;
        const head = branchSha(p.head);
        if (route === base+'/reviews') return Response.json(data.reviewHead ? [{id:930,state:'CHANGES_REQUESTED',user:{id:731},
          body:'Please reproduce the reported regression on this commit.',submitted_at:'2026-01-01T00:00:00Z',commit_id:data.reviewHead,pull_request_url:url}] : []);
        if (route === base+'/comments') return Response.json(data.inline ? [{id:931,user:{id:731},updated_at:'2026-01-01T00:01:00Z',pull_request_url:url,commit_id:head}] : []);
        if (route === 'commits/'+head+'/check-runs') {
          const w=journal.workflow;
          return Response.json({check_runs:[{id:941,head_sha:head,name:'calendar regression',status:'completed',conclusion:data.fail?'failure':'success'},
            ...(w?.head===head?[{id:946,head_sha:head,name:'browser runner',status:w.result?'completed':'in_progress',conclusion:w.result}]:[])]});
        }
        if (route === 'commits/'+head+'/statuses') return Response.json([]);
      }
    }
    if (route === 'pulls' && method === 'GET') {
      assert.equal(url.searchParams.get('state'), 'all');
      return Response.json(
        journal.pulls
          .filter(
            (p) =>
              url.searchParams.get('head') === c.repository.split('/')[0] + ':' + p.head &&
              url.searchParams.get('base') === p.base
          )
          .map(pull)
      );
    }
    if (route === 'pulls' && method === 'POST') {
      assert(payload.draft && branchSha(payload.head) && branchSha(payload.base));
      const p: Pull = { ...payload, number: journal.pulls.length + 1, author: c.botUserId, state: 'open' };
      journal.pulls.push(p);
      this.save(journal);
      this.drop('pull');
      return Response.json(pull(p), { status: 201 });
    }
    const detail = route.match(/^pulls\/(\d+)$/);
    if (detail && method === 'GET') {
      const p = journal.pulls.find((p) => p.number === Number(detail[1]));
      return p ? Response.json(pull(p)) : Response.json({}, { status: 404 });
    }
    const issue = route.match(/^issues\/(\d+)\/comments$/);
    assert(issue, 'Unexpected fixture endpoint ' + route);
    const number = Number(issue[1]);
    assert(journal.pulls.some((p) => p.number === number));
    if (method === 'GET') {
      const start = (Number(url.searchParams.get('page')) - 1) * 100;
      return Response.json(
        journal.comments
          .filter((c) => c.number === number)
          .slice(start, start + 100)
          .map((c) => c.comment)
      );
    }
    assert.equal(method, 'POST');
    const comment: Comment = { id: 1001 + journal.comments.length, body: payload.body, user: { id: c.botUserId } };
    journal.comments.push({ number, comment });
    this.save(journal);
    this.drop('comment');
    return Response.json(comment, { status: 201 });
  };
}
