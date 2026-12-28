import { expect } from 'bun:test';
import type { Options, Query, SDKMessage, SDKSessionInfo, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ClaudeSdkPort } from '../src/claude-sdk.js';

export const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
};

/** One fake `query()`: records input and control calls; the test emits SDK messages. */
export class FakeQuery {
  received: SDKUserMessage[] = [];
  calls: string[] = [];
  commands: string[] = [];
  /** What the live usage query answers. Unset, the query has no such method, as on an older SDK. */
  liveUsage?: () => Promise<unknown>;
  private readonly queue: SDKMessage[] = [];
  private wake?: () => void;
  private ended = false;
  private failure?: Error;
  constructor(readonly options: Options, prompt: AsyncIterable<SDKUserMessage>) {
    void (async () => { for await (const m of prompt) this.received.push(m); })();
  }
  emit(message: Record<string, unknown> & { type: string }) { this.queue.push(message as unknown as SDKMessage); this.wake?.(); }
  fail(error: Error) { this.failure = error; this.wake?.(); }
  async *messages(): AsyncGenerator<SDKMessage, void> {
    for (;;) {
      while (this.queue.length) yield this.queue.shift()!;
      if (this.failure) throw this.failure;
      if (this.ended) return;
      await new Promise<void>(r => { this.wake = r; });
    }
  }
  asQuery(): Query {
    const generator = this.messages();
    Object.defineProperty(generator, 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET', { get: () => this.liveUsage && ((options: unknown) => {
      this.calls.push('usage:' + JSON.stringify(options)); return this.liveUsage!(); }) });
    return Object.assign(generator, {
      interrupt: async () => { this.calls.push('interrupt'); return undefined; },
      setModel: async (m?: string) => { this.calls.push('setModel:' + m); },
      applyFlagSettings: async (s: { effortLevel?: string | null }) => { this.calls.push('effort:' + s.effortLevel); },
      supportedModels: async () => [
        { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default', description: 'Recommended', supportedEffortLevels: ['low', 'medium', 'high'] },
        { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus', description: 'Most capable', supportedEffortLevels: ['low', 'medium', 'high'] },
        { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet', description: 'Fast', supportedEffortLevels: ['low', 'high'] },
      ],
      getContextUsage: async () => ({ percentage: 12.5, maxTokens: 1_000_000 }),
      supportedCommands: async () => { this.calls.push('supportedCommands'); return this.commands.map(name => ({ name, description: '', argumentHint: '' })); },
      setPermissionMode: async (mode: string) => { this.calls.push('mode:' + mode); },
      close: () => { this.calls.push('close'); this.ended = true; this.wake?.(); },
    }) as unknown as Query;
  }
}

export function fakeSdk() {
  const queries: FakeQuery[] = [];
  const sessions: SDKSessionInfo[] = [];
  const open = new Set<string>();
  /** Message uuids the saved session history holds. */
  const history = new Set<string>();
  const forks: Array<{ from: string; cwd: string; title: string }> = [];
  const port: ClaudeSdkPort = {
    async query(prompt, options) { const q = new FakeQuery(options, prompt); queries.push(q); return q.asQuery(); },
    async listSessions() { return sessions; },
    async openElsewhere(id) { return open.has(id); },
    async received() { return history; },
    async fork(id, cwd, title) {
      const forked = id.slice(0, -4) + String(forks.length).padStart(4, '0');
      forks.push({ from: id, cwd, title });
      sessions.push({ sessionId: forked, summary: title, lastModified: Date.now(), cwd });
      return forked;
    },
  };
  return { port, queries, sessions, open, history, forks };
}
