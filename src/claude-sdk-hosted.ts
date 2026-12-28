import { messageUuid, type ClaudeCore, type SessionState } from './claude-sdk-state.js';
import type { Binding } from './types.js';
import { endedResponseReceipt, endedResponseStates } from './store-schema.js';
import type { Store } from './store.js';
import type { UsageContinuation } from './usage-continuations.js';

/** The epoch of the bridge's view of a hosted query, kept so a reattached bridge answers the same approvals and inputs. */
const epochMeta = 'claude-sdk:epoch:';

interface Resumed { epoch: string; pending: SessionState['pending']; latest?: SessionState['latest'] }

/**
 * What a bridge knew of a query the host kept running while the bridge was away: the inputs it sent
 * under the saved epoch whose cards have not ended, and a continuation it dispatched. A fresh query gets a fresh epoch.
 */
function hostedSession(store: Store, threadId: string, resumed: { running: boolean; wait: UsageContinuation | null }): Resumed {
  const saved = resumed.running ? store.getMeta(epochMeta + threadId) : undefined;
  const epoch = saved || crypto.randomUUID();
  store.setMeta(epochMeta + threadId, epoch);
  const pending: SessionState['pending'] = new Map();
  if (!saved) return { epoch, pending };
  let latest: SessionState['latest'];
  const ended = store.db.query<unknown, string[]>(endedResponseReceipt);
  for (const input of store.inputs(threadId)) {
    if (input.queueId !== epoch || ended.get('harness-reply:' + input.id, ...endedResponseStates)) continue;
    latest = { uuid: messageUuid(input.id), cursor: input.id };
    pending.set(latest.uuid, { kind: 'input', inputId: input.id });
  }
  const { wait } = resumed;
  if (wait?.phase === 'dispatched') {
    pending.set(wait.token, { kind: 'input', inputId: wait.inputId });
    latest = { uuid: wait.token, cursor: wait.cursor };
  }
  return { epoch, pending, ...(latest && { latest }) };
}

/** A session the host runs is no other process's, so only a fresh one is checked against Claude's own registry. */
export async function openedSession(core: ClaudeCore, binding: Binding, wait: UsageContinuation | null): Promise<Resumed> {
  const { host } = core.sdk;
  const running = (await host?.running())?.has(binding.threadId) ?? false;
  if (!running && await core.sdk.openElsewhere(core.nativeIn(binding))) throw new Error('This Claude session is open in another Claude process.');
  return host ? hostedSession(core.store, binding.threadId, { running, wait }) : { epoch: crypto.randomUUID(), pending: new Map() };
}
