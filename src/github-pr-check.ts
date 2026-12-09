import { sha256Json } from './digest.js';
import type { PullRequestConfig } from './config.js';
import { connectGitHubApp, matchesPublishedPull, positiveId, PublicationDenied, type GitHubHTTP, type GitHubPull } from './github-app.js';

type Pull = GitHubPull & { merged: boolean; draft: boolean };
type Review = {
  id: number;
  state: string;
  commit_id: string | null;
  user: { id: number } | null;
  submitted_at: string | null;
  body?: string | null;
  pull_request_url: string;
};
type Comment = {
  id: number;
  user: { id: number } | null;
  updated_at: string;
  pull_request_url?: string;
  issue_url?: string;
  commit_id?: string;
  body?: string | null;
  pull_request_review_id?: number;
};
type Check = { id: number; head_sha: string; name: string; status: string; conclusion: string | null };
type Status = { id: number; context: string; state: string; created_at: string };
type Entry = { label: string; link: string };
const anchors = { inline: '#discussion_r', discussion: '#issuecomment-', review: '#pullrequestreview-' };
export type PRObservation = {
  head: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  fingerprint: string;
  changes: Entry[];
  earlier: number;
  approvals: number;
  failed: Entry[];
  pending: number;
  passed: number;
  comments: number;
  latestComment?: Entry;
};

const sha = (value: string) => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(value);
const clean = (name: string) =>
  name
    .replace(/[^\p{L}\p{N} ._/-]/gu, ' ')
    .trim()
    .slice(0, 72) || 'check';

