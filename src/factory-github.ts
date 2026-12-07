import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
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
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
function timestamp(v: unknown) {
  if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(v)) return;
  const ms = Date.parse(v);
  if (Number.isFinite(ms) && ms > 0) return ms;
}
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
class InvalidPayload extends Error {}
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
  const number = subject.number,
    opened = timestamp(subject.created_at),
    objectId = record.id;
  const sender = object(p.sender).id,
    author = object(record.user);
  if (!positive(number) || !positive(subject.id) || !positive(objectId) || !positive(sender) || !opened)
    throw new InvalidPayload();
  if (
    !fromPull &&
    String(object(subject.pull_request).url).toLowerCase() !==
      'https://api.github.com/repos/' + repo.repository + '/pulls/' + number
  )
    throw new InvalidPayload();
  if (p.number !== undefined && p.number !== number) throw new InvalidPayload();
  const created = timestamp(review ? record.submitted_at : record.created_at);
  const changed = record.updated_at == null ? created : timestamp(record.updated_at);
  if (!created || !changed || created < opened || changed < created) throw new InvalidPayload();
  if (
    record.user != null &&
    (!positive(author.id) || typeof author.login !== 'string' || !author.login || author.login.length > 128)
  )
    throw new InvalidPayload();
  let location: FactoryFeedback['location'];
  let commit = record.commit_id;
  if (name === 'pull_request_review_comment') {
    const line = record.line ?? record.original_line ?? null,
      parent = record.in_reply_to_id ?? null;
    const side = record.side ?? null;
    if (
      typeof record.path !== 'string' ||
      !record.path ||
      record.path.length > 4096 ||
      (line !== null && !positive(line)) ||
      (parent !== null && !positive(parent)) ||
      (side !== null && side !== 'LEFT' && side !== 'RIGHT')
    )
      throw new InvalidPayload();
    location = { path: record.path, line, side, parent };
    if (record.line == null && line !== null) commit = record.original_commit_id;
  }
  const head = fromPull ? (commit ?? null) : null;
  if (head !== null && (typeof head !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)))
    throw new InvalidPayload();
  const state = review ? String(record.state).toLowerCase() : 'comment';
  if (
    review &&
    (action === 'dismissed'
      ? state !== 'dismissed'
      : !['approved', 'changes_requested', 'commented'].includes(state) &&
        !(action === 'edited' && state === 'dismissed'))
  )
    throw new InvalidPayload();
  const body = record.body ?? '',
    previous = object(object(p.changes).body).from ?? null;
  if (typeof body !== 'string' || (previous !== null && typeof previous !== 'string'))
    throw new InvalidPayload();
  return {
    ...(review && subject.user && typeof subject.title==='string' && subject.updated_at && subject.state && object(subject.head).sha
      ? {subject: parseSubject(p,repo,true)} : {}),
    kind: review ? 'review' : fromPull ? 'inline' : 'comment',
    objectId,
    number,
    prId: fromPull ? subject.id : null,
    opened,
    changed,
    action,
    state,
    authorId: positive(author.id) ? author.id : null,
    author: typeof author.login === 'string' ? author.login : null,
    sender,
    head,
    body,
    previous,
    location
  };
}

function workflow(p: Fields, repo: FactoryRepo): FactoryWorkflow | undefined {
  if (p.action !== 'completed') return;
  const run = object(p.workflow_run);
  if (!['success', 'failure', 'timed_out', 'startup_failure'].includes(String(run.conclusion))) return;
  if (object(run.head_repository).id !== repo.repositoryId) return;
  const created = timestamp(run.created_at),
    completed = timestamp(run.updated_at);
  if (
    run.status !== 'completed' ||
    !positive(run.id) ||
    !positive(run.run_number) ||
    !positive(run.workflow_id) ||
    !positive(run.run_attempt) ||
    !created ||
    !completed ||
    completed < created ||
    typeof run.head_sha !== 'string' ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(run.head_sha) ||
    typeof run.path !== 'string' ||
    !run.path.length ||
    run.path.length > 1024 ||
    !Array.isArray(run.pull_requests)
  )
    throw new InvalidPayload();
  const pulls = [];
  for (const association of run.pull_requests) {
    const pr = object(association),
      head = object(pr.head);
    if (
      head.sha !== run.head_sha ||
      object(head.repo).id !== repo.repositoryId ||
      object(object(pr.base).repo).id !== repo.repositoryId
    )
      continue;
    if (!positive(pr.number) || !positive(pr.id)) throw new InvalidPayload();
    pulls.push({ number: pr.number, externalId: pr.id });
  }
  if (!pulls.length) return;
  return {
    pulls,
    workflowId: run.workflow_id,
    path: run.path,
    runId: run.id,
    runNumber: run.run_number,
    attempt: run.run_attempt,
    head: run.head_sha,
    conclusion: String(run.conclusion),
    created,
    completed
  };
}

