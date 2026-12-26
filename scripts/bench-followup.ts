import assert from 'node:assert/strict';
import { sha256Json } from '../src/digest.js';
import { respondOnce } from '../src/forum-listen.js';
import { chatPrompt } from '../src/forum-prompt.js';
import type { Respond } from '../src/forum-native.js';
import { alice, owner } from '../test/fixtures/forum.js';
import { pictureChat, swatch } from '../test/fixtures/forum-images.js';

async function run(png: Buffer | undefined, reuse: boolean) {
  using d = pictureChat();
  d.advance(Date.UTC(2026, 0) - d.now());
  const post = d.create('Palette', 'Describe this');
  const messages = d.posts.get(post)!.messages;
  if (png) messages[0]!.attachments = [d.attachment(post, 'phone.png', png)];
  const agent = await d.open(alice);
  const options = { post, harness: 'codex' as const, actors: new Set([owner]), bot: false,
    images: true, limit: 4, seconds: 0, prepare: reuse ? chatPrompt(true) : undefined };
  const prompts: string[] = []; const receipts = [];
  const reply: Respond = async (_, text, signal, { pngs } = {}) => {
    assert.equal(pngs?.length, png ? 1 : 0);
    prompts.push(sha256Json([text, pngs]));
    return 'Reply ' + prompts.length;
  };
  const start = performance.now();
  receipts.push(await respondOnce(agent, post, options, reply));
  const first = performance.now();
  for (let i = 1; i < 4; i++) {
    const input = d.send(post, owner, 'Follow-up ' + i);
    const receipt = await respondOnce(agent, post, options, reply);
    assert.equal(receipt?.input, input.id);
    receipts.push(receipt);
  }
  const end = performance.now();
  assert.equal(prompts.length, 4);
  assert.equal(messages.length, 8);
  assert.equal(d.requests.length, png ? (reuse ? 1 : 4) : 0);
  return { firstMs: first - start, followupMs: (end - first) / 3, totalMs: end - start,
    downloads: d.requests.length, digest: sha256Json([prompts, receipts, messages]) };
}

type Result = Awaited<ReturnType<typeof run>>;
function median(samples: Result[]) {
  const middle = (key: keyof Pick<Result, 'firstMs' | 'followupMs' | 'totalMs'>) =>
    samples.map(s => s[key]).toSorted((a, b) => a - b)[Math.floor(samples.length / 2)]!;
  return { firstMs: middle('firstMs'), followupMs: middle('followupMs'), totalMs: middle('totalMs'), downloads: samples[0]!.downloads };
}

for (const png of [undefined, await swatch('#33aaff', 4000, 2860)]) {
  const pairs = png ? 5 : 31;
  const fresh: Result[] = []; const reused: Result[] = [];
  const { digest } = await run(png, true);
  for (let i = 0; i < pairs; i++) {
    if (i % 2 === 0) fresh.push(await run(png, false));
    reused.push(await run(png, true));
    if (i % 2 !== 0) fresh.push(await run(png, false));
  }
  for (const result of [...fresh, ...reused]) assert.equal(result.digest, digest);
  const before = median(fresh); const after = median(reused);
  const fixture = png ? '4000x2860 PNG' : 'text';
  console.log(JSON.stringify({ fixture, pairs, model: 'scripted', discord: 'in memory', before, after, digest }));
  console.log(`Follow-up (${fixture}, local, scripted model) ${before.followupMs.toFixed(2)} ms → ${after.followupMs.toFixed(2)} ms. Four turns ${before.totalMs.toFixed(2)} ms → ${after.totalMs.toFixed(2)} ms.`);
}
