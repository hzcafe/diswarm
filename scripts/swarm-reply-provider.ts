// Disposable, offline GitHub App transport used by the Factory pilot and its restart tests.
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { FixtureRepository } from './swarm-factory-fixture.js';

type Record = {
  id: number;
  body: string;
  user: { id: number };
  issue_url?: string;
  pull_request_url?: string;
  in_reply_to_id?: number;
};
export class ReplyProviderFixture {
  private readonly file: string;
  private readonly key: string;
  private tokens = new Map<string, { repo: FixtureRepository; permission: string }>();
  private data: { repo: string; path: string; comment: Record }[];
  loseResponse = false;
  rejectNext = 0;
  wrongRead = false;
  beforePostCheck?: () => void;
  constructor(
    root: string,
    private repos: FixtureRepository[]
  ) {
    this.file = join(root, 'reply-provider.json');
    this.key = join(root, 'reply-app.pem');
    if (!existsSync(this.key)) {
      const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
      writeFileSync(this.key, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), {
        mode: 0o600,
        flag: 'wx'
      });
    }
    for (const r of repos) r.config.replyApp = { appId: 79, botUserId: 7801, privateKeyFile: this.key };
    this.data = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : [];
  }
  get sent() {
    return structuredClone(this.data);
  }
  request = async (url: string, init: RequestInit): Promise<Response> => {
    const u = new URL(url),
      path = decodeURIComponent(u.pathname),
      credential = new Headers(init.headers).get('authorization')?.slice(7) ?? '';
    assert.equal(u.origin, 'https://api.github.com');
    assert.equal(init.redirect, 'error');
    const ok = (v: unknown) => Response.json(v);
    if (path === '/app' || path.endsWith('/access_tokens')) {
      const [h, p, s] = credential.split('.');
      assert(
        s &&
          p &&
          verify(
            'RSA-SHA256',
            Buffer.from(h + '.' + p),
            createPublicKey(readFileSync(this.key)),
            Buffer.from(s, 'base64url')
          )
      );
      assert.equal(JSON.parse(Buffer.from(p, 'base64url').toString()).iss, '79');
      if (path === '/app') return ok({ id: 79, slug: 'fixture-reply' });
      const body = JSON.parse(String(init.body)),
        repo = this.repos.find((r) => r.installation === Number(path.split('/')[3]));
      assert(repo);
      assert.deepEqual(body.repository_ids, [repo.id]);
      const permissions = Object.keys(body.permissions);
      assert(
        permissions.length === 1 &&
          ['issues', 'pull_requests'].includes(permissions[0]!) &&
          body.permissions[permissions[0]!] === 'write'
      );
      const token = crypto.randomUUID();
      this.tokens.set(token, { repo, permission: permissions[0]! });
      return ok({ token, permissions: { ...body.permissions, metadata: 'read' } });
    }
    const grant = this.tokens.get(credential);
    assert(grant);
    const { repo, permission } = grant;
    if (path === '/installation/repositories') return ok({ total_count: 1, repositories: [repo.identity()] });
    if (path === '/users/fixture-reply[bot]')
      return ok({ id: 7801, type: 'Bot', login: 'fixture-reply[bot]' });
    const prefix = '/repos/' + repo.config.repository;
    assert(path.startsWith(prefix + '/'));
    const api = 'https://api.github.com' + prefix,
      rel = path.slice(prefix.length);
    const issue = repo === this.repos[0];
    assert.equal(permission, issue ? 'issues' : 'pull_requests');
    if (rel === (issue ? '/issues/7' : '/pulls/7')) return ok({ number: 7, id: 1007, url: api + rel });
    if (!issue && (rel === '/pulls/comments/701' || rel === '/pulls/comments/700')) {
      this.beforePostCheck?.();
      const child = rel.endsWith('701');
      return ok({
        id: child ? 701 : 700,
        pull_request_url: api + '/pulls/7',
        ...(child && { in_reply_to_id: 700 })
      });
    }
    if (init.method === 'POST') {
      if(this.rejectNext) {
        const status=this.rejectNext;
        this.rejectNext=0;
        return new Response(null,{status});
      }
      assert(rel === '/issues/7/comments' || (!issue && rel === '/pulls/7/comments/700/replies'));
      const { body } = JSON.parse(String(init.body));
      assert(typeof body === 'string' && body.includes('<!-- diswarm:reply'));
      const comment: Record = {
        id: 2000 + this.data.filter((e) => e.repo === repo.config.repository && e.path === rel).length,
        body,
        user: { id: 7801 },
        ...(rel.includes('/pulls/')
          ? { pull_request_url: api + '/pulls/7', in_reply_to_id: 700 }
          : { issue_url: api + '/issues/7' })
      };
      this.data.push({ repo: repo.config.repository, path: rel, comment });
      writeFileSync(this.file + '.tmp', JSON.stringify(this.data), { mode: 0o600 });
      renameSync(this.file + '.tmp', this.file);
      if (this.loseResponse) {
        this.loseResponse = false;
        throw Error('Fixture lost response after commit.');
      }
      return ok(comment);
    }
    const rows = this.data.filter(
      (e) => e.repo === repo.config.repository && rel.split('/')[1] === e.path.split('/')[1]
    );
    if (rel.endsWith('/7/comments')) {
      assert.equal(u.searchParams.get('page'), '1');
      return ok(rows.map((e) => e.comment));
    }
    const record = rows.find((e) => rel.endsWith('/comments/' + e.comment.id));
    if (record) return ok({ ...record.comment, ...(this.wrongRead && { user: { id: 999 } }) });
    return new Response(null, { status: 404 });
  };
}
