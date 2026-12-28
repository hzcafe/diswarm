import { z } from 'zod';
import { bridgeTurn, messageUuid, type ClaudeCore, type SessionState } from './claude-sdk-state.js';
import { endedResponseReceipt, endedResponseStates } from './store-schema.js';
import type { Binding } from './types.js';
import type { UsageContinuation } from './usage-continuations.js';

/** The epoch of the bridge's view of a hosted query, kept so a reattached bridge answers the same approvals and inputs. */
const epochMeta = 'claude-sdk:epoch:';
/** Prompts the bridge made itself, such as steers and goal-card commands. No Discord input records them. */
const promptsMeta = 'claude-sdk:prompts:';
const savedPrompts = z.array(z.object({ uuid: z.string(), kind: z.enum(['input', 'steer']), inputId: z.string(), quiet: z.boolean() }));

export interface Resumed { epoch: string; pending: SessionState['pending']; latest?: SessionState['latest']; resumed: boolean }

/** Keep the bridge's own prompts of a hosted session, so a bridge that reattaches finds the cards they answer on. */
export function savePrompts(core: ClaudeCore, live: SessionState): void {
  if (!core.sdk.host) return;
  const prompts = [...live.pending].filter(([, p]) => p.kind === 'steer' || p.inputId.startsWith(bridgeTurn))
    .map(([uuid, p]) => ({ uuid, kind: p.kind, inputId: p.inputId, quiet: core.quiet.has(p.inputId) }));
  core.store.setMeta(promptsMeta + live.key, JSON.stringify(prompts.slice(-50)));
}

function restorePrompts(core: ClaudeCore, threadId: string, pending: SessionState['pending']): void {
  let prompts: z.infer<typeof savedPrompts> = [];
  try { prompts = savedPrompts.catch([]).parse(JSON.parse(core.store.getMeta(promptsMeta + threadId) || '[]')); } catch { /* Nothing kept. */ }
  for (const p of prompts) {
    pending.set(p.uuid, { kind: p.kind, inputId: p.inputId });
    if (p.quiet) core.quiet.add(p.inputId);
  }
}

/**
 * What a bridge knew of a query the host kept running while the bridge was away: the inputs it sent
 * under the saved epoch whose cards have not ended, its own prompts, and a continuation it dispatched. A fresh query gets a fresh epoch.
 */
function hostedSession(core: ClaudeCore, threadId: string, resumed: { running: boolean; wait: UsageContinuation | null }): Resumed {
  const { store } = core;
  const saved = resumed.running ? store.getMeta(epochMeta + threadId) : undefined;
  const epoch = saved || crypto.randomUUID();
  store.setMeta(epochMeta + threadId, epoch);
  const pending: SessionState['pending'] = new Map();
  if (!saved) { store.setMeta(promptsMeta + threadId, ''); return { epoch, pending, resumed: false }; }
  let latest: SessionState['latest'];
  const ended = store.db.query<unknown, string[]>(endedResponseReceipt);
  for (const input of store.inputs(threadId)) {
    if (input.queueId !== epoch || ended.get('harness-reply:' + input.id, ...endedResponseStates)) continue;
    latest = { uuid: messageUuid(input.id), cursor: input.id };
    pending.set(latest.uuid, { kind: 'input', inputId: input.id });
  }
  restorePrompts(core, threadId, pending);
  const { wait } = resumed;
  if (wait?.phase === 'dispatched') {
    pending.set(wait.token, { kind: 'input', inputId: wait.inputId });
    latest = { uuid: wait.token, cursor: wait.cursor };
  }
  return { epoch, pending, resumed: true, ...(latest && { latest }) };
}

/** A session the host runs is no other process's, so only a fresh one is checked against Claude's own registry. */
export async function openedSession(core: ClaudeCore, binding: Binding, wait: UsageContinuation | null): Promise<Resumed> {
  const { host } = core.sdk;
  const running = (await host?.running())?.has(binding.threadId) ?? false;
  if (!running && await core.sdk.openElsewhere(core.nativeIn(binding))) throw new Error('This Claude session is open in another Claude process.');
  return host ? hostedSession(core, binding.threadId, { running, wait }) : { epoch: crypto.randomUUID(), pending: new Map(), resumed: false };
}

/** Inputs sent under this epoch that did not reach the host, such as ones still in the inbox when the last bridge stopped. */
export function unreceived(core: ClaudeCore, live: SessionState, received: Set<string>): string[] {
  return [...live.pending].filter(([uuid, p]) => p.kind === 'input' && !p.inputId.startsWith(bridgeTurn) && !received.has(uuid)
    && ['submitting', 'queued'].includes(core.store.input(p.inputId)?.state ?? '')).map(([, p]) => p.inputId);
}
