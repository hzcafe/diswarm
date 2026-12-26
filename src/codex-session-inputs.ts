import { codexInput, readThread, readTurns, RpcError, threadQueue } from './codex.js';
import { chatQuestions } from './render.js';
import { isSwarmWorker } from './swarm-provider.js';
import { fullTurnItems } from './turns.js';
import { connectedAt } from './types.js';
import { noActiveTurn, type TurnControl } from './session-harness.js';
import type { SteerStatus, Store } from './store.js';
import type { Binding, CodexPort, WorkerSteer } from './types.js';

export interface InputHost {
  codex: CodexPort;
  store: Store;
  owns(binding: Binding): boolean;
  inProject(binding: Binding): Binding | undefined;
  reconcile(binding: Binding): Promise<void>;
  log(text: string): void;
}

type Queue = ReturnType<typeof threadQueue>;
type ReadyInput = ReturnType<Store['readyInputs']>[number];

/** Discord messages and steers on their way into a Codex session. */
export class CodexInputs {
  constructor(private readonly host: InputHost) {}
  private get store() { return this.host.store; }
  /** Read through a call, since the connection can drop during any await. */
  private connected() { return this.host.codex.connected; }

  private async acceptsReply(binding: Binding) {
    if (!this.host.inProject(binding) || binding.parentThreadId || !this.connected()) return false;
    const thread = await readThread(this.host.codex, binding.threadId);
    return thread.id === binding.threadId && thread.cwd === binding.cwd && thread.status.type === 'idle' &&
      thread.canAcceptDirectInput !== false && !isSwarmWorker(thread);
  }
  async currentQuestion(binding: Binding, key: string) {
    const { codex } = this.host;
    const { threadId } = binding;
    const epoch = codex.epoch;
    if (!await this.acceptsReply(binding)) return false;
    if ((await threadQueue(codex, threadId).entries()).length) return false;
    const [latest] = (await readTurns(codex, threadId, { limit: 1, itemsView: 'full', sortDirection: 'desc' })).data;
    return connectedAt(codex, epoch) && !!latest && latest.id === binding.checkpoint &&
      !!fullTurnItems(latest) && chatQuestions(latest)?.key === key;
  }

  confirm(binding: Binding, id: string, turnId: string): void {
    if (this.store.hasInput(id, binding.threadId)) this.store.confirmInput(id, turnId);
    else this.store.confirmSteer(id, binding, turnId);
  }
  private async enqueue(binding: Binding, input: ReadyInput, queue: Queue, queuedId: string | undefined) {
    if (queuedId) this.store.inputState(input.id, 'queued', queuedId);
    else if (input.state === 'submitting' || input.state === 'unknown') {
      this.store.uncertainInput(input.id, binding.channelId, 'Codex');
    } else if (input.state === 'new') {
      this.store.inputState(input.id, 'submitting');
      try {
        const id = await queue.add(input.id, input.text, JSON.parse(input.images));
        this.store.inputState(input.id, 'queued', id);
      } catch (error) { this.store.inputState(input.id, 'unknown'); this.host.log(`Input ${input.id}: ${String(error)}`); }
    }
    // An acknowledged queue entry can disappear before its userMessage arrives.
    // Keep that acceptance; only history or an item event confirms consumption.
  }
  async drain(binding: Binding): Promise<void> {
    if (!this.connected()) return;
    const pending = this.store.readyInputs(binding.threadId);
    if (!pending.length) return;
    const thread = await readThread(this.host.codex, binding.threadId);
    if (thread.canAcceptDirectInput === false) return;
    const queue = threadQueue(this.host.codex, binding.threadId);
    const queuedItems = Map.groupBy(await queue.entries(), entry => entry.clientUserMessageId);
    for (const input of pending) await this.enqueue(binding, input, queue, queuedItems.get(input.id)?.[0]?.id);
    await this.startFirst(binding, queue);
  }
  /** queue/add can immediately wake another client, so both snapshots are read again before a remaining entry starts. */
  private async startFirst(binding: Binding, queue: Queue) {
    const remaining = await queue.entries();
    const current = await readThread(this.host.codex, binding.threadId);
    if (current.status.type !== 'idle') return;
    const remainingIds = new Set<string | null>(remaining.map(entry => entry.id));
    const first = this.store.readyInputs(binding.threadId).find(i => i.state === 'queued' && remainingIds.has(i.queueId));
    if (first?.queueId == null) return;
    try {
      const response = await queue.start(first.queueId);
      this.confirm(binding, first.id, response.turn.id);
    } catch (error) {
      // Another client may still win between the fresh snapshots and this RPC.
      if (this.connected()) await this.host.reconcile(binding);
      if (this.store.input(first.id)?.state !== 'delivered') this.host.log(`Queue start ${first.id}: ${String(error)}`);
    }
  }

  async activeTurn(threadId: string) {
    return (await readTurns(this.host.codex, threadId, { limit: 1, itemsView: 'notLoaded', sortDirection: 'desc' })).data.find(t => t.status === 'inProgress');
  }
  async steer(binding: Binding, { actor, text, name, interactionId, responseId }: TurnControl): Promise<SteerStatus> {
    const prior = this.store.steerStatus(interactionId);
    if (prior) return prior;
    const turn = await this.activeTurn(binding.threadId);
    if (!turn) throw new Error(noActiveTurn + ' Send a message instead.');
    if (!text?.trim()) throw new Error('Steering needs a message.');
    if (!responseId) throw new Error('Missing Discord interaction response');
    // A steer recorded under this interaction already has a status.
    if (!this.store.beginSteer(interactionId, binding, turn.id, responseId)) return this.store.steerStatus(interactionId) ?? 'Unconfirmed';
    try {
      return await this.sendRecordedSteer(binding, { turnId: turn.id, text, actor, name, id: interactionId });
    } catch (error) {
      if (error instanceof RpcError) this.store.rejectSteer(interactionId);
      throw error;
    }
  }
  // Both entry points persist the intended turn before dispatch. A transport error leaves the request open for echo recovery.
  async sendRecordedSteer(binding: Binding, { turnId, text, actor, name, id }: WorkerSteer): Promise<SteerStatus> {
    if (!this.host.owns(binding)) throw new Error('This session does not belong to the Codex harness.');
    try {
      // The daemon's reply is outside data, so a missing receipt is checked rather than assumed away.
      const receipt = await this.host.codex.request<{ turnId?: string } | null | undefined>('turn/steer', { threadId: binding.threadId, expectedTurnId: turnId, clientUserMessageId: id,
        input: codexInput(`[Discord: ${name}; user ID: ${actor}]\n${text}`) });
      if (receipt?.turnId !== turnId) throw new Error('Unexpected steering receipt');
    } catch (error) {
      if (error instanceof RpcError) throw error;
      // A matching userMessage can still confirm acceptance after a lost RPC response.
      this.host.log(`Steering confirmation ${id}: ${String(error)}`);
      return 'Unconfirmed';
    }
    this.store.confirmSteer(id, binding, turnId);
    return 'Accepted';
  }
}
