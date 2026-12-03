import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { Factory, FactoryConflict, type FactoryEvent } from './factory.js';
import type { FactoryConfig, FactoryRepo } from './factory-config.js';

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
function workItem(name: keyof typeof actions, p: Fields, repo: FactoryRepo): FactoryEvent | undefined {
  if (typeof p.action !== 'string' || !actions[name].includes(p.action)) return;
  const pull = name === 'pull_request',
    item = object(p[pull ? 'pull_request' : 'issue']);
  if (!pull && (item.pull_request || p.comment)) return;
  if (pull && (p.review || p.comment || p.review_thread)) return;
  const sender = object(p.sender).id,
    author = object(item.user),
    created = timestamp(item.created_at),
    updated = timestamp(item.updated_at);
  if (
    !positive(item.number) ||
    !positive(item.id) ||
    !positive(author.id) ||
    !positive(sender) ||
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
  if (pull) {
    if (!matches(object(item.base).repo, repo)) throw new InvalidPayload();
    const h = object(item.head);
    if (!matches(h.repo, repo)) return;
    if (typeof h.sha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(h.sha)) throw new InvalidPayload();
    head = h.sha;
  }
  return {
    sender,
    action: p.action,
    item: {
      kind: pull ? 'pull' : 'issue',
      externalId: item.id,
      number: item.number,
      title: item.title,
      state: item.state === 'open' ? 'open' : pull && item.merged === true ? 'merged' : 'closed',
      head,
      created,
      updated,
      author: author.login,
      authorId: author.id
    }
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