function deployment(status: boolean, p: Fields, repo: FactoryRepo): DeploymentEvent | undefined {
  if (p.action !== 'created' || (!status && p.deployment_status !== undefined)) return;
  const d = object(p.deployment),
    s = object(p.deployment_status),
    report = status ? s : d;
  const base = 'https://api.github.com/repos/' + repo.repository,
    url = base + '/deployments/' + d.id;
  const same = (value: unknown, expected: string) =>
    typeof value === 'string' && value.toLowerCase() === expected;
  const commit = (value: unknown): value is string =>
    typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
  const created = timestamp(d.created_at),
    reported = timestamp(report.created_at);
  const actor = report.creator == null ? object(p.sender).id : object(report.creator).id;
  const env = report.environment || d.environment,
    ref = d.ref;
  if (
    !positive(d.id) ||
    !commit(d.sha) ||
    typeof ref !== 'string' ||
    !ref ||
    ref.length > 1024 ||
    !same(d.repository_url, base) ||
    !same(d.url, url) ||
    !positive(object(p.sender).id) ||
    !positive(actor) ||
    !created ||
    !reported ||
    reported < created ||
    typeof env !== 'string' ||
    !env ||
    env.length > 255
  )
    throw new InvalidPayload();
  if (
    status &&
    (!positive(s.id) ||
      !same(s.deployment_url, url) ||
      !same(s.repository_url, base) ||
      !same(s.url, url + '/statuses/' + s.id) ||
      !['pending', 'waiting', 'queued', 'in_progress', 'success', 'failure', 'error', 'inactive'].includes(
        String(s.state)
      ))
  )
    throw new InvalidPayload();
  const run = object(p.workflow_run);
  let runId: number | null = null,
    explicit = false,
    branch = ref.startsWith('refs/heads/') ? ref.slice(11) : null;
  const pulls: DeploymentEvent['pulls'] = [];
  if (p.workflow_run != null) {
    if (
      !positive(run.id) ||
      !same(run.url, base + '/actions/runs/' + run.id) ||
      !commit(run.head_sha) ||
      !Array.isArray(run.pull_requests)
    )
      throw new InvalidPayload();
    explicit = run.pull_requests.length > 0;
    if (run.head_repository != null && object(run.head_repository).id !== repo.repositoryId) {
      explicit = true;
    } else if (run.head_sha === d.sha) {
      runId = run.id;
      if (!ref.startsWith('refs/') && run.head_branch === ref && !commit(ref)) branch = ref;
      for (const value of run.pull_requests) {
        const pr = object(value),
          head = object(pr.head);
        if (
          object(head.repo).id !== repo.repositoryId ||
          object(object(pr.base).repo).id !== repo.repositoryId
        )
          continue;
        if (!positive(pr.id) || !positive(pr.number) || !commit(head.sha)) throw new InvalidPayload();
        pulls.push({ number: pr.number, externalId: pr.id });
      }
    }
  }
  const link = typeof s.environment_url==='string' ? URL.parse(s.environment_url) : null;
  return {
    deploymentId: d.id,
    environmentUrl: link?.protocol==='https:' && !link.username && !link.password && link.href.length<=512 ? link.href : null,
    statusId: status ? Number(s.id) : 0,
    sha: d.sha,
    ref,
    branch,
    environment: env,
    state: status ? String(s.state) : 'requested',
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
  const sender = object(p.sender).id;
  if (!positive(sender)) throw new InvalidPayload();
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
  const author = object(item.user),
    created = timestamp(item.created_at),
    updated = timestamp(item.updated_at);
  if (
    !positive(item.number) ||
    !positive(item.id) ||
    !positive(author.id) ||
    typeof author.login !== 'string' ||
    !author.login.length ||
    author.login.length > 128 ||
    typeof item.title !== 'string' ||
    !item.title.length ||
    item.title.length > 2048 ||
    !created ||
    !updated ||
    updated < created ||
    !['open', 'closed'].includes(String(item.state)) ||
    (p.number !== undefined && p.number !== item.number)
  )
    throw new InvalidPayload();
  let head: string | null = null;
  let headRef:string|undefined;
  if (pull) {
    if (!matches(object(item.base).repo, repo)) throw new InvalidPayload();
    const h = object(item.head);
    if (!matches(h.repo, repo)) return;
    if (typeof h.sha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(h.sha))
      throw new InvalidPayload();
    head = h.sha;
    if (typeof h.ref==='string' && h.ref.length>0 && h.ref.length<=1024) headRef=h.ref;
  }
  return {
    kind: pull ? 'pull' : 'issue',
    externalId: item.id,
    number: item.number,
    title: item.title,
    state:
      item.state === 'open'
        ? 'open'
        : pull && (item.merged === true || timestamp(item.merged_at))
          ? 'merged'
          : 'closed',
    head,
    ...(headRef && {headRef}),
    created,
    updated,
    author: author.login,
    authorId: author.id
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
      if (!positive(installation.id)) return result(403);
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
      const digest = createHash('sha256').update(raw).digest('hex');
      if (grant) {
        const all = name === 'installation';
        if (
          typeof p.action !== 'string' ||
          !(all ? ['created', 'deleted', 'suspend', 'unsuspend'] : ['added', 'removed']).includes(p.action)
        )
          return result(204);
        if (!positive(installation.app_id)) throw new InvalidPayload();
        const available = ['created', 'unsuspend', 'added'].includes(p.action);
        const changed = timestamp(installation.updated_at) ?? (!available ? Date.now() : undefined);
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
