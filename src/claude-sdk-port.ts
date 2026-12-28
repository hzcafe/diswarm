import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Options, Query, SDKMessage, SDKSessionInfo, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { claudeSdkModule } from './claude-query.js';
import type { ClaudeSdkConfig } from './harness-config.js';

export const claudeSdkHarness = { id: 'claude-sdk', name: 'Claude Code SDK' } as const;

/** The controls of a running `query()` this harness uses, so a query run by `diswarm claude-host` can stand in for one. */
export type SessionQuery = AsyncIterable<SDKMessage> & Pick<Query, 'interrupt' | 'setModel' | 'setPermissionMode' | 'applyFlagSettings'
  | 'supportedModels' | 'supportedCommands' | 'getContextUsage' | 'close'> & Partial<Pick<Query, 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'>>;

/** What the host had of a query when the bridge attached to it: whether it was already running, and the messages it was sent. */
export interface Attached { attached: boolean; received: Set<string> }

/** Queries that run in `diswarm claude-host` and outlive the bridge. */
export interface HostedQueries {
  start(): void;
  stop(): void;
  /** The session keys the host runs a query for now. */
  running(): Promise<Set<string>>;
  /** Stop following a query and leave it running in the host. */
  detach(query: SessionQuery): void;
  opened(query: SessionQuery): Attached | undefined;
}

/** The subset of `@anthropic-ai/claude-agent-sdk` this harness uses. Tests supply a fake. */
export interface ClaudeSdkPort {
  /** `key` names the Diswarm session, which a host uses to find a query it already runs. */
  query(prompt: AsyncIterable<SDKUserMessage>, options: Options, key: string): Promise<SessionQuery>;
  host?: HostedQueries;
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
