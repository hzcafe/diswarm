import { z } from 'zod';
import { sha256Hex } from './digest.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { Factory, FactoryConflict, type FactoryEvent, type FactoryItem } from './factory.js';
import type { FactoryWorkflow } from './factory-ci.js';
import type { DeploymentEvent } from './factory-deployments.js';
import type { FactoryFeedback } from './factory-feedback.js';
import type { FactoryConfig, FactoryRepo } from './factory-config.js';
import type { IssueReport } from './factory-triage.js';

type Fields = Record<string, unknown>;
const object = (v: unknown): Fields =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Fields) : {};
class InvalidPayload extends Error {}
function read<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new InvalidPayload();
  return result.data;
}
const githubId = z.int().positive();
const text = z.string(), nullableText = text.nullable();
const nonempty = (max: number) => text.min(1).max(max);
const gitHash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const commit = text.regex(gitHash), nullableCommit = commit.nullable();
const optionalHeadRef = nonempty(1024).optional(), environmentName = nonempty(255);
const date = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/).transform(Date.parse).pipe(githubId);
const author = z.object({ id: githubId, login: nonempty(128) });
const optionalAuthor = author.nullish();
const reference = z.object({ id: githubId, number: githubId });
const subjectFields = reference.extend({ title: nonempty(2048), user: author, created_at: date, updated_at: date });
const inlineLocation = z.object({ path: nonempty(4096), line: githubId.nullable(), side: z.enum(['LEFT', 'RIGHT']).nullable(), parent: githubId.nullable() });
const associations = z.custom<unknown[]>(Array.isArray);
const workflowFields = z.object({
  id: githubId, run_number: githubId, workflow_id: githubId, run_attempt: githubId, head_sha: commit, path: nonempty(1024),
  status: z.literal('completed'), created_at: date, updated_at: date, pull_requests: associations
});
const deploymentFields = z.object({ id: githubId, sha: commit, ref: nonempty(1024), created_at: date });
const deploymentRun = z.object({ id: githubId, head_sha: commit, pull_requests: associations });

function matches(v: unknown, repo: FactoryRepo) {
  const r = object(v);
  return (
    r.id === repo.repositoryId && typeof r.full_name === 'string' && r.full_name.toLowerCase() === repo.repository
  );
}

async function authentic(path: string, bytes: Buffer, signature: Buffer) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.size < 1 ||
      stat.size > 8192 ||
      (typeof process.getuid === 'function' && (stat.uid !== process.getuid() || stat.mode & 0o077))
    )
      throw Error('Factory secret file unavailable');
    const content = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(content);
    if (bytesRead !== stat.size) throw Error('Factory secret file changed');
    let end = bytesRead;
    if (content[end - 1] === 10) {
      end--;
      if (content[end - 1] === 13) end--;
    }
    if (!end) throw Error('Factory secret file empty');
    return timingSafeEqual(createHmac('sha256', content.subarray(0, end)).update(bytes).digest(), signature);
  } finally {
    await handle.close();
  }
}

