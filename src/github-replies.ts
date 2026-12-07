import { connectGitHubApp, githubAPI, type GitHubAppTarget, type GitHubHTTP } from './github-app.js';

export type ReplyTarget = {
  kind: 'pull' | 'issue';
  number: number;
  externalId: number;
  inlineId: number | null;
  parent: number | null;
};
type RemoteComment = {
  id: number;
  body: string;
  user?: { id: number };
  issue_url?: string;
  pull_request_url?: string;
  in_reply_to_id?: number;
};
const mismatch = () => Error('GitHub could not verify the selected reply destination.');

export async function githubReplies(app: GitHubAppTarget, item: ReplyTarget, io: GitHubHTTP) {
  const { token, checkGrant } = await connectGitHubApp(
    app,
    { [item.kind === 'issue' ? 'issues' : 'pull_requests']: 'write' },
    io
  );
  const api = <T>(path: string, payload?: unknown) => githubAPI<T>(io, token, path, payload);
  const repo = '/repos/' + app.repository;
  const timeline = repo + '/issues/' + item.number;
  const pull = repo + '/pulls/' + item.number;
  const base = item.kind === 'issue' ? timeline : pull;
  const at = (url: unknown, path: string) =>
    typeof url === 'string' && url.toLowerCase() === 'https://api.github.com' + path.toLowerCase();
  const subject = await api<{ id: number; number: number; url: string; pull_request?: unknown }>(base);
  if (
    subject.id !== item.externalId ||
    subject.number !== item.number ||
    !at(subject.url, base) ||
    (item.kind === 'issue' && subject.pull_request)
  )
    throw mismatch();
  const inline = item.parent !== null;
  if (inline) {
    if (item.kind !== 'pull' || !item.inlineId) throw mismatch();
    const selected = await api<RemoteComment>(repo + '/pulls/comments/' + item.inlineId);
    if (
      selected.id !== item.inlineId ||
      !at(selected.pull_request_url, pull) ||
      (selected.in_reply_to_id ?? selected.id) !== item.parent
    )
      throw mismatch();
    if (item.inlineId !== item.parent) {
      const root = await api<RemoteComment>(repo + '/pulls/comments/' + item.parent);
      if (root.id !== item.parent || root.in_reply_to_id != null || !at(root.pull_request_url, pull))
        throw mismatch();
    }
  }
  const matches = (c: RemoteComment, body: string) =>
    Number.isSafeInteger(c.id) &&
    c.id > 0 &&
    c.user?.id === app.botUserId &&
    c.body === body &&
    (inline ? at(c.pull_request_url, pull) && c.in_reply_to_id === item.parent : at(c.issue_url, timeline));
  const collection = (inline ? pull : timeline) + '/comments';
  async function read(id: number, body: string) {
    const result = await api<RemoteComment>(repo + (inline ? '/pulls' : '/issues') + '/comments/' + id);
    if (result.id !== id || !matches(result, body))
      throw Error('GitHub reply read-back differs from the confirmed message.');
    return result.id;
  }
  return {
    checkGrant,
    read,
    async post(body: string) {
      const result = await api<RemoteComment>(
        inline ? collection + '/' + item.parent + '/replies' : collection,
        { body }
      );
      if (!matches(result, body)) throw Error('The GitHub reply receipt needs reconciliation.');
      return result.id;
    },
    async find(body: string) {
      let found: number | undefined;
      for (let page = 1; page <= 100; page++) {
        const rows = await api<RemoteComment[]>(collection + '?per_page=100&page=' + page);
        for (const row of rows) {
          if (!matches(row, body)) continue;
          if (found !== undefined && found !== row.id)
            throw Error('More than one matching GitHub reply requires inspection.');
          found = row.id;
        }
        if (rows.length < 100) return found === undefined ? undefined : read(found, body);
      }
      throw Error('The GitHub discussion exceeds the reply recovery scan limit.');
    }
  };
}
