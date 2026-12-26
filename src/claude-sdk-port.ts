import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Options, Query, SDKSessionInfo, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { claudeSdkModule } from './claude-query.js';
import type { ClaudeSdkConfig } from './harness-config.js';

export const claudeSdkHarness = { id: 'claude-sdk', name: 'Claude Code SDK' } as const;

/** The subset of `@anthropic-ai/claude-agent-sdk` this harness uses. Tests supply a fake. */
export interface ClaudeSdkPort {
  query(prompt: AsyncIterable<SDKUserMessage>, options: Options): Promise<Query>;
  listSessions(options: { limit: number }): Promise<SDKSessionInfo[]>;
  /** True when another live Claude process has this session open. */
  openElsewhere(sessionId: string): Promise<boolean>;
  /** The uuids of the user messages in a session's saved history. */
  received(sessionId: string, cwd: string): Promise<Set<string>>;
  /** Copy a saved session into a new one, as Claude Code's own fork does. No model turn runs. */
  fork(sessionId: string, cwd: string, title: string): Promise<string>;
}

/** Claude's own process registry: `<config dir>/sessions/<pid>.json`. Undocumented, so used only as a guard. */
export async function openInClaudeProcess(sessionId: string): Promise<boolean> {
  const dir = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'sessions');
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    try {
      const entry = JSON.parse(await readFile(join(dir, name), 'utf8'));
      if (entry?.sessionId !== sessionId || !Number.isSafeInteger(entry.pid) || entry.pid === process.pid) continue;
      process.kill(entry.pid, 0);
      return true;
    } catch { /* An unreadable entry or an exited process: go on to the next entry. */ }
  }
  return false;
}

export function claudeSdkPort(config: ClaudeSdkConfig): ClaudeSdkPort {
  const sdk = claudeSdkModule(config.executable);
  const { load } = sdk;
  return {
    query: (prompt, options) => sdk.query(prompt, options),
    async listSessions(options) { return (await load()).listSessions(options); },
    openElsewhere: openInClaudeProcess,
    async received(sessionId, cwd) {
      const messages = await (await load()).getSessionMessages(sessionId, { dir: cwd });
      return new Set(messages.filter(m => m.type === 'user').map(m => m.uuid));
    },
    async fork(sessionId, cwd, title) { return (await (await load()).forkSession(sessionId, { dir: cwd, title })).sessionId; },
  };
}