const actions = {
  issues: ['opened', 'edited', 'closed', 'reopened'],
  pull_request: ['opened', 'edited', 'closed', 'reopened', 'synchronize']
};
function feedback(
  name: 'issue_comment' | 'pull_request_review' | 'pull_request_review_comment',
  p: Fields,
  repo: FactoryRepo
): FactoryFeedback | undefined {
  const review = name === 'pull_request_review';
  const fromPull = name !== 'issue_comment';
  const action = p.action;
  if (
    typeof action !== 'string' ||
    !(review ? ['submitted', 'edited', 'dismissed'] : ['created', 'edited', 'deleted']).includes(action)
  )
    return;
  const subject = object(fromPull ? p.pull_request : p.issue);
  if (!fromPull && !subject.pull_request) return;
  if (fromPull && (!matches(object(subject.base).repo, repo) || !matches(object(subject.head).repo, repo)))
    return;
  const record = object(review ? p.review : p.comment);
  const { number, id: subjectId } = read(reference, subject);
  const opened = read(date, subject.created_at), objectId = read(githubId, record.id);
  const sender = read(githubId, object(p.sender).id), user = read(optionalAuthor, record.user);
  if (
    !fromPull &&
    String(object(subject.pull_request).url).toLowerCase() !==
      'https://api.github.com/repos/' + repo.repository + '/pulls/' + number
  )
    throw new InvalidPayload();
  if (p.number !== undefined && p.number !== number) throw new InvalidPayload();
  const created = read(date, review ? record.submitted_at : record.created_at);
  const changed = record.updated_at == null ? created : read(date, record.updated_at);
  if (created < opened || changed < created) throw new InvalidPayload();
  const common = {
    objectId, number, opened, changed, action, sender,
    authorId: user?.id ?? null, author: user?.login ?? null,
    body: read(text, record.body ?? ''),
    previous: read(nullableText, object(object(p.changes).body).from ?? null)
  };
  if (name === 'issue_comment')
    return { ...common, kind: 'comment', prId: null, head: null, location: undefined, state: 'comment' };
  if (name === 'pull_request_review_comment') {
    const location = read(inlineLocation, {
      path: record.path, line: record.line ?? record.original_line ?? null,
      side: record.side ?? null, parent: record.in_reply_to_id ?? null
    });
    const revision = record.line == null && location.line !== null ? record.original_commit_id : record.commit_id;
    return { ...common, kind: 'inline', prId: subjectId, head: read(nullableCommit, revision ?? null), location, state: 'comment' };
  }
  const state = String(record.state).toLowerCase();
  const allowedStates = action === 'dismissed' ? ['dismissed'] : ['approved', 'changes_requested', 'commented'];
  if (action === 'edited') allowedStates.push('dismissed');
  if (!allowedStates.includes(state)) throw new InvalidPayload();
  return {
    ...common, kind: 'review', prId: subjectId, head: read(nullableCommit, record.commit_id ?? null),
    location: undefined, state,
    ...(subject.user && typeof subject.title === 'string' && subject.updated_at && subject.state && object(subject.head).sha
      ? { subject: parseSubject(p, repo, true) } : {})
  };
}

// A deployment can refer to an earlier commit than the PR head, so only a workflow run passes a head to compare.
function pullAssociations(values: unknown[], repo: FactoryRepo, workflowHead?: string) {
  const pulls = [];
  for (const value of values) {
    const pr = object(value), head = object(pr.head);
    if (object(head.repo).id !== repo.repositoryId || object(object(pr.base).repo).id !== repo.repositoryId) continue;
    if (workflowHead !== undefined && head.sha !== workflowHead) continue;
    read(commit, head.sha);
    const { number, id: externalId } = read(reference, pr);
    pulls.push({ number, externalId });
  }
  return pulls;
}

function workflow(p: Fields, repo: FactoryRepo): FactoryWorkflow | undefined {
  if (p.action !== 'completed') return;
  const raw = object(p.workflow_run), conclusion = String(raw.conclusion);
  if (!['success', 'failure', 'timed_out', 'startup_failure'].includes(conclusion) ||
      object(raw.head_repository).id !== repo.repositoryId) return;
  const run = read(workflowFields, raw);
  if (run.updated_at < run.created_at) throw new InvalidPayload();
  const pulls = pullAssociations(run.pull_requests, repo, run.head_sha);
  if (!pulls.length) return;
  return {
    pulls,
    workflowId: run.workflow_id,
    path: run.path,
    runId: run.id,
    runNumber: run.run_number,
    attempt: run.run_attempt,
    head: run.head_sha,
    conclusion,
    created: run.created_at,
    completed: run.updated_at
  };
}

