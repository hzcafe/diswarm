import { basename, isAbsolute } from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import { z } from 'zod';
import { imageTool, replyTool, type HarnessTool, type ReplyPhase } from './harness-tools.js';
import { approvalControls } from './approvals.js';
import { reviewOptions } from './approval-options.js';
import { approvalDelivery } from './render.js';
import type { Store, Approval, DiscordDecision } from './store.js';
import type { Binding, Thread } from './types.js';
import type { Bridge } from './bridge.js';
import type { Config } from './config.js';
import { harnessId } from './harness-config.js';
import { sessionKey } from './session-harness.js';
import { statusUsageReport, type HarnessStatus } from './harness-status.js';
import { usageReportCard } from './usage.js';
export { claudeHarness } from './harness-config.js';

export interface HarnessDefinition {
  id: string;
  name: string;
  images: boolean;
  permissions: boolean;
  /** Offer `/diswarm usage` from reported session status. */
  usage?: boolean;
  tools?: readonly HarnessTool[];
}
export interface HarnessConnection {
  send(input: { id: string; content: string; images: number }): Promise<void>;
  decide?(requestId: string, behavior: 'allow' | 'deny'): Promise<void>;
}
export const harnessPermission = z.object({
  requestId: z.string().min(1).max(128), tool: z.string().min(1).max(256),
  description: z.string().max(16384), preview: z.string().max(65536),
});
export type HarnessPermission = z.infer<typeof harnessPermission>;
interface Registration { definition: HarnessDefinition; owner: string; tools: Map<string, HarnessTool> }
export interface HarnessSession {
  registration: Registration;
  key: string;
  nativeId: string;
  cwd: string;
  epoch: string;
  connection: HarnessConnection;
  status?: HarnessStatus;
}
export class HarnessSessions {
  private providers = new Map<string, Registration>();
  private online = new Map<string, HarnessSession>();
  constructor(private config: Config, private store: Store, private host: Pick<Bridge, 'bindSession' | 'runtimes' | 'eligible' | 'flush'>) {}

