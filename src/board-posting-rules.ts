import { z } from 'zod';
import { checked } from './validation.js';
import type { Middleware } from '@vercel/board';
import { managedGeneration } from './board-watchers.js';
import { labelEdits } from './board-labels.js';
import type { Store } from './store.js';

const sources = z.enum(['api', 'sync', 'schedule', 'watcher', 'client']);
const ruleId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const printable = z.string().regex(/^[^\p{Cc}\p{Cs}]*$/u);
const literalPrefix = printable.max(100).refine(text => !!text.trim()); const ruleValue = printable.max(256).default('');
const fields = z.custom<Record<string, unknown>>(input => input !== null && typeof input === 'object' && !Array.isArray(input));
export type RuleSource = z.output<typeof sources>;
export type PostingRule = { id: string; source: RuleSource | 'all'; prefix: string } & (
  | { action: 'reject' | 'label'; value: string }
  | { action: 'strip'; value: '' }
);
export type RuleChange = PostingRule | { id: string; action: 'remove' };
type Policy = { version: number; rules: PostingRule[] };
type Stored = { version: number; rules: string };
function parseChange(change: string): RuleChange {
  return JSON.parse(change);
}
export function ruleSource(input: unknown) {
  return checked(sources, input, 'Choose api, sync, schedule, watcher or client.');
}
export function postingRule(input: unknown): RuleChange {
  const raw = checked(fields, input, 'Supply a posting rule.');
  const id = checked(ruleId, raw.id, 'Use a rule ID of up to 32 lowercase letters, numbers and hyphens.');
  const { action } = raw; const keys = Object.keys(raw);
  if (action === 'remove') {
    if (keys.some(key => key !== 'id' && key !== 'action')) throw new Error('A removal takes only the rule ID.');
    return { id, action };
  }
  if (keys.some(key => !['id', 'source', 'prefix', 'action', 'value'].includes(key))) throw new Error('Unknown posting rule field.');
  const source = raw.source === 'all' ? 'all' : ruleSource(raw.source);
  const prefix = checked(literalPrefix, raw.prefix, 'Enter a literal prefix of 1–100 printable characters.');
  const value = checked(ruleValue, raw.value, 'Use up to 256 printable characters for the rule value.');
  if (action === 'label') labelEdits([value]);
  else if (action === 'reject') {
    if (!value.trim()) throw new Error('Enter the explanation the author will receive.');
  } else if (action === 'strip' && value === '') return { id, action, source, prefix, value };
  else throw new Error('Choose reject with an explanation, label with key=value, or strip with an empty value.');
  return { id, action, source, prefix, value };
}
function proposed(rules: PostingRule[], change: RuleChange) {
  const index = rules.findIndex((r) => r.id === change.id);
  if (change.action === 'remove') {
    if (index < 0) throw new Error('This rule no longer exists.');
    return rules.filter((r) => r.id !== change.id);
  }
  if (index >= 0) return rules.map((r, i) => (i === index ? change : r));
  if (rules.length === 16) throw new Error('A channel supports up to 16 posting rules.');
  return [...rules, change];
}
export type RuleWrite = { kind: 'post' | 'edit'; text: string; hasFiles?: boolean };
export type RuleApplication = { space: string; channel: string; actor: string; request: string; version: number; change: RuleChange };
type Evaluation = { text: string; labels: Record<string, string>; matched: string[]; rejection: string | null };
function applies(rule: PostingRule, source: RuleSource, kind: RuleWrite['kind'], text: string) {
  return (rule.source === 'all' || rule.source === source) &&
    text.startsWith(rule.prefix) &&
    !(rule.action === 'label' && kind === 'edit');
}
function applyRule(rule: PostingRule, result: Evaluation) {
  result.matched.push(rule.id);
  if (rule.action === 'reject') result.rejection = rule.value;
  else if (rule.action === 'strip') result.text = result.text.slice(rule.prefix.length).trimStart();
  else {
    const eq = rule.value.indexOf('=');
    result.labels[rule.value.slice(0, eq)] = rule.value.slice(eq + 1);
  }
}
export function evaluateRules(rules: PostingRule[], source: RuleSource, write: RuleWrite) {
  const result: Evaluation = { text: write.text, labels: {}, matched: [], rejection: null };
  for (const rule of rules) {
    if (!applies(rule, source, write.kind, result.text)) continue;
    applyRule(rule, result);
    if (result.rejection !== null) break;
  }
  if (!result.rejection && result.matched.length && !result.text.trim() && !write.hasFiles)
    {result.rejection = 'The channel’s posting rules would leave the message empty.';}
  return result;
}

