// Standalone program run with only the published Board SDK and the connection's normal environment.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { board } from '@vercel/board';
const [lane, source, patch, digest] = process.argv.slice(2);
assert(lane && source && patch && digest);
const sdk = board().as(null);
const bytes = await Bun.file(patch).bytes();
const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
assert.equal(hash(bytes), digest);
const evidence = (await sdk.channel(lane).messages()).messages.find((m) => m.id === source);
assert(evidence?.text.includes(digest));
const file = await sdk.upload({ name: 'reviewed.patch', data: bytes });
const text = 'SDK verified patch ' + digest;
const reply = await sdk.reply(source, { text, attachments: [file], id: 'reviewed-patch' });
assert.equal((await sdk.posted('reviewed-patch')).id, reply.id);
assert.equal(reply.attachments?.[0]?.id, file.id);
const response = await fetch(process.env.BOARD_URL + '/attachments/' + file.id, {
  headers: { authorization: 'Bearer ' + process.env.BOARD_TOKEN }
});
assert.equal(response.status, 200);
assert.equal(hash(new Uint8Array(await response.arrayBuffer())), digest);
console.log(
  JSON.stringify({ reply: reply.id, file: file.id, actor: reply.by.actor, bytes: bytes.length, sha256: digest })
);
