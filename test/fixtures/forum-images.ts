import assert from 'node:assert/strict';
import sharp from 'sharp';
import { discord } from './forum.js';

export const swatch = (background: string, width = 256, height = 256) =>
  sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();

export function pictureChat(onFetch?: () => void) {
  const d = discord();
  const requests: string[] = [];
  const original = globalThis.fetch;
  const attachment = (post: string, filename: string, bytes: Buffer) => {
    const id = String(400000000000000000n + BigInt(d.files.size));
    d.files.set(id, bytes);
    const url = 'https://cdn.discordapp.com/attachments/' + post + '/' + id + '/' + encodeURIComponent(filename) + '?hm=fixture-secret';
    return { id, filename, url, size: bytes.length };
  };
  globalThis.fetch = Object.assign(async (input: string | Request | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== 'https://cdn.discordapp.com') return original(input, init);
    assert.equal(init?.headers, undefined);
    assert.equal(init?.redirect, 'manual');
    const id = url.pathname.split('/')[3] ?? '';
    requests.push(id);
    onFetch?.();
    const bytes = d.files.get(id);
    assert(bytes);
    return new Response(new Uint8Array(bytes));
  }, original);
  return { ...d, attachment, requests, [Symbol.dispose]() { globalThis.fetch = original; } };
}
