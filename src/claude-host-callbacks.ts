import type { CanUseTool, OnElicitation } from '@anthropic-ai/claude-agent-sdk';
import type { Params } from './claude-host-wire.js';

export interface Callbacks { canUseTool?: CanUseTool; onElicitation?: OnElicitation }

/**
 * Answers given but not yet confirmed by the host. They outlive the bridge, since a decision made
 * just before a restart is otherwise asked again after it, when its approval is already closed.
 */
export interface SavedAnswers {
  get(id: string): unknown;
  set(id: string, result: unknown): void;
  forget(id: string): void;
}

export function memoryAnswers(): SavedAnswers {
  const answers = new Map<string, unknown>();
  return { get: id => answers.get(id), set: (id, result) => answers.set(id, result), forget: id => answers.delete(id) };
}

const answerKey = (id: string) => 'claude-host:answer:' + id;
export function metaAnswers(store: { getMeta(key: string): string | null; setMeta(key: string, value: string): void }): SavedAnswers {
  return {
    get: id => { const saved = store.getMeta(answerKey(id)); return saved ? JSON.parse(saved) : undefined; },
    set: (id, result) => store.setMeta(answerKey(id), JSON.stringify(result ?? null)),
    forget: id => store.setMeta(answerKey(id), ''),
  };
}

/** The host's callbacks, answered by the bridge's own `canUseTool` and `onElicitation`. */
export class HostCallbacks {
  private readonly inflight = new Map<string, AbortController>();
  /** Callbacks Claude Code withdrew. One still waiting in line is then skipped. */
  private readonly withdrawn = new Set<string>();

  constructor(private readonly callbacks: Callbacks, private readonly answers: SavedAnswers,
    private readonly send: (id: string, result: unknown) => Promise<void>) {}

  private async decide(kind: unknown, args: Params, signal: AbortSignal): Promise<unknown> {
    if (kind === 'canUseTool') return this.callbacks.canUseTool?.(args.tool, args.input, { ...args.options, signal });
    if (kind === 'onElicitation') return this.callbacks.onElicitation?.(args.request, { ...args.options, signal });
    return undefined;
  }

  async ask(id: string, kind: unknown, args: Params): Promise<void> {
    if (this.inflight.has(id) || this.withdrawn.has(id)) return;
    const abort = new AbortController();
    this.inflight.set(id, abort);
    try {
      const saved = this.answers.get(id);
      const result = saved === undefined ? (await this.decide(kind, args, abort.signal)) ?? null : saved;
      if (abort.signal.aborted) return;
      this.answers.set(id, result);
      await this.send(id, result);
      this.answers.forget(id);
    } catch { /* The host asks again when the bridge reattaches. */ }
    finally { this.inflight.delete(id); }
  }

  /** Returns the work that closes a withdrawn request's card, to run in line with events, or nothing when it is under way. */
  withdraw(id: string, kind: unknown, args: Params): (() => void) | undefined {
    if (this.withdrawn.has(id)) return undefined;
    this.withdrawn.add(id);
    this.answers.forget(id);
    const running = this.inflight.get(id);
    if (running) { running.abort(); return undefined; }
    // Asking with a signal already aborted closes the card a previous bridge opened for this request.
    return () => { void this.decide(kind, args, AbortSignal.abort()).catch(() => {}); };
  }
}
