import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Routes, type RouteLike } from 'discord.js';
import { forum, guild, type discord } from './forum.js';
import { git } from './forum-review.js';

type Fixture = ReturnType<typeof discord>;

async function payload(request: Request) {
  if (!request.headers.get('content-type')?.startsWith('multipart/')) return { body: await request.json() };
  const form = await request.formData();
  const json = form.get('payload_json');
  assert(typeof json === 'string');
  const files = [];
  for (const [name, file] of form) {
    if (name === 'payload_json') continue;
    assert(file instanceof File);
    files.push({ name: file.name, data: Buffer.from(await file.arrayBuffer()) });
  }
  return { body: JSON.parse(json), files };
}

export function forumLab(d: Fixture, failure?:(actor:string,path:string)=>number|undefined) {
  const accounts = new Map<string, {actor:string; reads:Set<string>}>();
  const directories = new Map<string, number>();
  const downloads: Array<{ actor: string; post: string; file: string }> = [];
  const writes: Array<{ actor: string; path: string; id: string; command: string }> = [];
  const faults = new Map<string, string>();
  const errors: Error[] = [];
  const corrupt = new Set<string>();

  function attachment(request: Request, path: string) {
    const actor = request.headers.get('x-fixture-reader');
    const [, , post, file] = path.split('/');
    assert(!request.headers.has('authorization') && actor && post && file);
    const bytes = d.files.get(file);
    assert(bytes && d.posts.get(post)?.messages.some(m => m.attachments.some(f => f.id === file && f.url.endsWith(path))));
    downloads.push({ actor, post, file });
    return new Response(corrupt.has(file) ? new Uint8Array(bytes.length) : Uint8Array.from(bytes));
  }

  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith('/attachments/')) return attachment(request, url.pathname);
      const account = accounts.get(request.headers.get('authorization') ?? '');
      if (!account) return new Response('Unknown fixture bot', {status: 401});
      const { actor, reads } = account;
      const api = d.api(actor, undefined, reads);
      const path = url.pathname.replace(/^\/api\/v10/, '') as RouteLike;
      if (request.method === 'GET') {
        const status = failure?.(actor,path);
        if (status) return Response.json({code:0,message:'Unavailable test route'},{status});
        if (path === Routes.guildActiveThreads(guild)) directories.set(actor, (directories.get(actor) ?? 0) + 1);
        try { return Response.json(await api.get(path, { query: url.searchParams })); }
        catch (error) {
          if (error instanceof Error && 'status' in error && error.status === 404)
            {return Response.json({code:10008, message:'Unknown message'}, {status:404});}
          throw error;
        }
      }
      assert.equal(request.method, 'POST');
      const options = await payload(request);
      const result = await api.post(path, options) as { id:string };
      const command = (options.body.message ?? options.body).content.split(/\s/, 1)[0];
      writes.push({ actor, path, id:result.id, command });
      if (faults.get(actor) === command) {
        faults.delete(actor);
        return new Response(null, {headers:{'x-fixture-stop':'committed'}});
      }
      return Response.json(result);
    },
    error(error) { errors.push(error); return new Response('Unexpected fixture request', {status:500}); }
  });

  function token(actor: string, reads = new Set<string>()) {
    const value = 'fixture-' + crypto.randomUUID();
    accounts.set('Bot ' + value, {actor, reads});
    return value;
  }
  return { token, port: server.port, directories, downloads, writes, errors, faults, corrupt,
    get reads() { return new Set([...accounts.values()].flatMap(account => [...account.reads])); },
    async [Symbol.asyncDispose]() { await server.stop(true); } };
}

type Machine = { dir:string; repo:string; reads:Set<string>; run: (args:string[]) => ReturnType<typeof launch> };

function launch(dir: string, env: Record<string, string | undefined>, args: string[]) {
  const cli = join(import.meta.dir, '../../src/cli.ts');
  const preload = join(import.meta.dir, 'forum-wire.ts');
  const child = Bun.spawn([process.execPath, '--no-env-file', '--preload', preload, cli, 'agent', ...args], {
    cwd:dir, env, stdout:'pipe', stderr:'pipe', timeout:240_000
  });
  const result = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    .then(([code, out, err]) => ({ code, out, err }));
  const stop = () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); };
  return { result, stop, child, async [Symbol.asyncDispose]() { stop(); await result; } };
}

export function machine(lab: ReturnType<typeof forumLab>, dir:string, actor:string, {source,native}: {source:string; native?:boolean}): Machine {
  mkdirSync(dir);
  const repo = join(dir,'repo'); const file = join(dir,'bot');
  git(dir,'clone','-q','--no-local','--',source,repo);
  git(repo,'remote','remove','origin');
  assert.equal(git(repo,'remote').length,0);
  const reads = new Set<string>();
  writeFileSync(file,lab.token(actor,reads),{mode:0o600});
  const env = {
    PATH:process.env.PATH, HOME:dir, TMPDIR:dir,
    DISWARM_AGENT_FORUM_ID:forum, DISWARM_AGENT_BOT_ID:actor, DISWARM_AGENT_TOKEN_FILE:file,
    FORUM_FIXTURE_PORT:String(lab.port),
    CODEX_HOME:native ? process.env.CODEX_HOME ?? join(homedir(),'.codex') : dir,
    CLAUDE_CONFIG_DIR:native ? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(),'.claude') : dir
  };
  return { dir, repo, reads, run:args => launch(dir, env, args) };
}

export async function once(host: Machine, args: string[]) {
  await using run = host.run(args);
  const { code, out, err } = await run.result;
  assert.equal(code,0,err.slice(-1200));
  return JSON.parse(out);
}
