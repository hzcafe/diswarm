import type { Middleware } from '@vercel/board';
import { managedGeneration } from './board-watchers.js';
import { labelEdits } from './board-labels.js';
import type { Store } from './store.js';

const sources = ['api', 'sync', 'schedule', 'watcher', 'client'] as const;
export type RuleSource = (typeof sources)[number];
export type PostingRule = {
  id: string;
  source: RuleSource | 'all';
  prefix: string;
  action: 'reject' | 'strip' | 'label';
  value: string;
};
export type RuleChange = PostingRule | { id: string; action: 'remove' };
type Policy = { version: number; rules: PostingRule[] };
type Stored = { version: number; rules: string };
export function ruleSource(s: unknown): RuleSource {
  if (!sources.includes(s as RuleSource)) throw Error('Choose api, sync, schedule, watcher or client.');
  return s as RuleSource;
}
export function postingRule(input: unknown): RuleChange {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Supply a posting rule.');
  const { id, action, source, prefix, value = '' } = input as Record<string, unknown>;
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(id))
    throw Error('Use a rule ID of up to 32 lowercase letters, numbers and hyphens.');
  if (action === 'remove') {
    if (Object.keys(input).some((k) => k !== 'id' && k !== 'action')) throw Error('A removal takes only the rule ID.');
    return { id, action };
  }
  if (Object.keys(input).some((k) => !['id', 'source', 'prefix', 'action', 'value'].includes(k)))
    throw Error('Unknown posting rule field.');
  if (source !== 'all') ruleSource(source);
  if (typeof prefix !== 'string' || !prefix.trim() || prefix.length > 100 || /[\p{Cc}\p{Cs}]/u.test(prefix))
    throw Error('Enter a literal prefix of 1–100 printable characters.');
  if (typeof value !== 'string' || value.length > 256 || /[\p{Cc}\p{Cs}]/u.test(value))
    throw Error('Use up to 256 printable characters for the rule value.');
  if (action === 'label') labelEdits([value]);
  else if (action === 'reject') {
    if (!value.trim()) throw Error('Enter the explanation the author will receive.');
  } else if (action !== 'strip' || value)
    throw Error('Choose reject with an explanation, label with key=value, or strip with an empty value.');
  return { id, action, source: source as PostingRule['source'], prefix, value };
}
function proposed(rules: PostingRule[], change: RuleChange) {
  const index = rules.findIndex((r) => r.id === change.id);
  if (change.action === 'remove') {
    if (index < 0) throw Error('This rule no longer exists.');
    return rules.filter((r) => r.id !== change.id);
  }
  if (index >= 0) return rules.map((r, i) => (i === index ? change : r));
  if (rules.length === 16) throw Error('A channel supports up to 16 posting rules.');
  return [...rules, change];
}
export function evaluateRules(
  rules: PostingRule[],
  source: RuleSource,
  kind: 'post' | 'edit',
  original: string,
  hasFiles = false
) {
  let text = original,
    rejection: string | null = null;
  const labels: Record<string, string> = {},
    matched: string[] = [];
  for (const rule of rules) {
    if (
      (rule.source !== 'all' && rule.source !== source) ||
      !text.startsWith(rule.prefix) ||
      (rule.action === 'label' && kind === 'edit')
    )
      continue;
    matched.push(rule.id);
    if (rule.action === 'reject') {
      rejection = rule.value;
      break;
    }
    if (rule.action === 'strip') text = text.slice(rule.prefix.length).trimStart();
    else {
      const eq = rule.value.indexOf('=');
      labels[rule.value.slice(0, eq)] = rule.value.slice(eq + 1);
    }
  }
  if (!rejection && matched.length && !text.trim() && !hasFiles)
    rejection = 'The channel’s posting rules would leave the message empty.';
  return { text, labels, matched, rejection };
}

export class BoardPostingRules {
  constructor(private store: Store) {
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
      .map((r) => ({ ...r, change: JSON.parse(r.change) as RuleChange }));
  }
  preview(space: string, channel: string, change: RuleChange) {
    const current = this.current(space, channel);
    return {
      version: current.version,
      previous: current.rules.find((r) => r.id === change.id),
      rules: proposed(current.rules, change)
    };
  }
  apply(space: string, channel: string, actor: string, request: string, version: number, change: RuleChange): Policy {
    if (!Number.isSafeInteger(version) || version < 0) throw Error('Supply the revision from the preview.');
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
            throw Error('This confirmation was already used with different input.');
          return { version: prior.version, rules: JSON.parse(prior.rules) };
        }
        const current = this.current(space, channel);
        if (current.version !== version) throw Error('The posting rules changed. Open a fresh preview.');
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
      async ({ source, author, write, respond, next }) => {
        const policy = this.current(space, write.channel);
        const result = evaluateRules(
          policy.rules,
          source.kind === 'api' && managedGeneration(author.id.split('+')[0]!) ? 'watcher' : source.kind,
          write.kind,
          write.text,
          write.kind === 'post' && write.attachments.length > 0
        );
        if (result.rejection) return respond(result.rejection);
        if (!result.matched.length) return next();
        return next({ text: result.text, labels: result.labels });
      }
    ];
  }
}
