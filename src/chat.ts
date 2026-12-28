import type { ThreadChannel } from 'discord.js';

export async function* messagesAfter(
  channel: ThreadChannel, after: string, { cache = false, active = () => true }: { cache?: boolean; active?: () => boolean } = {}
) {
  while (active()) {
    const page = await channel.messages.fetch({ after, limit: 100, cache });
    const start = BigInt(after);
    const ordered = [...page.values()].toSorted((a, b) => Number(BigInt(a.id) - BigInt(b.id)));
    for (const message of ordered) {
      if (BigInt(message.id) <= start) continue;
      after = message.id;
      yield message;
    }
    if (page.size < 100) return;
    if (BigInt(after) === start) throw new Error('Discord message history did not advance.');
  }
}

/** True for an explicit Discord 404 with this code. An access or network failure says nothing about deletion. */
export function discordNotFound(error: unknown, code: number): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code
    && 'status' in error && error.status === 404;
}

/** The HTTP status a Discord REST error carries, when it carries one. */
export function discordStatus(error: unknown): number | undefined {
  return typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number' ? error.status : undefined;
}

/** Discord reports generic invalid forms for both JSON and multipart requests. */
export function uploadRejected(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (
    ('status' in error && error.status === 413)
    || ('code' in error && [40005, 50045, 50046, 50146].includes(Number(error.code))));
}

/** Payload rejections require a changed message; network/access failures remain retryable. */
export function invalidDelivery(error: unknown): boolean {
  return uploadRejected(error) || (typeof error === 'object' && error !== null
    && 'code' in error && [50006, 50035].includes(Number(error.code)));
}

export function temporaryDiscordFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ('status' in error && (error.status === 429 || Number(error.status) >= 500)) return true;
  if ('code' in error && ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN',
    'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET'].includes(String(error.code))) return true;
  return 'name' in error && ['AbortError', 'TimeoutError'].includes(String(error.name));
}

export class MissingThreadError extends Error {
  constructor(readonly channelId: string) { super(`Discord thread ${channelId} was deleted`); }
}

export class InactiveBoardPost extends Error {
  static readonly code = 'board_post_inactive';
}

export class MissingMessageError extends Error {
  constructor(readonly channelId: string, readonly messageId: string) { super(`Discord message ${messageId} was deleted`); }
}
