import type { PullRequestConfig } from './config.js';
import {
  connectGitHubApp,
  githubAPI,
  PublicationDenied,
  type GitHubHTTP,
  type RepoIdentity
} from './github-app.js';

export type WorkflowSubject = { number: number; pullId: number; head: string };
type Branch = { ref: string; sha: string; repo: RepoIdentity | null };
type Pull = { id: number; number: number; state: string; user: { id: number }; head: Branch; base: Branch };
type Run = {
  id: number;
  workflow_id: number;
  path: string;
  event: string;
  run_number: number;
  run_attempt: number;
  head_sha: string;
  head_branch: string;
  status: string;
  conclusion: string | null;
  repository: RepoIdentity;
  head_repository: RepoIdentity | null;
  pull_requests: { id: number; number: number }[];
};
export const failedWorkflow = (conclusion: string | null) =>
  conclusion === 'failure' || conclusion === 'timed_out';
const positive = (id: number) => Number.isSafeInteger(id) && id > 0;

export async function workflowAttempt(
  target: PullRequestConfig,
  subject: WorkflowSubject,
  id: number,
  write: boolean,
  authorize: () => Promise<void>,
  io: GitHubHTTP = { request: (url, init) => fetch(url, init) }
) {
  await authorize();
  const app = await connectGitHubApp(
    target,
    { pull_requests: 'read', actions: write ? 'write' : 'read' },
    io
  );
  const root = '/repos/' + target.repository;
  const get = async <T>(path: string) => {
    await app.checkGrant();
    return githubAPI<T>(io, app.token, root + path);
  };
  const same = (repo: RepoIdentity | null) =>
    repo?.id === target.repositoryId && repo.full_name.toLowerCase() === target.repository.toLowerCase();
  const pull = async () => {
    const p = await get<Pull>('/pulls/' + subject.number);
    if (
      p.id !== subject.pullId ||
      p.number !== subject.number ||
      p.state !== 'open' ||
      p.user?.id !== target.botUserId ||
      !same(p.base.repo) ||
      !same(p.head.repo) ||
      p.head.sha !== subject.head
    )
      throw new PublicationDenied('The original PR closed or its commit or repository changed.');
    return p;
  };
  const pr = await pull();
  const path = '/actions/runs/' + id;
  const associated = (r: Run) =>
    r.head_sha === subject.head &&
    r.head_branch === pr.head.ref &&
    same(r.repository) &&
    same(r.head_repository) &&
    (r.event === 'push' ||
      (r.event === 'pull_request' &&
        Array.isArray(r.pull_requests) &&
        r.pull_requests.some((p) => p.id === pr.id && p.number === pr.number)));
  const read = async () => {
    const r = await get<Run>(path);
    if (
      r.id !== id ||
      !associated(r) ||
      !positive(r.workflow_id) ||
      !positive(r.run_number) ||
      !positive(r.run_attempt) ||
      (r.status === 'completed' && !r.conclusion) ||
      !r.path ||
      !r.status
    )
      throw new PublicationDenied(
        'This Actions run does not belong to the publishing PR and its current commit.'
      );
    return r;
  };
  const run = await read();
  // A manual dispatch or a run from another PR can use the same commit. Compare like triggers and PRs.
  const query = new URLSearchParams({
    head_sha: subject.head,
    branch: pr.head.ref,
    event: run.event,
    per_page: '100'
  });
  let found = false;
  for (let page = 1; ; page++) {
    query.set('page', String(page));
    const runs = await get<{ total_count: number; workflow_runs: Run[] }>(
      '/actions/workflows/' + run.workflow_id + '/runs?' + query
    );
    if (
      !Number.isSafeInteger(runs.total_count) ||
      runs.total_count > 1000 ||
      !Array.isArray(runs.workflow_runs) ||
      runs.workflow_runs.length > 100 ||
      page > 10
    )
      throw new PublicationDenied('GitHub could not establish the current workflow run for this commit.');
    for (const other of runs.workflow_runs) {
      if (other.workflow_id !== run.workflow_id || other.event !== run.event || !associated(other)) continue;
      if (other.run_number > run.run_number)
        throw new PublicationDenied('A newer run of this workflow already covers the same commit.');
      if (other.id === id) found = true;
    }
    if (page * 100 >= runs.total_count) break;
    if (runs.workflow_runs.length !== 100) throw Error('The GitHub workflow list changed during the read.');
  }
  if (!found) throw new PublicationDenied('The selected run is absent from the current workflow history.');
  await authorize();
  const retry = async (claim: () => boolean) => {
    if (!write) throw new PublicationDenied('This connection can only read workflow runs.');
    const latest = await read();
    if (
      latest.run_attempt !== run.run_attempt ||
      latest.status !== 'completed' ||
      !failedWorkflow(latest.conclusion) ||
      latest.run_number !== run.run_number ||
      latest.event !== run.event ||
      latest.workflow_id !== run.workflow_id ||
      latest.path !== run.path
    )
      throw new PublicationDenied('The workflow attempt changed before the retry.');
    await pull();
    await app.checkGrant();
    await authorize();
    if (claim()) await githubAPI(io, app.token, root + path + '/rerun-failed-jobs', {}, 'empty');
  };
  return { run, retry };
}