export class BoardPostingRules {
  constructor(private readonly store: Store) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_space_rule_versions(
      space TEXT NOT NULL, channel TEXT NOT NULL, version INTEGER NOT NULL, actor TEXT NOT NULL, request TEXT NOT NULL,
      change TEXT NOT NULL, rules TEXT NOT NULL, changedAt INTEGER NOT NULL,
      PRIMARY KEY(space,channel,version), UNIQUE(space,actor,request));`);
  }
  current(space: string, channel: string): Policy {
    const row = this.store.db
      .query<
        Stored,
        [string, string]
      >('SELECT version,rules FROM board_space_rule_versions WHERE space=? AND channel=? ORDER BY version DESC LIMIT 1')
      .get(space, channel);
    return row ? { version: row.version, rules: JSON.parse(row.rules) } : { version: 0, rules: [] };
  }
  history(space: string, channel: string) {
    return this.store.db
      .query<{ version: number; actor: string; changedAt: number; change: string }, [string, string]>(
        'SELECT version,actor,changedAt,change FROM board_space_rule_versions WHERE space=? AND channel=? ORDER BY version DESC LIMIT 16'
      )
      .all(space, channel)
      .map((r) => ({ ...r, change: parseChange(r.change) }));
  }
  preview(space: string, channel: string, change: RuleChange) {
    const current = this.current(space, channel);
    return {
      version: current.version,
      previous: current.rules.find((r) => r.id === change.id),
      rules: proposed(current.rules, change)
    };
  }
  apply({ space, channel, actor, request, version, change }: RuleApplication): Policy {
    if (!Number.isSafeInteger(version) || version < 0) throw new Error('Supply the revision from the preview.');
    const encoded = JSON.stringify(change);
    return this.store.db
      .transaction(() => {
        const prior = this.store.db
          .query<
            Stored & { channel: string; change: string },
            string[]
          >('SELECT channel,version,change,rules FROM board_space_rule_versions WHERE space=? AND actor=? AND request=?')
          .get(space, actor, request);
        if (prior) {
          if (prior.channel !== channel || prior.version !== version + 1 || prior.change !== encoded)
            {throw new Error('This confirmation was already used with different input.');}
          return { version: prior.version, rules: JSON.parse(prior.rules) };
        }
        const current = this.current(space, channel);
        if (current.version !== version) throw new Error('The posting rules changed. Open a fresh preview.');
        const rules = proposed(current.rules, change);
        this.store.db
          .query(
            'INSERT INTO board_space_rule_versions(space,channel,version,actor,request,change,rules,changedAt) VALUES(?,?,?,?,?,?,?,?)'
          )
          .run(space, channel, version + 1, actor, request, encoded, JSON.stringify(rules), Date.now());
        return { version: version + 1, rules };
      })
      .immediate();
  }
  middleware(space: string): Middleware[] {
    const active = this.store.db
      .query(
        `
      SELECT 1 FROM board_space_rule_versions v WHERE space=? AND rules!='[]'
      AND version=(SELECT MAX(version) FROM board_space_rule_versions WHERE space=v.space AND channel=v.channel)
      LIMIT 1`
      )
      .get(space);
    if (!active) return [];
    return [
      async (context) => {
        const { source, author, write } = context;
        const policy = this.current(space, write.channel);
        const result = evaluateRules(
          policy.rules,
          source.kind === 'api' && managedGeneration(author.id.split('+')[0] ?? '') ? 'watcher' : source.kind,
          { kind: write.kind, text: write.text, hasFiles: write.kind === 'post' && write.attachments.length > 0 }
        );
        if (result.rejection) return context.respond(result.rejection);
        if (!result.matched.length) return context.next();
        return context.next({ text: result.text, labels: result.labels });
      }
    ];
  }
}
