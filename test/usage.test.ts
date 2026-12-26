import { expect, test } from 'bun:test';
import { discordPayload } from '../src/components.js';
import { tokenUsageSnapshot, usageCard } from '../src/usage.js';
import type { AccountRateLimits, RateLimitWindow } from '../src/types.js';

const now = 1_800_000_000;
const window = (usedPercent: number, windowDurationMins = 10_080): RateLimitWindow => ({ usedPercent, windowDurationMins, resetsAt: now + 3600 });
const limits = (usedPercent: number): AccountRateLimits => ({ rateLimits: { limitId: 'codex', primary: window(usedPercent) } });

test('the allowance bar shows remaining quota and derives its label from the actual window', () => {
  const delivery = usageCard(limits(35), { now });
  expect(delivery.content).toContain('Weekly allowance · 65% left');
  expect(delivery.content).toContain('\n🟦🟦🟦🟦🟦🟦⬛⬛⬛⬛\n');
  expect(delivery.content).toContain(`Resets <t:${now + 3600}:R>`);
  expect(delivery.content).not.toContain('Session tokens');
  expect(delivery.card?.footer).toBe('Host account · Shared across sessions');
  expect(usageCard({ rateLimits: { primary: window(10, 300), secondary: window(80) } }, { session: null }).content)
    .toContain('5-hour allowance · 90% left');
});

test('missing metrics stay unavailable, while zero, exhausted, and fractional allowances remain distinct', () => {
  expect(usageCard(limits(0)).content).toContain('100% left');
  expect(usageCard(limits(100)).content).toContain('0% left');
  expect(usageCard(limits(120)).content).toContain('0% left');
  expect(usageCard(limits(-1)).content).toContain('100% left');
  expect(usageCard(limits(99.99)).content).toContain('<0.1% left');
  expect(usageCard(limits(0.01)).content).toContain('99.9% left');
  for (const invalid of [null, undefined, NaN, Infinity]) {
    const rendered = usageCard(limits(invalid as unknown as number));
    expect(rendered.content).toContain('Usage unavailable');
    expect(rendered.content).not.toContain('% left');
    expect(rendered.content).not.toMatch(/[🟦🟨🟥⬛]/u);
  }
  expect(usageCard({ rateLimits: { primary: null, secondary: null } }).content).toContain('Allowance unavailable');
  expect(usageCard(null).content).toContain('Account allowance unavailable');
});

test('backend blocking overrides apparently available quota and past reset times do not refill the bar', () => {
  const blocked = usageCard({ ...limits(35), ordinaryUsageAllowed: false });
  expect(blocked.content).toContain('currently blocked');
  expect(blocked.card?.tone).toBe('danger');
  expect(blocked.content).toContain('65% left');
  const expired = usageCard({ rateLimits: { primary: { ...window(100), resetsAt: now - 10 } } }, { now });
  expect(expired.content).toContain('0% left');
  expect(expired.content).toContain('Reset time passed');
  expect(expired.card?.tone).toBe('danger');
  expect(expired.content).toContain('\n⬛⬛⬛⬛⬛⬛⬛⬛⬛⬛\n');
  expect(usageCard(limits(85)).card?.tone).toBe('warning');
  expect(usageCard(limits(85)).content).toContain('\n🟨⬛⬛⬛⬛⬛⬛⬛⬛⬛\n');
  expect(usageCard(limits(90)).content).toContain('\n🟥⬛⬛⬛⬛⬛⬛⬛⬛⬛\n');
  const spendLimit = usageCard({ ordinaryUsageAllowed: true, rateLimits: { primary: window(0), spendControlReached: true } });
  expect(spendLimit.content).toContain('An account limit has been reached');
  expect(spendLimit.content).not.toContain('Included usage is currently blocked');
});

