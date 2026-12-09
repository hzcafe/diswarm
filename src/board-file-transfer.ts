import { boardBearer } from './board-agent-access.js';
import { boundedBody } from './bounded-stream.js';
import { verifyHistoryFile } from './msgboard-bundle.js';
import { link, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { BoardDirectMessages } from './board-direct-messages.js';

export async function dmUpload(req: Request, dm: BoardDirectMessages) {
  try {
    const token = boardBearer(req.headers.get('authorization'));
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

function downloadKind(action: string, subcommand = '') {
  if (['file', 'recovery-file', 'publication-receipts'].includes(action)) return 'raw';
  if (action === 'participant-picture' || (['dm', 'inbox'].includes(action) && subcommand === 'file') ||
      (action === 'space' && ['file', 'export-history', 'picture'].includes(subcommand))) return 'verified';
}

type BoardOutput = { kind: 'json' } | { kind: 'raw' | 'verified'; path: string };
export function boardOutput(action: string, subcommand: string | undefined, path?: string): BoardOutput {
  const kind = downloadKind(action, subcommand);
  if (kind && path) return { kind, path };
  if (kind || path) throw Error('Use --output PATH with board file, dm file, inbox file, space file, space export-history, participant-picture, space picture, recovery-file or publication-receipts');
  return { kind: 'json' };
}

export function boardFileResponse(bytes: Uint8Array, hash?: string) {
  const headers = new Headers();
  if (hash === undefined) headers.set('content-type', 'application/octet-stream');
  else {
    headers.set('x-diswarm-sha256', hash);
    headers.set('x-diswarm-size', String(bytes.byteLength));
    headers.set('cache-control', 'private, no-store');
  }
  return new Response(new Uint8Array(bytes), { headers });
}

export async function writeBoardOutput(response: Response, output: BoardOutput) {
  if (output.kind === 'json') return JSON.stringify(await response.json(), null, 2);
  const { path } = output;
  if (output.kind === 'raw') {
    const bytes = new Uint8Array(await response.arrayBuffer());
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
    return JSON.stringify({ path, bytes: bytes.byteLength });
  }
  const sha = response.headers.get('x-diswarm-sha256');
  const length = response.headers.get('x-diswarm-size') ?? response.headers.get('content-length');
  if (!sha || !/^[0-9a-f]{64}$/.test(sha) || !length || !/^[0-9]+$/.test(length))
    throw Error('Missing file integrity receipt.');
  const scratch = await mkdtemp(join(dirname(resolve(path)), '.diswarm-download-'));
  try {
    const file = join(scratch, 'file');
    await (await open(file, 'wx', 0o600)).close();
    await Bun.write(file, response);
    await verifyHistoryFile(file, sha, Number(length));
    await link(file, path);
    return JSON.stringify({ path, bytes: Number(length), sha256: sha });
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
