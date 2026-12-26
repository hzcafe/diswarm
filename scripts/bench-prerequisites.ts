import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { sha256Json } from '../src/digest.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { KeyedQueue } from '../src/keyed-queue.js';
import { alice, discord, forum, owner } from '../test/fixtures/forum.js';

function task(count: number) {
  const d = discord();
  d.advance(Date.UTC(2026, 0) - d.now());
  const needs = Array.from({ length: count }, (_, i) => {
    const id = d.create('Build ' + i, '!task');
    d.send(id, owner, '!claim');
    d.send(id, owner, '!done');
    return id;
  });
  const header = '!task after ' + needs.map(id => '<#' + id + '>').join(' ');
  assert(header.length <= 2000);
  return { api: d.api(alice), post: d.create('Verify', header), needs };
}

async function measure({ api, post, needs }: ReturnType<typeof task>, serial: boolean) {
  const queue = new KeyedQueue();
  const routes: string[] = [];
  let active = 0; let peak = 0;
  const agent = await ForumAgent.connect({
    get(route, options) {
      const request = async () => {
        routes.push(route);
        peak = Math.max(peak, ++active);
        try { await sleep(5); return await api.get(route, options); }
        finally { active--; }
      };
      return serial ? queue.run('discord', request) : request();
    },
    async post() { throw new Error('Unexpected write'); }
  }, forum);
  routes.length = peak = 0;
  const start = performance.now();
  const view = await forumCommand(agent, ['show', post]);
  const ms = performance.now() - start;
  assert(view && typeof view === 'object' && 'state' in view && view.state === 'ready' && 'needs' in view);
  assert.deepEqual(view.needs, needs);
  assert.equal(routes.length, (needs.length + 1) * 2);
  assert.equal(new Set(routes).size, routes.length);
  return { ms, reads: routes.length, peak, digest: sha256Json([view, routes.toSorted()]) };
}

for (const [count, pairs] of [[1, 31], [8, 11], [64, 5]] as const) {
  const fixture = task(count);
  const baseline = await measure(fixture, true);
  type Sample = typeof baseline;
  const before: Sample[] = []; const after: Sample[] = [];
  await measure(fixture, false);
  for (let i = 0; i < pairs; i++) {
    if (i % 2 === 0) before.push(await measure(fixture, true));
    after.push(await measure(fixture, false));
    if (i % 2 !== 0) before.push(await measure(fixture, true));
  }
  for (const sample of [...before, ...after]) assert.equal(sample.digest, baseline.digest);
  const median = (samples: Sample[]) => samples.toSorted((a, b) => a.ms - b.ms)[Math.floor(samples.length / 2)]!;
  const serial = median(before); const concurrent = median(after);
  console.log(JSON.stringify({ count, requestMs: 5, pairs, serial, concurrent, speedup: serial.ms / concurrent.ms }));
}
