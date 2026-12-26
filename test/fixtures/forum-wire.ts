import assert from 'node:assert/strict';
import { DefaultRestOptions, type ResponseLike } from 'discord.js';

const port = process.env.FORUM_FIXTURE_PORT; const actor = process.env.DISWARM_AGENT_BOT_ID;
assert(port && /^\d+$/.test(port) && actor);
const local = 'http://127.0.0.1:' + port;
const request = globalThis.fetch;

const rest: typeof DefaultRestOptions.makeRequest = async (url, init) => {
  const target = new URL(url);
  assert.equal(target.origin, 'https://discord.com');
  const token = new Headers(init.headers as HeadersInit).get('authorization');
  assert(token && token.startsWith('Bot fixture-'));
  const response = await request(local + target.pathname + target.search, {
    method: init.method, headers: { authorization: token }, body: init.body as BodyInit | undefined,
    redirect: 'error', signal: init.signal as AbortSignal
  });
  if (response.headers.get('x-fixture-stop') === 'committed') process.exit(77);
  return response as unknown as ResponseLike;
};
Object.assign(DefaultRestOptions, { makeRequest: rest });

globalThis.fetch = Object.assign(async (input: string | Request | URL, init?: RequestInit) => {
  const target = new URL(input instanceof Request ? input.url : input);
  if (target.origin !== 'https://cdn.discordapp.com') return request(input, init);
  assert.equal(init?.headers, undefined);
  return request(local + target.pathname, { headers: { 'x-fixture-reader': actor }, redirect: 'error', signal: init?.signal });
}, request);
