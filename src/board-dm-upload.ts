import { basename } from 'node:path';
import type { BoardDirectMessages } from './board-direct-messages.js';

export async function boundedBody(req: Pick<Request, 'headers' | 'body'>, limit: number) {
  const size = req.headers.get('content-length');
  if (size && Number(size) > limit) throw Error('Upload exceeds the configured size limit.');
  const reader = req.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  let length = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > limit) throw Error('Upload exceeds the configured size limit.');
      chunks.push(value);
    }
    return Buffer.concat(chunks, length);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export async function dmUpload(req: Request, dm: BoardDirectMessages) {
  try {
    const token = req.headers.get('authorization')?.match(/^Bearer ([\w-]{43})$/)?.[1];
    if (!token || req.method !== 'POST') throw Error('Board file unavailable.');
    const raw = req.headers.get('x-diswarm-message');
    if (!raw || raw.length > 24000) throw Error('Invalid file details.');
    const { id, version, request, text, name, replyTo } = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (![id, version, request, text, name].every((v) => typeof v === 'string') || !name || name.length > 256)
      throw Error('Invalid file details.');
    return Response.json(
      await dm.sendFile(
        { credential: token },
        id,
        version,
        request,
        text,
        name,
        (limit) => boundedBody(req, limit),
        replyTo
      )
    );
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : 'Board file unavailable.' }, { status: 400 });
  }
}
export async function uploadDMFile(
  unix: string,
  token: string,
  args: string[],
  file: string,
  request: string,
  signal?: AbortSignal
) {
  const [, verb, id, version, text = '', reply] = args;
  if (verb !== 'send' || !id || !version || args.length > 6 || file === '-')
    throw Error('Use dm send ID AUDIENCE [MESSAGE [REPLY_POSITION]] --file PATH.');
  const metadata = {
    id,
    version,
    request,
    text,
    name: basename(file),
    replyTo: reply === undefined ? undefined : Number(reply)
  };
  const res = await fetch('http://localhost/dm/attachment', {
    unix,
    method: 'POST',
    signal,
    headers: {
      authorization: 'Bearer ' + token,
      'x-diswarm-message': Buffer.from(JSON.stringify(metadata)).toString('base64url')
    },
    body: Bun.file(file)
  });
  if (!res.ok) throw Error((await res.json().catch(() => null))?.error ?? 'DM upload failed (' + res.status + ').');
  return JSON.stringify(await res.json(), null, 2);
}