function deployment(status: boolean, p: Fields, repo: FactoryRepo): DeploymentEvent | undefined {
  if (p.action !== 'created' || (!status && p.deployment_status !== undefined)) return;
  const d = object(p.deployment),
    s = object(p.deployment_status),
    report = status ? s : d;
  const data = read(deploymentFields, d);
  const base = 'https://api.github.com/repos/' + repo.repository, url = base + '/deployments/' + data.id;
  const same = (value: unknown, expected: string) => typeof value === 'string' && value.toLowerCase() === expected;
  const sender = read(githubId, object(p.sender).id);
  const actor = report.creator == null ? sender : read(githubId, object(report.creator).id);
  const environment = read(environmentName, report.environment || d.environment);
  const reported = read(date, report.created_at), created = data.created_at;
  if (!same(d.repository_url, base) || !same(d.url, url) || reported < created) throw new InvalidPayload();
  const statusId = status ? read(githubId, s.id) : 0, state = status ? String(s.state) : 'requested';
  if (status && (!same(s.deployment_url, url) || !same(s.repository_url, base) ||
      !same(s.url, url + '/statuses/' + statusId) ||
      !['pending', 'waiting', 'queued', 'in_progress', 'success', 'failure', 'error', 'inactive'].includes(state)))
    throw new InvalidPayload();
  const { ref, sha } = data;
  let runId: number | null = null, explicit = false;
  let branch = ref.startsWith('refs/heads/') ? ref.slice(11) : null;
  let pulls: DeploymentEvent['pulls'] = [];
  if (p.workflow_run != null) {
    const raw = object(p.workflow_run), run = read(deploymentRun, raw);
    if (!same(raw.url, base + '/actions/runs/' + run.id)) throw new InvalidPayload();
    const foreign = raw.head_repository != null && object(raw.head_repository).id !== repo.repositoryId;
    explicit = foreign || run.pull_requests.length > 0;
    if (!foreign && run.head_sha === sha) {
      runId = run.id;
      if (!ref.startsWith('refs/') && raw.head_branch === ref && !gitHash.test(ref)) branch = ref;
      pulls = pullAssociations(run.pull_requests, repo);
    }
  }
  const link = typeof s.environment_url==='string' ? URL.parse(s.environment_url) : null;
  return {
    deploymentId: data.id,
    environmentUrl: link?.protocol==='https:' && !link.username && !link.password && link.href.length<=512 ? link.href : null,
    statusId,
    sha,
    ref,
    branch,
    environment,
    state,
    created,
    reported,
    actor,
    run: runId,
    explicit,
    pulls
  };
}

function workItem(name: keyof typeof actions, p: Fields, repo: FactoryRepo): FactoryEvent | undefined {
  if (typeof p.action !== 'string' || !actions[name].includes(p.action)) return;
  const pull = name === 'pull_request',
    item = object(p[pull ? 'pull_request' : 'issue']);
  if (!pull && (item.pull_request || p.comment)) return;
  if (pull && (p.review || p.comment || p.review_thread)) return;
  const sender = read(githubId, object(p.sender).id);
  const snapshot = parseSubject(p, repo, pull);
  if (!snapshot) return;
  let report: IssueReport | undefined;
  if (!pull && repo.triageCheckout && 'body' in item) {
    const changes = object(p.changes);
    const body = item.body === null ? '' : item.body;
    const oldBody = 'body' in changes ? object(changes.body).from : body;
    const oldTitle = 'title' in changes ? object(changes.title).from : snapshot.title;
    if (typeof body !== 'string' || body.length > 131072 || typeof oldTitle !== 'string' ||
        (oldBody !== null && typeof oldBody !== 'string')) throw new InvalidPayload();
    report = { body, ...(('title' in changes || 'body' in changes) &&
      { previous: { title: oldTitle, body: oldBody ?? '' } }) };
  }
  return {
    sender,
    action: p.action,
    ...(report && { report }),
    ...(pull && p.action === 'synchronize' && p.after === snapshot.head && typeof p.before === 'string'
      ? { before: p.before }
      : {}),
    item: snapshot
  };
}
function parseSubject(p: Fields, repo: FactoryRepo, pull: boolean): FactoryItem | undefined {
  const item = object(p[pull ? 'pull_request' : 'issue']);
  const data = read(subjectFields, item);
  if (data.updated_at < data.created_at || !['open', 'closed'].includes(String(item.state)) ||
      (p.number !== undefined && p.number !== data.number)) throw new InvalidPayload();
  let head: string | null = null;
  let headRef:string|undefined;
  if (pull) {
    if (!matches(object(item.base).repo, repo)) throw new InvalidPayload();
    const h = object(item.head);
    if (!matches(h.repo, repo)) return;
    head = read(commit, h.sha);
    headRef = optionalHeadRef.safeParse(h.ref).data;
  }
  return {
    kind: pull ? 'pull' : 'issue',
    externalId: data.id,
    number: data.number,
    title: data.title,
    state:
      item.state === 'open'
        ? 'open'
        : pull && (item.merged === true || date.safeParse(item.merged_at).success)
          ? 'merged'
          : 'closed',
    head,
    ...(headRef && {headRef}),
    created: data.created_at,
    updated: data.updated_at,
    author: data.user.login,
    authorId: data.user.id
  };
}

