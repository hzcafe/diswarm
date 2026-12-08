import { sha256Hex } from './digest.js';
import type { Options, PermissionResult, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

type Sdk = typeof import('@anthropic-ai/claude-agent-sdk');

/** Loads the Agent SDK on first use and starts queries with the configured Claude Code executable. */
export function claudeSdkModule(configured?: string) {
  let sdk: Promise<Sdk> | undefined;
  const load = () => sdk ??= import('@anthropic-ai/claude-agent-sdk');
  // A compiled release cannot resolve the SDK's bundled CLI, so it uses `claude` from PATH.
  const executable = configured ?? (import.meta.path.startsWith('/$bunfs') ? Bun.which('claude') ?? undefined : undefined);
  return {
    load,
    async query(prompt: AsyncIterable<SDKUserMessage>, options: Options): Promise<Query> {
      return (await load()).query({ prompt, options: { ...options, ...(executable ? { pathToClaudeCodeExecutable: executable } : {}) } });
    },
  };
}

/** Async input stream for the SDK's streaming-input mode. */
export class Inbox implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private wake?: () => void;
  private closed = false;
  push(message: SDKUserMessage): void { if (!this.closed) { this.items.push(message); this.wake?.(); } }
  close(): void { this.closed = true; this.wake?.(); }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (this.items.length) yield this.items.shift()!;
      if (this.closed) return;
      await new Promise<void>(resolve => { this.wake = resolve; });
      this.wake = undefined;
    }
  }
}

/** A turn continued after a bridge restart that then worked this long was not what brought the bridge down, so the count of restarts in a row starts again. */
export const restartSettledMs = 10 * 60_000;
/** The SDK's live usage query. Its name says it may change, so callers treat a missing or failing one as no answer. */
export const experimentalUsage = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET';
export function denyPermission(message: string): PermissionResult {
  return { behavior: 'deny', message };
}

type Uuid = `${string}-${string}-${string}-${string}-${string}`;
/** A deterministic RFC 4122-shaped ID. The seed names what it identifies, so a retry reuses the ID. */
export function seededUuid(seed: string): Uuid {
  const h = sha256Hex(seed);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
