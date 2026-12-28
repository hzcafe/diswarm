// Disposable custom ticket service. All provider traffic stays on loopback.
// Run via diswarm board connect with the ticket-desk installation.
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { board } from '@vercel/board';

const [lane, task, sha] = process.argv.slice(2);
assert(lane && task && sha && /^[a-f0-9]{64}$/.test(sha));
const client = board().as(null);
const key = 'ticket-desk';
  const destination = key + ':reviews';
const nonce = randomBytes(24);
  const timestamp = String(Math.floor(Date.now() / 1000));
const eventId = 'review-' + task;
const text = 'Private provider receipt ' + task + ' ' + sha;
const payload = JSON.stringify({ eventId, text, author: 'scripted-reviewer', ticket: task });
const sign = (when: string, body: string) =>
  createHmac('sha256', nonce)
    .update(when + '.' + body)
    .digest();
const webhook = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  maxRequestBodySize: 8192,
  async fetch(request) {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/webhooks/' + key)
      {return new Response(null, { status: 404 });}
    const raw = await request.text();
      const when = request.headers.get('x-ticket-timestamp') ?? '';
      const signature = request.headers.get('x-ticket-signature') ?? '';
    if (
      !/^\d{10}$/.test(when) ||
      Math.abs(Date.now() / 1000 - Number(when)) > 300 ||
      !/^[a-f0-9]{64}$/.test(signature) ||
      !timingSafeEqual(sign(when, raw), Buffer.from(signature, 'hex'))
    )
      {return new Response(null, { status: 401 });}
    const ticket = JSON.parse(raw);
    if (
      ![ticket.eventId, ticket.author, ticket.ticket, ticket.text].every((v) => typeof v === 'string' && v.length > 0)
    )
      {return new Response(null, { status: 400 });}
    await client.inboxPush(key, [
      {
        id: ticket.eventId,
        raw: ticket,
        event: {
          kind: 'message',
          channel: key + ':inbound',
          thread: key + ':inbound:' + ticket.ticket,
          subthread: null,
          message: ticket.eventId,
          isRoot: true,
          text: ticket.text,
          context: null,
          author: {
            id: key + ':user:' + ticket.author,
            name: ticket.author,
            handle: ticket.author,
            avatar: null,
            isBot: false
          }
        }
      }
    ]);
    return new Response(null, { status: 204 });
  }
});
const remote = new Map<string, string>();
let deliveries = 0;
  let lookups = 0;
const ticketServer = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const id = new URL(request.url).pathname;
    if (!id.startsWith('/reviews/') || !/^\/reviews\/[a-f0-9]{64}$/.test(id))
      {return new Response(null, { status: 404 });}
    if (request.method === 'GET') {
      lookups++;
      return remote.has(id) ? new Response(remote.get(id)) : new Response(null, { status: 404 });
    }
    if (request.method !== 'PUT') return new Response(null, { status: 405 });
    const content = await request.text();
    if (remote.has(id) && remote.get(id) !== content) return new Response(null, { status: 409 });
    if (!remote.has(id)) {
      deliveries++;
      remote.set(id, content);
      // The ticket service committed the post, but the connector lost the response.
      return new Response(null, { status: 503 });
    }
    return new Response(null, { status: 204 });
  }
});
try {
  await client.register({ watch: {}, sync: [{ key, platform: 'tickets' }] });
  const send = (signature: string) =>
    fetch(new URL('/webhooks/' + key, webhook.url), {
      method: 'POST',
      headers: { 'x-ticket-signature': signature, 'x-ticket-timestamp': timestamp },
      body: payload
    });
  const originalSig = sign(timestamp, payload).toString('hex');
  assert.equal((await send('0'.repeat(64))).status, 401);
  assert.deepEqual(await client.inboxNext(key), []);
  assert.equal((await send(originalSig)).status, 204);
  assert.equal((await send(originalSig)).status, 204);
  const [next] = await client.inboxNext(key);
  assert(next && next.event.kind === 'message');
  const event = next.event;
  const input = {
    op: 'post' as const,
    from: key,
    author: event.author,
    channel: lane,
    text: event.text,
    noSync: true,
    origin: {
      channel: event.channel,
      thread: event.thread,
      subthread: event.subthread,
      message: event.message,
      context: event.context
    },
    id: eventId
  };
  const message = (await client.syncImport(input)).message;
  assert(message);
  assert.equal((await client.syncImport(input)).message, message);
  assert.equal((await client.syncFind({ post: eventId })).message, message);
  await client.inboxAck(key, next.id, { lease: next.lease });
  assert.deepEqual(await client.inboxNext(key), []);
  await client.sync(message, destination);

  // The delivery identity survives process restart because it depends only on committed identities.
  const deliveryId = createHash('sha256')
    .update(JSON.stringify([task, message, destination]))
    .digest('hex');
  const address = new URL('/reviews/' + deliveryId, ticketServer.url);
  const target = { thread: destination + ':' + deliveryId, message: deliveryId };
  const deliver = async () => {
    if ((await client.syncCopies([message]))[message]?.[destination]) return;
    const body = (await client.thread(message)).message.text;
    const existing = await fetch(address);
    if (existing.status === 404) {
      const response = await fetch(address, { method: 'PUT', body });
      if (!response.ok) throw new Error('Ticket delivery response unavailable');
    } else {
      assert(existing.ok);
      assert.equal(await existing.text(), body);
    }
    await client.syncReceipt({ kind: 'message', message, target: destination, external: target });
  };
  await assert.rejects(deliver(), /response unavailable/);
  await deliver();
  await deliver();
  assert.equal(deliveries, 1);
  assert.equal(lookups, 2);
  assert.deepEqual((await client.syncCopies([message]))[message]?.[destination], target);
  console.log(
    JSON.stringify({
      message,
      task,
      sha256: sha,
      destination,
      delivery: deliveryId,
      external: target,
      deliveries,
      lookups,
      rawEvents: (await client.inbox(key)).length
    })
  );
} finally {
  await Promise.all([webhook.stop(true), ticketServer.stop(true)]);
}