  register(definition: HarnessDefinition, owner: string): () => void {
    if (!harnessId.safeParse(definition.id).success || definition.id === 'codex' || this.providers.has(definition.id))
      throw Error('Choose a unique extension harness ID.');
    if (!this.config.allowedUserIds.includes(owner)) throw Error('The harness owner must be an allowed Discord user.');
    const tools = new Map<string, HarnessTool>();
    for (const tool of [replyTool, ...(definition.images ? [imageTool] : []), ...definition.tools ?? []]) {
      if (tools.has(tool.name)) throw Error('Duplicate harness tool: ' + tool.name);
      tools.set(tool.name, tool);
    }
    const registration = { definition, owner, tools };
    const sessions = () => [...this.online.values()].filter(s => s.registration === registration);
    const unregister = this.host.runtimes.register({
      id: definition.id, name: definition.name, owner,
      start: () => {
        for (const b of this.store.bindings()) if (b.harness?.id === definition.id) this.retire(b.threadId);
      },
      stop: () => { for (const session of sessions()) this.disconnect(session); },
      status: () => sessions().length + ' connected sessions',
      list: () => sessions().map(s => ({ ...this.descriptor(s), id: s.nativeId })),
      link: (nativeId, actor) => this.attach(sessionKey(definition.id, nativeId), actor),
      drain: binding => this.drain(binding),
      approvals: definition.permissions ? {
        current: (binding, approval) => this.online.get(binding.threadId)?.epoch === approval.epoch,
        decide: (binding, approval, r) => this.decide(binding, approval, r.actor, r.action, r.receipt, r.privateReview),
      } : undefined,
      usage: definition.usage ? async binding => this.usage(registration, binding) : undefined,
    });
    this.providers.set(definition.id, registration);
    return () => {
      if (this.providers.get(definition.id) !== registration) return;
      for (const session of sessions()) this.disconnect(session);
      this.providers.delete(definition.id);
      unregister();
    };
  }
  catalog(s: HarnessSession) {
    return [...s.registration.tools.values()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  }
  invoke(s: HarnessSession, name: string, args: unknown) {
    this.binding(s);
    const tool = s.registration.tools.get(name);
    if (!tool) throw Error('Unknown tool for this harness.');
    return tool.run({ reply: (id, text, phase) => this.reply(s, id, text, phase), image: (id, index) => this.image(s, id, index) }, args);
  }
  canUse(binding: Binding, actor: string): boolean {
    return this.host.runtimes.canUse(binding, actor);
  }
  private descriptor(s: HarnessSession): Thread {
    return { id: s.key, cwd: s.cwd, name: s.registration.definition.name + ' · ' + basename(s.cwd), status: { type: 'connected' } };
  }
  // All connect, disconnect, input and decision calls share Bridge.serial with Discord ingress.
  async connect(provider: string, nativeId: string, directory: string, connection: HarnessConnection): Promise<HarnessSession> {
    const registration = this.providers.get(provider);
    if (!registration || !/^[a-zA-Z0-9_-]{1,128}$/.test(nativeId) || !isAbsolute(directory)) throw Error('Invalid harness session.');
    if (registration.definition.permissions && !connection.decide) throw Error('The harness must accept permission decisions.');
    const cwd = await realpath(directory);
    if (!(await stat(cwd)).isDirectory()) throw Error('Session project must be a directory.');
    if (!this.host.eligible({ cwd })) throw Error('This project is outside the configured projectRoots.');
    const key = sessionKey(provider, nativeId);
    const existing = this.store.binding(key);
    if (existing && (existing.harness?.id !== provider || existing.harness.nativeId !== nativeId ||
        existing.harness.owner !== registration.owner || existing.cwd !== cwd)) throw Error('Session identity or project changed.');
    if (this.online.has(key)) throw Error('This harness session already has a live connection.');
    const session = { registration, key, nativeId, cwd, connection, epoch: crypto.randomUUID() };
    this.online.set(key, session);
    try {
      if (existing || this.config.autoDiscover) await this.attach(key, registration.owner, false);
      return session;
    } catch (error) { this.online.delete(key); throw error; }
  }
  async attach(key: string, actor: string, drain = true): Promise<Binding> {
    const session = this.online.get(key);
    if (!session || session.registration.owner !== actor) throw Error('This harness session is unavailable.');
    let binding = await this.host.bindSession(session.registration.definition.id, { ...this.descriptor(session), id: session.nativeId });
    // A status reported before linking applies to the new binding; the adapter does not resend an unchanged report.
    if (session.status) { this.status(session, session.status); binding = this.store.binding(key) ?? binding; }
    if (drain) await this.drain(binding);
    void this.host.flush();
    return binding;
  }
  private binding(session: HarnessSession): Binding {
    const binding = this.store.binding(session.key);
    if (this.online.get(session.key) !== session || !binding || !this.canUse(binding, session.registration.owner))
      throw Error('Session is disconnected or has no linked Discord thread.');
    return binding;
  }
  async drain(binding: Binding): Promise<void> {
    const session = this.online.get(binding.threadId);
    if (!session || !this.canUse(binding, session.registration.owner)) return;
    for (const input of this.store.readyInputs(binding.threadId)) {
      if (input.state !== 'new') continue;
      this.store.inputState(input.id, 'submitting', session.epoch);
      try {
        const count = JSON.parse(input.images).length;
        const images = session.registration.definition.images ? count : 0;
        const content = count && !images ? input.text + '\nThis harness cannot open the attached image previews.' : input.text;
        await session.connection.send({ id: input.id, content, images });
        this.store.inputState(input.id, 'queued', session.epoch);
      } catch { this.uncertain(binding, input.id); break; }
    }
  }
  private uncertain(binding: Binding, id: string): void {
    this.store.inputState(id, 'unknown');
    this.store.enqueue('uncertain:' + id, binding.channelId, { content: 'The connection closed before a reply confirmed Discord message ' + id + '. It may already have reached the session.' });
  }
  private retire(key: string): void {
    const b = this.store.binding(key);
    if (!b?.harness) return;
    for (const i of this.store.pendingInputs(key)) if (i.state === 'submitting' || i.state === 'queued') this.uncertain(b, i.id);
    for (const a of this.store.pendingApprovals()) {
      if (a.threadId === key && this.store.approvalState(a.token, 'expired')) this.publishApproval(a.token, b);
    }
  }
  disconnect(session: HarnessSession): void {
    if (this.online.get(session.key) !== session) return;
    this.online.delete(session.key);
    this.retire(session.key);
    void this.host.flush();
  }
  image(s: HarnessSession, id: string, index: number): { type: 'image'; data: string; mimeType: string } {
    if (!s.registration.definition.images) throw Error('Image previews are unavailable.');
    this.store.requireOfferedInput(id, this.binding(s).threadId);
    const url = JSON.parse(this.store.input(id)!.images)[index]?.url;
    const match = typeof url === 'string' && /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(url);
    if (!match) throw Error('Image preview unavailable.');
    return { type: 'image', mimeType: match[1]!, data: match[2]! };
  }
  reply(s: HarnessSession, id: string, text: string, phase?: ReplyPhase): void {
    const status = phase === 'progress' ? 'working' : phase === 'final' ? 'complete' : 'reply';
    const binding = this.binding(s);
    // Capture the session's reported model when the card is written; never backfill older cards.
    const model = binding.model ? { name: binding.model, effort: binding.reasoningEffort ?? null } : undefined;
    this.store.publishResponse(binding, { messageId: id }, { status, text, ...(model ? { model } : {}) });
    void this.host.flush();
  }
  /** Record adapter-reported status. Model settings persist on a linked binding for response cards. */
  status(s: HarnessSession, status: HarnessStatus): void {
    if (this.online.get(s.key) !== s) throw Error('Session is disconnected.');
    if (s.status && status.reportedAt < s.status.reportedAt) return;
    s.status = status;
    const b = this.store.binding(s.key);
    if (!b || !this.canUse(b, s.registration.owner) || !status.model) return;
    const model = status.model.id, effort = status.effort ?? null;
    if (b.model !== model || (b.reasoningEffort ?? null) !== effort) this.store.saveBinding({ ...b, model, reasoningEffort: effort });
  }
  private usage(registration: Registration, binding?: Binding) {
    const name = registration.definition.name;
    if (binding) return usageReportCard(statusUsageReport(name, this.online.get(binding.threadId)?.status, true));
    // Allowance windows belong to the account, so the newest report from any session represents it.
    const latest = [...this.online.values()].filter(s => s.registration === registration && s.status)
      .sort((a, b) => b.status!.reportedAt - a.status!.reportedAt)[0]?.status;
    return usageReportCard(statusUsageReport(name, latest, false));
  }
  private publishApproval(token: string, b: Binding): void {
    const delivery = approvalDelivery(this.store.approval(token)!, b);
    this.store.enqueue('approval:' + token, b.channelId, delivery);
    this.store.revise('approval:' + token, delivery);
  }
  permission(s: HarnessSession, request: HarnessPermission): void {
    const b = this.binding(s);
    if (!s.registration.definition.permissions) throw Error('Permission relay unavailable.');
    const existing = this.store.resolveApproval(s.epoch, request.requestId);
    if (existing) {
      const old = JSON.parse(existing.packet).params.request;
      if (old.tool !== request.tool || old.description !== request.description || old.preview !== request.preview)
        throw Error('Permission request ID was reused for a different action.');
      return;
    }
    const a = this.store.addApproval(s.epoch, { id: request.requestId, method: 'harness/permission', params: { threadId: b.threadId, request } }, b.channelId);
    this.publishApproval(a.token, b);
    void this.host.flush();
  }
  async decide(b: Binding, a: Approval, actor: string, action: string, decision?: DiscordDecision, privateReview?: string): Promise<void> {
    const s = this.online.get(b.threadId);
    const offered = privateReview === undefined ? approvalControls(a).some(o => o === action)
      : privateReview === a.packet && reviewOptions(JSON.parse(a.packet)).some(o => o.action === action);
    if (!s?.connection.decide || !s.registration.definition.permissions || !this.canUse(b, actor) || a.threadId !== b.threadId || s.epoch !== a.epoch || a.state !== 'pending'
        || (action !== 'accept' && action !== 'decline') || !offered)
      throw Error('This permission cannot be answered from this thread.');
    if (!this.store.approvalState(a.token, 'submitted', decision)) throw Error('This permission was already handled.');
    this.publishApproval(a.token, b);
    try { await s.connection.decide(JSON.parse(a.rpcId), action === 'accept' ? 'allow' : 'deny'); }
    catch (error) { this.store.approvalState(a.token, 'uncertain'); this.publishApproval(a.token, b); throw error; }
  }
}
