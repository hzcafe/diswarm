import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { DefaultRestOptions, Routes, type ResponseLike, type RouteLike } from 'discord.js';
import { bob, discord, inboxBot, other } from './forum.js';

const d = discord();
for (const post of JSON.parse(readFileSync('posts.json','utf8'))) d.posts.set(post.thread.id, post);
const checkout = process.argv.includes('checkout');
const rest = d.api(checkout ? bob : inboxBot);
const reporting = process.argv.includes('report');
if (reporting || checkout) {
  const files: Record<string,string> = JSON.parse(readFileSync('files.json','utf8'));
  globalThis.fetch = Object.assign(async (input: string | Request | URL, options?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin,'https://cdn.discordapp.com');
    assert.equal(options?.headers,undefined);
    const file = files[url.pathname.split('/')[3] ?? ''];
    assert(file);
    return new Response(Buffer.from(file,'base64'));
  },globalThis.fetch);
}
const makeRequest: typeof DefaultRestOptions.makeRequest = async (url, init) => {
  assert.equal(new Headers(init.headers as HeadersInit).get('authorization'), 'Bot fixture-worker');
  const target = new URL(url);
  assert.equal(target.origin, 'https://discord.com');
  const path = target.pathname.replace('/api/v10', '') as RouteLike;
  for (const { thread } of d.posts.values()) {if (thread.owner_id === other)
    {assert(!path.includes(thread.id), 'Read an unrelated post');}}
  if (init.method === 'GET') return Response.json(await rest.get(path, { query: target.searchParams })) as unknown as ResponseLike;
  assert(!checkout, 'Checkout tried to write to Discord');
  assert(init.method === 'POST' && typeof init.body === 'string');
  if (path !== Routes.threads(process.env.DISWARM_AGENT_FORUM_ID!)) assert(JSON.parse(init.body).message_reference);
  const result = await rest.post(path, { body: JSON.parse(init.body) });
  writeFileSync('posts.json', JSON.stringify([...d.posts.values()]));
  if (reporting) return process.exit(77);
  const count = [...d.posts.values()].filter(p => p.thread.owner_id === inboxBot).reduce((n, p) => n + p.messages.length, 0);
  if (count === Number(process.env.PLAN_STOP_AFTER)) return process.exit(77);
  return Response.json(result) as unknown as ResponseLike;
};
Object.assign(DefaultRestOptions, { makeRequest });
