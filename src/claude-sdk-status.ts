import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { liveUsage, validCost } from './claude-query.js';
import { mergedLimits, reportedLimits } from './claude-sdk-limits.js';
import { statusMeta, type ClaudeCore, type Live } from './claude-sdk-state.js';
import { withDeadline } from './deadline.js';
import { statusUsageReport, type HarnessStatus } from './harness-status.js';
import type { ModelCatalog, ModelOption } from './models.js';
import type { Binding, Delivery } from './types.js';
import { usageReportCard } from './usage.js';

const efforts: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];
type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
const isEffort = (effort: string): effort is Effort => efforts.includes(effort);

/** The effort level a binding last chose, when Claude offers it. */
export function bindingEffort(binding: Binding): Effort | undefined {
  const effort = binding.reasoningEffort;
  return effort && isEffort(effort) ? effort : undefined;
}

function option(m: ModelInfo): ModelOption {
  return { id: m.value, model: m.value, displayName: m.displayName, description: m.description, hidden: false,
    supportedReasoningEfforts: (m.supportedEffortLevels ?? []).map(e => ({ reasoningEffort: e, description: '' })), defaultReasoningEffort: '' };
}

const storedStatus = z.custom<HarnessStatus>(value => typeof value === 'object' && value !== null && 'reportedAt' in value && Number.isFinite(value.reportedAt));
const newest = (statuses: Iterable<HarnessStatus>) => [...statuses].toSorted((a, b) => b.reportedAt - a.reportedAt)[0];

/** What each session last reported about its allowance, context and cost. */
export class ClaudeStatuses {
  private readonly statuses = new Map<string, HarnessStatus>();
  private catalog: ModelInfo[] = [];

  constructor(private readonly core: ClaudeCore, private readonly generation: () => string) {}

  /** What a session last reported outlives the bridge process. */
  restore(threadId: string): void {
    try {
      const saved = storedStatus.safeParse(JSON.parse(this.core.store.getMeta(statusMeta + threadId) || 'null'));
      if (saved.success) this.statuses.set(threadId, saved.data);
    }
    catch { /* An unreadable report is replaced by the session's next one. */ }
  }
  get(threadId: string): HarnessStatus | undefined { return this.statuses.get(threadId); }
  save(live: Live, update: (status: HarnessStatus) => void): void {
    const status: HarnessStatus = structuredClone(this.statuses.get(live.key) ?? { reportedAt: Math.floor(Date.now() / 1000) });
    update(status);
    status.reportedAt = Math.floor(Date.now() / 1000);
    this.statuses.set(live.key, status);
    this.core.store.setMeta(statusMeta + live.key, JSON.stringify(status));
  }

  /**
   * Ask a running Claude process for the account's allowance and the session's cost now, as the
   * Codex card reads its limits from the daemon. Without a running process the last report stands.
   */
  private async refreshAllowance(live: Live): Promise<void> {
    try {
      // The SDK's types promise both parts, but this experimental request can answer without them.
      const report: { rate_limits?: Record<string, unknown> | null; session?: { total_cost_usd?: unknown } } | undefined = await liveUsage(live.query);
      if (!report) return;
      const updates = reportedLimits('account', Object.entries(report.rate_limits ?? {}));
      const cost = report.session?.total_cost_usd;
      if (live.inbox.closed) return;
      this.save(live, s => {
        if (updates.length) s.limits = mergedLimits(s.limits, updates);
        if (validCost(cost)) s.costUsd = cost;
      });
    } catch (error) { this.core.log('Claude usage: ' + String(error)); }
  }
  private async refreshContext(live: Live): Promise<void> {
    try {
      const context = await withDeadline(live.query.getContextUsage(), 3000);
      if (!Number.isFinite(context.percentage)) return;
      this.save(live, s => {
        const windowTokens = Number.isSafeInteger(context.maxTokens) && context.maxTokens > 0 ? context.maxTokens : s.context?.windowTokens ?? null;
        s.context = { usedPercent: Math.max(0, Math.min(100, context.percentage)), windowTokens };
      });
    } catch (error) { this.core.log('Claude context usage: ' + String(error)); }
  }
  /**
   * The allowance belongs to the account. A session that has not reported yet shows what another one last did,
   * as a Codex session shows the account's limits from the start.
   */
  private sessionStatus(threadId: string) {
    return { own: this.statuses.get(threadId), account: newest([...this.statuses.values()].filter(s => s.limits?.length)) };
  }
  private async accountUsage(name: string): Promise<Delivery> {
    const running = this.core.lives.values().next().value;
    if (running) await this.refreshAllowance(running);
    return usageReportCard(statusUsageReport(name, newest(this.statuses.values()), false));
  }
  async usage(name: string, binding?: Binding): Promise<Delivery> {
    if (!binding) return this.accountUsage(name);
    const live = this.core.lives.get(binding.threadId);
    if (live) {
      await this.refreshContext(live);
      await this.refreshAllowance(live);
    }
    const { own, account } = this.sessionStatus(binding.threadId);
    const report = statusUsageReport(name, own?.limits?.length || !account ? own : { ...own, limits: account.limits, reportedAt: account.reportedAt }, true);
    report.session = this.core.store.tokenUsage(binding.threadId) ?? null;
    if (!own && !account) report.empty = 'Usage appears after the session answers its first message.';
    return usageReportCard(report);
  }

  private reportedModel(live: Live, binding: Binding): string | null {
    return live.selected?.model ?? this.statuses.get(binding.threadId)?.model?.id ?? binding.model ?? null;
  }
  /** Several aliases can resolve to one model ('default' and 'opus'); prefer an exact value, then a named alias. */
  private catalogValue(reported: string | null): string | undefined {
    const row = this.catalog.find(m => m.value === reported) ?? this.catalog.find(m => m.resolvedModel === reported && m.value !== 'default')
      ?? this.catalog.find(m => m.resolvedModel === reported);
    return row?.value;
  }
  modelCatalog(name: string): ModelCatalog {
    const { core } = this;
    return {
      name,
      immediate: true,
      epoch: () => this.generation(),
      read: async binding => {
        const live = await core.ensure(binding);
        this.catalog = await live.query.supportedModels();
        const reported = this.reportedModel(live, binding);
        return { model: this.catalogValue(reported) ?? reported, effort: live.selected?.effort ?? binding.reasoningEffort ?? null, provider: null };
      },
      list: async () => this.catalog.map(option),
      // A Claude process that ended since the picker was drawn is started again; the choice applies to the new one.
      apply: async (binding, choice) => {
        const live = await core.ensure(binding);
        await live.query.setModel(choice.model);
        if (choice.effort !== null && isEffort(choice.effort)) await live.query.applyFlagSettings({ effortLevel: choice.effort });
        live.selected = { model: choice.model, effort: choice.effort ?? live.selected?.effort ?? null };
      },
    };
  }
}
