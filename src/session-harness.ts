import { harnessId } from './harness-config.js';
import { card } from './render.js';
import type { Goals } from './goals.js';
import type { Models } from './models.js';
import type { Approval, DiscordDecision, SteerStatus } from './store.js';
import type { Binding, Delivery, Thread } from './types.js';

export type SessionSummary = Pick<Thread, 'id' | 'cwd' | 'name' | 'agentNickname' | 'status'>;

/** What stop and steer say when nothing is running, on every harness. */
export const noActiveTurn = 'This session has no active turn.';
/** What the notice becomes once the agent's own history shows the message. */
export const confirmedDelivery = 'Delivery of this message is confirmed. No need to resend it.';
/** The notice under a message the agent may or may not have received. */
export const uncertainDelivery = (agent: string) => `Could not confirm that ${agent} received this message. It may already have acted on it. Check its latest reply before sending it again.`;
export interface ApprovalResponse {
  action: string;
  actor: string;
  answers?: Record<string, string>;
  receipt?: DiscordDecision;
  privateReview?: string;
}

export interface TurnControl {
  actor: string;
  name: string;
  interactionId: string;
  text?: string;
  responseId?: string;
}

export interface SessionHarness {
  id: string;
  name: string;
  owner?: string;
  status(): string;
  list(): Promise<SessionSummary[]> | SessionSummary[];
  link(nativeId: string, actor: string): Promise<Binding>;
  drain(binding: Binding): Promise<void>;
  start?(): void;
  stop?(): void;
  approvals?: {
    current(binding: Binding, approval: Approval): boolean;
    decide(binding: Binding, approval: Approval, response: ApprovalResponse): Promise<void>;
  };
  stopTurn?(binding: Binding, request: TurnControl): Promise<SteerStatus>;
  cancelContinuation?(binding: Binding, token: string): void;
  steer?(binding: Binding, request: TurnControl): Promise<SteerStatus>;
  goals?: Pick<Goals, 'show' | 'form' | 'act'>;
  models?: Pick<Models, 'open' | 'act'>;
  /** Switch the session's permission mode, such as plan or acceptEdits. Returns a confirmation. */
  permissionMode?(binding: Binding, mode: string): Promise<string>;
  usage?(binding?: Binding): Promise<Delivery>;
}

export function sessionKey(provider: string, nativeId: string): string {
  if (!nativeId || nativeId.includes('/')) throw Error('Invalid native session ID.');
  return provider === 'codex' ? nativeId : provider + '/' + nativeId;
}

/**
 * Every optional session control. One row gives the error text when a harness lacks it and how
 * `/diswarm status` names it. Adding an optional member to `SessionHarness` without a row here
 * does not compile.
 */
export const sessionControls = {
  approvals: { feature: 'Permission decisions', shown: 'approvals' },
  steer: { feature: 'Steering', shown: '/diswarm steer' },
  stopTurn: { feature: 'Turn interruption', shown: '/diswarm stop' },
  goals: { feature: 'Goal controls', shown: '/diswarm goal' },
  models: { feature: 'Model controls', shown: '/diswarm model' },
  permissionMode: { feature: 'Permission mode controls', shown: '/diswarm mode' },
  usage: { feature: 'Account usage', shown: '/diswarm usage' },
  cancelContinuation: { feature: 'Scheduled continuation cancellation', shown: null },
} as const;
export type SessionControl = keyof typeof sessionControls;
type OptionalMember = { [K in keyof SessionHarness]-?: undefined extends SessionHarness[K] ? K : never }[keyof SessionHarness];
sessionControls satisfies Record<Exclude<OptionalMember, 'owner' | 'start' | 'stop'>, { feature: string; shown: string | null }>;

/**
 * Controls a built-in harness does not offer, with the reason. Parity between Codex and Claude
 * means this table is the complete list of differences; `test/harness-parity.test.ts` fails when a
 * harness gains or loses a control without a matching change here.
 */
export const parityGaps: Record<'codex' | 'claude-sdk', Partial<Record<SessionControl, string>>> = {
  codex: {},
  'claude-sdk': {},
};

export function capability<K extends SessionControl>(provider: SessionHarness, key: K): SessionHarness & Required<Pick<SessionHarness, K>> {
  if (!provider[key]) throw Error(sessionControls[key].feature + ' is unavailable through the ' + provider.name + ' harness.');
  return provider as SessionHarness & Required<Pick<SessionHarness, K>>;
}

export class SessionHarnesses {
  private providers = new Map<string, SessionHarness>();
  private active = new Set<SessionHarness>();
  private started = false;

  constructor(private allowed: readonly string[], private eligible: (session: Pick<Thread, 'cwd'>) => boolean,
    private log: (message: string) => void) {}

  register(provider: SessionHarness): () => void {
    if (!harnessId.safeParse(provider.id).success || this.providers.has(provider.id)) throw Error('Choose a unique harness ID.');
    if (provider.owner !== undefined && !this.allowed.includes(provider.owner)) throw Error('The harness owner must be an allowed Discord user.');
    this.providers.set(provider.id, provider);
    try { if (this.started) this.activate(provider); }
    catch (error) { this.providers.delete(provider.id); throw error; }
    return () => {
      if (this.providers.get(provider.id) !== provider) return;
      this.providers.delete(provider.id);
      this.deactivate(provider);
    };
  }

