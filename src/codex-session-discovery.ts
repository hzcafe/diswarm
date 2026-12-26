import { loadedThreadIds, readSessionUsage, readThread, RpcError } from './codex.js';
import type { Store } from './store.js';
import { isSwarmWorker } from './swarm-provider.js';
import { connectedAt, type AccountRateLimits, type Binding, type CodexPort, type Delivery, type Thread } from './types.js';
import { usageCard } from './usage.js';

export interface DiscoveryHost {
  codex: CodexPort;
  store: Store;
  eligible(thread: Thread): boolean;
  log(text: string): void;
}

async function canDiscover(host: DiscoveryHost, start: Thread, loaded: Map<string, Thread>): Promise<boolean> {
  const seen = new Set<string>();
  let thread = start;
  while (thread.parentThreadId && !isSwarmWorker(thread)) {
    if (seen.has(thread.id)) return false;
    seen.add(thread.id);
    const parentId = thread.parentThreadId;
    thread = loaded.get(parentId) ?? await readThread(host.codex, parentId);
    loaded.set(parentId, thread);
  }
  return !isSwarmWorker(thread) || Boolean(host.store.binding(thread.id));
}

export function checkAttachable({ thread, binding, eligible, owned }: { thread: Thread; binding: Binding | undefined; eligible: boolean; owned: boolean }) {
  if (!eligible) throw new Error('This project is outside the configured projectRoots');
  if (thread.ephemeral) throw new Error('This Codex session is ephemeral. Linking requires a session with persistent turn history.');
  if (!binding && isSwarmWorker(thread)) throw new Error('The launching board links this worker to its session post');
  if (binding && !owned) throw new Error('This session belongs to a different harness.');
}

/** A swarm worker session that may open a session post. */
export function workerSessionAllowed(thread: Thread): boolean {
  return !thread.id.includes('/') && isSwarmWorker(thread) && !thread.ephemeral && !thread.parentThreadId;
}

/** The loaded Codex sessions that may be linked from this bridge. */
export async function discoverableSessions(host: DiscoveryHost): Promise<Thread[]> {
  const loaded = new Map<string, Thread>();
  for await (const threadId of loadedThreadIds(host.codex)) {
    try {
      const thread = await readThread(host.codex, threadId);
      loaded.set(thread.id, thread);
    } catch (error) { host.log(`Cannot inspect ${threadId}: ${String(error)}`); }
  }
  const result: Thread[] = [];
  // A snapshot, because the ancestry walk adds the parents it reads to the map.
  const candidates = Array.from(loaded.values());
  for (const thread of candidates) {
    if (thread.ephemeral || !host.eligible(thread)) continue;
    try { if (await canDiscover(host, thread, loaded)) result.push(thread); }
    catch (error) { host.log(`Cannot inspect ancestry for ${thread.id}: ${String(error)}`); }
  }
  return result;
}

/** What Codex says this session cost. It reports nothing for accounts without a billing route, and older daemons lack the request. */
async function sessionCost(host: DiscoveryHost, binding: Binding) {
  try {
    const threadUsage = await readSessionUsage(host.codex, binding.threadId);
    const billed = threadUsage?.nativeUsageUsdMicros; const estimated = threadUsage?.estimatedUsageUsdMicros;
    if (typeof billed === 'number') return { usd: billed / 1e6, estimate: false };
    if (typeof estimated === 'number') return { usd: estimated / 1e6, estimate: true, note: 'Estimated by Codex, not a bill' };
  } catch (error) { host.log(`Cannot read session cost: ${String(error)}`); }
  return undefined;
}

async function accountLimits(host: DiscoveryHost): Promise<{ limits: AccountRateLimits | null; unavailable?: string }> {
  if (!host.codex.connected) return { limits: null, unavailable: 'Codex is reconnecting. Run `/diswarm usage` again shortly.' };
  const epoch = host.codex.epoch;
  try {
    const response = await host.codex.request<AccountRateLimits>('account/rateLimits/read', { excludeResetCreditDetails: true });
    if (!connectedAt(host.codex, epoch)) throw new Error('Codex reconnected during the usage read');
    return { limits: response };
  } catch (error) {
    host.log(`Cannot read account limits: ${String(error)}`);
    return { limits: null, unavailable: error instanceof RpcError && error.code === -32601
      ? 'Account limits are not available from this Codex daemon.'
      : 'Account limits are unavailable for this connection. Try `/diswarm usage` again shortly.' };
  }
}

/** The usage card for the account, and for a session when one is given. */
export async function codexUsage(host: DiscoveryHost, binding?: Binding): Promise<Delivery> {
  const session = binding ? host.store.tokenUsage(binding.threadId) : undefined;
  const { limits, unavailable } = await accountLimits(host);
  return usageCard(limits, session, unavailable, undefined, binding && limits ? await sessionCost(host, binding) : undefined);
}
