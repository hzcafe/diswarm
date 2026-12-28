import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { BoardRequest } from './board-request.js';
import { temporaryDirectory } from './temporary-directory.js';

export const socketPath = (dir: string) => join(dir, 'board', 'agents.sock');

function errorCode(error: unknown) {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

async function createCredential(path: string) {
  await using dir = await temporaryDirectory(join(dirname(resolve(path)), '.diswarm-key-'));
  const prepared = join(dir.path, 'key');
  await writeFile(prepared, randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 });
  // Expose only a complete key. A concurrent creator can win without replacing either credential.
  try { await link(prepared, path); }
  catch (error) { if (errorCode(error) !== 'EEXIST') throw error; }
}

async function openCredential(path: string, enroll: boolean, flags: number) {
  try {
    return await open(path, flags);
  } catch (error) {
    if (!enroll || errorCode(error) !== 'ENOENT') throw error;
    await createCredential(path);
    return open(path, flags);
  }
}

export async function agentCredential(path: string, enroll: boolean) {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await openCredential(path, enroll, flags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 64)
      {throw new Error('Use a private agent credential file owned by your user (mode 0600).');}
    const token = (await handle.readFile('utf8')).trim();
    if (!/^[\w-]{43}$/.test(token)) throw new Error('Invalid agent credential file.');
    return token;
  } finally { await handle.close(); }
}

export interface SocketTransport { signal?: AbortSignal | undefined; wait?: boolean; invite?: string | undefined }

function isPoll([command = '', subcommand = '']: string[]) {
  return ['activity-poll', 'activity-wait', 'chat-wait', 'chat-read', 'presence'].includes(command) ||
    (command === 'dm' && ['read', 'wait'].includes(subcommand));
}

function socketHeaders(credential: string | undefined, invite: string | undefined) {
  return {
    'content-type': 'application/json',
    ...(invite ? { 'x-diswarm-enrollment': invite } : {}),
    ...(credential ? { authorization: 'Bearer ' + credential } : {})
  };
}

async function failure(response: Response) {
  const body: unknown = await response.json().catch(() => null);
  const error = body && typeof body === 'object' && 'error' in body ? body.error : undefined;
  return new Error(typeof error === 'string' ? error : 'Board request failed (' + response.status + ').');
}

export async function boardSocketRequest(dir: string, credential: string | undefined, payload: BoardRequest, transport: SocketTransport = {}) {
  const { signal, wait = false, invite } = transport;
  const poll = isPoll(payload.args);
  const options = {
    unix: socketPath(dir), method: 'POST', signal, timeout: wait ? false as const : undefined,
    headers: socketHeaders(credential, invite), body: JSON.stringify(payload)
  };
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetch('http://localhost/board', options);
    } catch (error) {
      // A burst of listeners can fill the Unix socket accept queue before the server receives a request.
      if (!poll || attempt >= 8 || errorCode(error) !== 'EAGAIN') throw error;
      const backoff = Math.min(1000, 20 * 2 ** attempt);
      await delay(backoff + Math.random() * backoff, undefined, { signal });
      continue;
    }
    if (!response.ok) throw await failure(response);
    return response;
  }
}