  private activate(provider: SessionHarness): void {
    if (this.active.has(provider)) return;
    this.active.add(provider);
    try { provider.start?.(); } catch (error) {
      try { this.deactivate(provider); }
      catch (cleanup) { throw new AggregateError([error, cleanup], 'Harness startup and cleanup failed.'); }
      throw error;
    }
  }

  private deactivate(provider: SessionHarness): void {
    if (this.active.delete(provider)) provider.stop?.();
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    try { for (const provider of this.providers.values()) this.activate(provider); }
    catch (error) {
      try { this.stop(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'Harness startup and cleanup failed.'); }
      throw error;
    }
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    const errors = [];
    for (const provider of [...this.active].reverse()) {
      try { this.deactivate(provider); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Harness shutdown failed.');
  }

  provider(id: string): SessionHarness {
    const provider = this.providers.get(id);
    if (!provider) throw Error('The ' + id + ' harness is disabled.');
    return provider;
  }

  enabled(binding: Binding): SessionHarness | undefined {
    const ref = binding.harness;
    const provider = this.providers.get(ref?.id ?? 'codex');
    if (!provider || provider.owner !== ref?.owner) return;
    if (ref && (!ref.nativeId || ref.nativeId.includes('/'))) return;
    if (ref ? binding.threadId !== sessionKey(ref.id, ref.nativeId) : binding.threadId.includes('/')) return;
    return provider;
  }

  canUse(binding: Binding, actor: string): boolean {
    const provider = this.enabled(binding);
    return !!provider && this.eligible(binding) && this.allowed.includes(actor) && (!provider.owner || provider.owner === actor);
  }

  require(binding: Binding, actor: string): SessionHarness {
    const provider = this.enabled(binding);
    if (!this.allowed.includes(actor)) throw Error('You are not configured to control sessions.');
    if (!this.eligible(binding)) throw Error('This project is outside the configured projectRoots');
    if (!provider || (provider.owner && provider.owner !== actor)) throw Error('This session belongs to another harness owner or its harness is disabled.');
    return provider;
  }

  private visible(actor: string): SessionHarness[] {
    if (!this.allowed.includes(actor)) throw Error('You are not configured to control sessions.');
    return [...this.providers.values()].filter(p => !p.owner || p.owner === actor);
  }

  status(actor: string): string[] {
    return this.visible(actor).map(p => {
      try { return p.name + ': ' + p.status(); } catch (error) {
        this.log('Harness status for ' + p.name + ': ' + error);
        return p.name + ': status unavailable';
      }
    });
  }

  controls(binding: Binding, actor: string): string {
    const p = this.require(binding, actor);
    const supported = (Object.keys(sessionControls) as SessionControl[]).flatMap(key => p[key] && sessionControls[key].shown ? [sessionControls[key].shown] : []);
    return p.name + ' thread supports ' + ['messages', ...supported].join(', ');
  }

  async accountUsage(actor: string): Promise<Delivery> {
    const providers = this.visible(actor).filter(p => p.usage);
    if (!providers.length) throw Error('Account usage is unavailable for the configured harnesses.');
    if (providers.length === 1) return providers[0]!.usage!();
    // Each provider reports its own account. Show them together rather than choosing one.
    const reports = await Promise.allSettled(providers.map(p => p.usage!()));
    const tones = ['neutral', 'info', 'success', 'warning', 'danger'] as const;
    let tone: (typeof tones)[number] = 'info';
    const sections = reports.map((r, i) => {
      if (r.status === 'rejected') {
        this.log('Account usage for ' + providers[i]!.name + ': ' + r.reason);
        tone = 'warning';
        return '### ' + providers[i]!.name + ' usage\nUsage is unavailable right now.';
      }
      const t = r.value.card?.tone ?? 'info';
      if (tones.indexOf(t) > tones.indexOf(tone)) tone = t;
      return ['### ' + (r.value.card?.title ?? providers[i]!.name + ' usage'), r.value.content, r.value.card?.footer && '-# ' + r.value.card.footer]
        .filter(Boolean).join('\n');
    });
    return card(sections.join('\n\n'), { title: 'Account usage', tone, footer: 'Each harness reports its own account' });
  }

  async list(actor: string): Promise<SessionSummary[]> {
    const providers = this.visible(actor);
    const pages = await Promise.allSettled(providers.map(async p => {
      const sessions = await p.list();
      if (this.providers.get(p.id) !== p) return [];
      return sessions.filter(t => this.eligible(t)).map(t => ({ ...t, id: sessionKey(p.id, t.id) }));
    }));
    const sessions = pages.flatMap((page, i) => {
      if (page.status === 'fulfilled') return page.value;
      this.log('Session discovery for ' + providers[i]!.name + ': ' + page.reason);
      return [];
    });
    if (pages.length && pages.every(p => p.status === 'rejected')) throw Error('Session discovery is unavailable.');
    return sessions;
  }

  async link(id: string, actor: string): Promise<Binding> {
    const slash = id.indexOf('/');
    const providerId = slash < 0 ? 'codex' : id.slice(0, slash);
    const nativeId = slash < 0 ? id : id.slice(slash + 1);
    const provider = this.visible(actor).find(p => p.id === providerId);
    if (!provider) throw Error('This session harness is unavailable.');
    const expected = sessionKey(provider.id, nativeId);
    const binding = await provider.link(nativeId, actor);
    if (!this.eligible(binding)) throw Error('This project is outside the configured projectRoots');
    if (binding.threadId !== expected || this.enabled(binding) !== provider) throw Error('The harness returned a different session.');
    return binding;
  }
}