test('multiple quota buckets prefer the authoritative map and fit within a compact Components V2 card', () => {
  const data: AccountRateLimits = {
    rateLimits: { limitId: 'codex', primary: window(90) },
    rateLimitsByLimitId: {
      codex: { primary: window(35), secondary: window(10, 300) },
      review: { limitName: 'Code review', primary: window(50) },
    },
  };
  const rendered = usageCard(data);
  expect(rendered.content).toContain('codex · Weekly allowance · 65% left');
  expect(rendered.content).toContain('Code review · Weekly allowance · 50% left');
  expect(rendered.content).not.toContain('10% left');
  expect(rendered.content.match(/Weekly allowance/g)).toHaveLength(2);
  data.rateLimitsByLimitId = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`bucket-${i}`, {
    limitName: '**'.repeat(100), primary: window(20, 300), secondary: window(40),
  }]));
  const many = usageCard(data);
  expect(many.content).toContain('additional limit groups not shown');
  expect(many.file).toBeUndefined();
  expect(JSON.stringify(discordPayload(many).components.map(c => c.toJSON()))).not.toContain('NaN');
  expect(many.content.length).toBeLessThan(3400);
});

test('session tokens are independently timestamped and do not claim to be remaining allowance', () => {
  const snapshot = tokenUsageSnapshot({ total: { totalTokens: 123456, inputTokens: 120000, outputTokens: 3456 } }, now);
  const rendered = usageCard(limits(35), { session: snapshot });
  expect(rendered.content).toContain('Session tokens · 123,456 used');
  expect(rendered.content).toContain(`120,000 in · 3,456 out · Last reported <t:${now}:R>`);
  expect(usageCard(limits(35), { session: null }).content).toContain('after the next usage update');
  for (const invalid of [null, {}, { total: {} }, { total: { totalTokens: null, inputTokens: 1, outputTokens: 1 } }]) {
    expect(tokenUsageSnapshot(invalid)).toBeNull();
  }
  expect(tokenUsageSnapshot({ total: { totalTokens: 0, inputTokens: 0, outputTokens: 0 } }, now)?.total.totalTokens).toBe(0);
});

test('a Codex session card shows how full the context window is and what the session cost, when Codex reports them', () => {
  const total = { totalTokens: 900_000, inputTokens: 880_000, outputTokens: 20_000 };
  const snapshot = tokenUsageSnapshot({ total, last: { totalTokens: 68_000 }, modelContextWindow: 272_000 }, now);
  expect(snapshot?.context).toEqual({ usedPercent: 25, windowTokens: 272_000 });
  const rendered = usageCard(limits(35), { session: snapshot, now, cost: { usd: 1.5, estimate: true, note: 'Estimated by Codex, not a bill' } });
  expect(rendered.content).toContain('**Context · 25% used**\n-# Context window of 272,000 tokens');
  expect(rendered.content).toContain('**Session cost · $1.50 estimated**\n-# Estimated by Codex, not a bill');
  expect(usageCard(limits(35), { session: snapshot, now, cost: { usd: 2, estimate: false } }).content).toContain('**Session cost · $2.00**');
  // A missing window or latest response leaves the line out. Nothing is shown as zero.
  for (const partial of [{ total }, { total, last: { totalTokens: 5 } }, { total, last: { totalTokens: 5 }, modelContextWindow: 0 }, { total, modelContextWindow: 272_000 }]) {
    expect(tokenUsageSnapshot(partial, now)?.context).toBeUndefined();
    expect(usageCard(limits(35), { session: tokenUsageSnapshot(partial, now) }).content).not.toContain('Context');
  }
  expect(tokenUsageSnapshot({ total, last: { totalTokens: 300_000 }, modelContextWindow: 272_000 }, now)?.context?.usedPercent).toBe(100);
});

test('metered map keys identify buckets and a legacy fallback cannot add a phantom limit', () => {
  const data: AccountRateLimits = {
    rateLimitsByLimitId: {
      review: { limitId: null, primary: window(20) },
      images: { limitId: null, primary: window(40) },
    },
    rateLimits: { limitId: null, primary: window(100), spendControlReached: true },
  };
  const delivery = usageCard(data);
  expect(delivery.content).toContain('review · Weekly allowance · 80% left');
  expect(delivery.content).toContain('images · Weekly allowance · 60% left');
  expect(delivery.content).not.toContain('An account limit has been reached');
  expect(delivery.card?.tone).toBe('info');
  expect(usageCard({ ...data, rateLimitsByLimitId: null }).card?.tone).toBe('danger');
});