/** All requests in one observation use a single-repository read-only installation token. */
export async function inspectPull(
  target: PullRequestConfig,
  number: number,
  id: number,
  guard: () => Promise<void>,
  io?: GitHubHTTP,
  reviewContext?: (excerpts: string[]) => void
): Promise<PRObservation> {
  await guard();
  const app = await connectGitHubApp(target, { pull_requests: 'read', checks: 'read', statuses: 'read' }, io);
  const api = async <T>(path: string) => {
    await app.checkGrant();
    await guard();
    return app.api<T>(path);
  };
  const pullPath = '/pulls/' + number;
  const link = 'https://github.com/' + target.repository + '/pull/' + number;
  const read = async () => {
    const p = await api<Pull>(pullPath);
    if (
      !matchesPublishedPull(target, p, { number, pullId: id }) ||
      !sha(p.head.sha) ||
      typeof p.merged !== 'boolean' ||
      typeof p.draft !== 'boolean'
    )
      throw new PublicationDenied('The provider PR no longer matches its registered identity.');
    return {
      head: p.head.sha,
      state: p.state === 'closed' ? (p.merged ? ('merged' as const) : ('closed' as const)) : ('open' as const),
      draft: p.draft
    };
  };
  const p = await read();
  const result: PRObservation = {
    ...p,
    changes: [],
    earlier: 0,
    approvals: 0,
    failed: [],
    pending: 0,
    passed: 0,
    comments: 0,
    fingerprint: ''
  };
  if (p.state !== 'open') return { ...result, fingerprint: sha256Json(p) };
  async function pages<T extends { id: number }>(path: string, checks = false) {
    const rows = new Map<number, T>();
    for (let page = 1; ; page++) {
      const url = path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page;
      const source = checks ? (await api<{ check_runs: T[] }>(url)).check_runs : await api<T[]>(url);
      if (!Array.isArray(source) || source.length > 100)
        throw Error('GitHub returned an incomplete PR check-in page.');
      for (const row of source) {
        if (!positiveId(row.id) || rows.has(row.id)) throw Error('GitHub pagination changed during the check-in.');
        rows.set(row.id, row);
      }
      if (source.length < 100) return [...rows.values()].sort((a, b) => a.id - b.id);
    }
  }
  const reviews = await pages<Review>(pullPath + '/reviews');
  const latest = new Map<string, Review>();
  const discussion: [keyof typeof anchors, number, string][] = [];
  for (const r of reviews) {
    if (r.pull_request_url.toLowerCase() !== app.url(pullPath).toLowerCase())
      throw Error('GitHub returned a review from another PR.');
    if (!r.submitted_at || r.state === 'PENDING') continue;
    if (r.state === 'COMMENTED') discussion.push(['review', r.id, r.submitted_at]);
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state) || !r.user) continue;
    const key = r.user.id + '/' + (r.commit_id ?? 'unknown');
    const old = latest.get(key);
    if (!old || Date.parse(old.submitted_at!) <= Date.parse(r.submitted_at)) latest.set(key, r);
  }
  const requested = new Set<number>();
  const excerpts: string[] = [];
  for (const r of latest.values()) {
    if (r.state === 'DISMISSED') continue;
    if (r.commit_id !== p.head) result.earlier++;
    else if (r.state === 'APPROVED') result.approvals++;
    else {
      result.changes.push({ label: 'Changes requested', link: link + '#pullrequestreview-' + r.id });
      requested.add(r.id);
      if (reviewContext && r.body?.trim() && excerpts.length < 8)
        excerpts.push('Review ' + r.id + ' · ' + r.body.trim().slice(0, 600));
    }
  }
  for (const [kind, parent, urlField] of [
    ['inline', pullPath, 'pull_request_url'],
    ['discussion', '/issues/' + number, 'issue_url']
  ] as const) {
    for (const c of await pages<Comment>(parent + '/comments')) {
      if (c.user?.id === target.botUserId) continue;
      if (c[urlField]?.toLowerCase() !== app.url(parent).toLowerCase())
        throw Error('GitHub returned a comment from another PR.');
      if (!Number.isFinite(Date.parse(c.updated_at))) throw Error('Invalid GitHub comment date.');
      if (
        reviewContext &&
        kind === 'inline' &&
        c.commit_id === p.head &&
        requested.has(c.pull_request_review_id ?? 0) &&
        c.body?.trim() &&
        excerpts.length < 8
      )
        excerpts.push('Code comment ' + c.id + ' · ' + c.body.trim().slice(0, 600));
      discussion.push([kind, c.id, c.updated_at]);
    }
  }
  discussion.sort((a, b) => Date.parse(a[2]) - Date.parse(b[2]) || a[1] - b[1] || a[0].localeCompare(b[0]));
  const last = discussion.at(-1);
  result.comments = discussion.length;
  if (last)
    result.latestComment = {
      label: 'Latest comment',
      link: link + anchors[last[0]] + last[1]
    };
  const commit = '/commits/' + p.head;
  const runs = await pages<Check>(commit + '/check-runs?filter=latest', true);
  for (const c of runs) {
    if (c.head_sha !== p.head) throw Error('A check belongs to a different commit.');
    if (c.status !== 'completed') result.pending++;
    else if (['success', 'neutral', 'skipped'].includes(c.conclusion ?? '')) result.passed++;
    else
      result.failed.push({
        label: clean(c.name),
        link: 'https://github.com/' + target.repository + '/runs/' + c.id
      });
  }
  const contexts = new Map<string, Status>();
  for (const s of await pages<Status>(commit + '/statuses')) {
    const prior = contexts.get(s.context);
    if (!prior || Date.parse(prior.created_at) <= Date.parse(s.created_at)) contexts.set(s.context, s);
  }
  for (const s of contexts.values()) {
    if (s.state === 'pending') result.pending++;
    else if (s.state === 'success') result.passed++;
    else result.failed.push({ label: clean(s.context), link: link + '/checks' });
  }
  const end = await read();
  if (end.head !== p.head || end.state !== p.state || end.draft !== p.draft)
    throw Error('The PR changed during its check-in. Diswarm will reread it.');
  // Ignore fetch time and response ordering. Edits to a discussion still count as a change.
  result.fingerprint = sha256Json([
    result,
    discussion,
    [...latest.values()].map((r) => [
      r.id,
      r.state,
      r.commit_id,
      ...(r.state === 'CHANGES_REQUESTED' && r.body ? [sha256Json(r.body)] : [])
    ])
  ]);
  reviewContext?.(excerpts);
  return result;
}