export function serveFactory(factory: Factory, config: FactoryConfig) {
  const result = (status: number) => new Response(null, { status });
  const pending = new Set<Promise<Response>>();
  async function receive(req: Request) {
    if (new URL(req.url).pathname !== '/github') return result(404);
    if (req.method !== 'POST') return result(405);
    const id = req.headers.get('x-github-delivery')?.toLowerCase(),
      name = req.headers.get('x-github-event');
    const hex = /^sha256=([a-f0-9]{64})$/.exec(req.headers.get('x-hub-signature-256') ?? '')?.[1];
    if (!hex || !id || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) || !name) return result(403);
    try {
      const raw = Buffer.from(await req.arrayBuffer()),
        signature = Buffer.from(hex, 'hex');
      let p: Fields;
      try {
        p = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)));
      } catch {
        return result(400);
      }
      const installation = object(p.installation);
      if (!githubId.safeParse(installation.id).success) return result(403);
      const grant = name === 'installation' || name === 'installation_repositories';
      const candidates = config.repositories.filter(
        (r) => r.installationId === installation.id && (grant || matches(p.repository, r))
      );
      const keys = new Map<string, boolean | null>();
      const valid: FactoryRepo[] = [];
      for (const repo of candidates) {
        if (!keys.has(repo.webhookSecretFile)) {
          try {
            keys.set(repo.webhookSecretFile, await authentic(repo.webhookSecretFile, raw, signature));
          } catch {
            keys.set(repo.webhookSecretFile, null);
          }
        }
        if (keys.get(repo.webhookSecretFile)) valid.push(repo);
      }
      const unreadable = [...keys.values()].includes(null);
      if (!valid.length) return result(unreadable ? 503 : 403);
      const digest = sha256Hex(raw);
      if (grant) {
        const all = name === 'installation';
        if (
          typeof p.action !== 'string' ||
          !(all ? ['created', 'deleted', 'suspend', 'unsuspend'] : ['added', 'removed']).includes(p.action)
        )
          return result(204);
        read(githubId, installation.app_id);
        const available = ['created', 'unsuspend', 'added'].includes(p.action);
        const changed = date.safeParse(installation.updated_at).data ?? (!available ? Date.now() : undefined);
        if (changed === undefined) return result(422);
        const listed = available ? p.repositories_added : p.repositories_removed;
        if (
          !all &&
          (!Array.isArray(listed) ||
            !Array.isArray(p.repositories_removed) ||
            !Array.isArray(p.repositories_added))
        )
          throw new InvalidPayload();
        for (const repo of valid) {
          // GitHub can omit the removed IDs when an installation changes from all to selected.
          const ambiguous =
            !all &&
            p.repository_selection === 'selected' &&
            Array.isArray(p.repositories_removed) &&
            !p.repositories_removed.length &&
            (!available || (Array.isArray(p.repositories_added) && !p.repositories_added.length));
          if (
            all ||
            ambiguous ||
            (Array.isArray(listed) &&
              listed.some((r) => (available ? matches(r, repo) : object(r).id === repo.repositoryId)))
          )
            factory.observeGrant(
              repo,
              all ? 'installation' : 'repository',
              available && !ambiguous,
              changed,
              id,
              digest
            );
        }
      } else if (name === 'issues' || name === 'pull_request') {
        const repo = valid[0]!;
        const event = workItem(name, p, repo);
        if (event) await factory.receive(repo, event, id, digest);
      } else if (name === 'deployment' || name === 'deployment_status') {
        const repo=valid[0]!, event=deployment(name==='deployment_status',p,repo);
        if(event) await factory.receive(repo,event,id,digest);
      } else if (name === 'workflow_run') {
        const repo = valid[0]!;
        const event = workflow(p, repo);
        if (event) await factory.receive(repo, event, id, digest);
      } else if (name === 'issue_comment' || name === 'pull_request_review' || name === 'pull_request_review_comment') {
        const repo = valid[0]!;
        const event = feedback(name, p, repo);
        if (event) await factory.receive(repo, event, id, digest);
      }
      return result(unreadable ? 503 : 204);
    } catch (error) {
      if (error instanceof FactoryConflict) return result(409);
      if (error instanceof InvalidPayload) return result(422);
      return result(503);
    }
  }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: config.port,
    maxRequestBodySize: 25 * 1024 * 1024,
    fetch(req) {
      const response = receive(req);
      pending.add(response);
      void response.then(
        () => pending.delete(response),
        () => pending.delete(response)
      );
      return response;
    }
  });
  return {
    port: server.port!,
    async close() {
      await server.stop(true);
      await Promise.allSettled([...pending]);
    }
  };
}
