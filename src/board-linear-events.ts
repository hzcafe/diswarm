import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  linearGraphQL,
  linearIssue,
  linearIssueFields,
  type LinearRequest,
  type LinearSource
} from './board-linear.js';
import type { Store } from './store.js';

const id = z.uuid();
const person = z.object({ id, name: z.string() });
const ref = z.object({ id });
const hook = z.object({
  type: z.enum(['Issue', 'Comment']),
  action: z.enum(['create', 'update', 'remove']),
  organizationId: id,
  actor: z.object({ id: id.optional(), name: z.string().optional(), type: z.string().optional() }).nullish(),
  data: z.object({
    id,
    issueId: id.optional(),
    issue: ref.nullish(),
    teamId: id.optional(),
    team: ref.nullish(),
    archivedAt: z.string().nullish()
  })
});
export function linearEvent(payload: unknown, source: LinearSource) {
  const input = z.object({ type: z.string(), action: z.string(), organizationId: id }).parse(payload);
  if (
    input.organizationId !== source.organizationId ||
    !['Issue', 'Comment'].includes(input.type) ||
    !['create', 'update', 'remove'].includes(input.action)
  )
    return;
  const { type, action, data, actor } = hook.parse(payload);
  const team = data.teamId ?? data.team?.id;
  if ((team && team !== source.teamId) || (type === 'Issue' && action === 'remove')) return;
  const issue = type === 'Issue' ? data.id : (data.issueId ?? data.issue?.id);
  if (!issue) throw Error('Missing Linear issue ID.');
  return {
    type,
    action,
    issue,
    comment: type === 'Comment' ? data.id : null,
    actorId: actor?.id ?? null,
    actorName: actor?.name?.slice(0, 180) ?? 'Linear',
    mayOpen: type === 'Comment' || action === 'create' || (actor?.type === 'user' && !data.archivedAt)
  };
}
export type LinearEvent = NonNullable<ReturnType<typeof linearEvent>>;
const issueFields = linearIssueFields.replace('assignee { name }', 'assignee { name displayName url }');
const snapshotIssue = linearIssue.extend({
  creator: person.nullable(),
  updatedAt: z.iso.datetime({ offset: true }),
  assignee: z.object({ name: z.string(), displayName: z.string(), url: z.string() }).nullable()
});
const snapshotComment = z.object({
  id,
  body: z.string(),
  updatedAt: z.iso.datetime({ offset: true }),
  issue: z.object({ id, team: ref }),
  parent: z.object({ id, issue: ref }).nullable(),
  user: person.nullable()
});
const readIssue = `query DiswarmMirrorIssue($id:String!){ organization { id } viewer { id } issue(id:$id) { ${issueFields} creator { id name } updatedAt } }`;
const readComment =
  'query DiswarmMirrorComment($id:String!){ organization { id } comment(id:$id) { id body updatedAt issue { id team { id } } parent { id issue { id } } user { id name } } }';
type RemotePerson = z.infer<typeof person>;
type Part = {
  id: string;
  parent: string | null;
  author: RemotePerson | null;
  text: string;
  updated: number;
  labels?: Record<string, string>;
};
type Snapshot = { issue: Part; comments: Part[]; mayOpen: boolean };
const slug = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/^[-_.]+|-+$/g, '');
function labels(issue: z.infer<typeof snapshotIssue>) {
  const labels: Record<string, string> = { issue: issue.identifier, state: issue.state.type };
  if (issue.priorityLabel !== 'No priority') labels.priority = slug(issue.priorityLabel);
  if (issue.project) labels.project = slug(issue.project.name).slice(0, 256);
  if (issue.assignee) {
    const handle = /\/profiles\/([^/?#]+)/.exec(issue.assignee.url)?.[1] ?? issue.assignee.displayName;
    if (slug(handle)) labels[('assignee.' + slug(handle)).slice(0, 64)] = handle.replace(/\p{Cc}/gu, '').slice(0, 256);
  }
  for (const item of issue.labels.nodes) {
    const key = slug(item.name);
    if (key) labels[('tag.' + key).slice(0, 64)] = item.name.replace(/\p{Cc}/gu, '').slice(0, 256);
  }
  return labels;
}
export async function readMirrorEvent(
  source: LinearSource,
  event: LinearEvent,
  http?: LinearRequest,
  knownParent: (id: string) => boolean = () => false,
  signal?: AbortSignal
): Promise<Snapshot | null> {
  const remote = await linearGraphQL(source, readIssue, { id: event.issue }, http, signal);
  const data = z.object({ organization: ref, viewer: ref, issue: snapshotIssue.nullable() }).parse(remote);
  const issue = data.issue;
  if (
    data.organization.id !== source.organizationId ||
    !issue ||
    issue.id !== event.issue ||
    issue.team.id !== source.teamId ||
    (event.type === 'Comment' && data.viewer.id === event.actorId)
  )
    return null;
  const root: Part = {
    id: issue.id,
    parent: null,
    author: issue.creator,
    updated: Date.parse(issue.updatedAt),
    labels: labels(issue),
    text:
      issue.identifier + ': ' + issue.title + '\n' + issue.url + (issue.description ? '\n\n' + issue.description : '')
  };
  const comments: Part[] = [];
  const seen = new Set<string>();
  let commentId = event.action === 'remove' ? null : event.comment;
  while (commentId) {
    if (seen.has(commentId) || seen.size >= 128) throw Error('Invalid Linear comment ancestry.');
    seen.add(commentId);
    const response = await linearGraphQL(source, readComment, { id: commentId }, http, signal);
    const { organization, comment } = z
      .object({ organization: ref, comment: snapshotComment.nullable() })
      .parse(response);
    if (
      organization.id !== source.organizationId ||
      !comment ||
      comment.id !== commentId ||
      comment.issue.id !== issue.id ||
      comment.issue.team.id !== source.teamId ||
      (comment.parent && comment.parent.issue.id !== issue.id)
    )
      return null;
    comments.push({
      id: comment.id,
      parent: comment.parent?.id ?? issue.id,
      author: comment.user,
      updated: Date.parse(comment.updatedAt),
      text: comment.body
    });
    const parent = comment.parent?.id;
    commentId = parent && !knownParent(parent) ? parent : null;
  }
  return { issue: root, comments: comments.reverse(), mayOpen: event.mayOpen && data.viewer.id !== event.actorId };
}
type API = <T>(path: string, body?: unknown) => Promise<T>;
type Receipt = { message: string | null; updated: number; digest: string; labels: string; removed: number };
export class LinearProjection {
  constructor(private store: Store) {
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS board_linear_objects(space TEXT, installation TEXT, thread TEXT, object TEXT, message TEXT, updated INTEGER NOT NULL, digest TEXT NOT NULL, labels TEXT NOT NULL, removed INTEGER NOT NULL, PRIMARY KEY(space,installation,thread,object))'
    );
  }
  known(space: string, source: LinearSource, issue: string, comment: string) {
    const thread = source.installation + ':' + source.teamId + ':' + issue;
    return !!this.store.db
      .query(
        'SELECT 1 FROM board_linear_objects WHERE space=? AND installation=? AND thread=? AND object=? AND message IS NOT NULL'
      )
      .get(space, source.installation, thread, comment);
  }
  async apply(
    space: string,
    source: LinearSource,
    event: LinearEvent,
    view: Snapshot,
    api: API,
    read: (message: string) => Promise<{ text: string; deleted?: boolean | null; labels: Record<string, string> }>
  ) {
    const key = source.installation,
      channel = key + ':' + source.teamId,
      thread = channel + ':' + event.issue;
    const row = (id: string) =>
      this.store.db
        .query<
          Receipt,
          string[]
        >('SELECT message,updated,digest,labels,removed FROM board_linear_objects WHERE space=? AND installation=? AND thread=? AND object=?')
        .get(space, key, thread, id);
    const save = (
      id: string,
      message: string | null,
      updated: number,
      digest: string,
      labels: string,
      removed: number
    ) =>
      this.store.db
        .query(
          'INSERT OR REPLACE INTO board_linear_objects(space,installation,thread,object,message,updated,digest,labels,removed) VALUES(?,?,?,?,?,?,?,?,?)'
        )
        .run(space, key, thread, id, message, updated, digest, labels, removed);
    const author = (p: RemotePerson | null) => ({
      id: key + ':user:' + (p?.id ?? 'unknown'),
      name: p?.name ?? 'Linear',
      handle: p?.name ?? 'linear',
      avatar: null,
      isBot: !p
    });
    const sender = author(event.actorId ? { id: event.actorId, name: event.actorName } : null);
    const origin = (p: Part) => ({
      channel,
      thread,
      message: p.id,
      context: null,
      subthread: p.parent && p.parent !== event.issue ? thread + ':c:' + p.parent : null
    });
    const find = async (id: string) =>
      (await api<{ message: string | null }>('/sync/find?' + new URLSearchParams({ thread, message: id }))).message;
    if (event.action === 'remove' && event.comment) {
      const old = row(event.comment);
      if (old?.removed) return;
      const message = old?.message ?? (await find(event.comment));
      if (message)
        await api('/sync/imports', {
          op: 'delete',
          author: sender,
          from: key,
          origin: { thread, message: event.comment }
        });
      save(event.comment, message, old?.updated ?? 0, '', '[]', 1);
      return;
    }
    const posted = new Map<string, string>();
    for (const item of [view.issue, ...view.comments]) {
      const previous = row(item.id);
      if (previous?.removed) return;
      const text = item.text.slice(0, 10000).replace(/[\uD800-\uDBFF]$/u, '');
      const keys = Object.keys(item.labels ?? {}).sort();
      const digest = createHash('sha256')
        .update(JSON.stringify([text, keys.map((k) => [k, item.labels![k]])]))
        .digest('hex');
      let message = previous?.message ?? (await find(item.id));
      if (message && previous && (previous.updated > item.updated || previous.digest === digest)) {
        if (item.updated > previous.updated) save(item.id, message, item.updated, digest, previous.labels, 0);
        posted.set(item.id, message);
        continue;
      }
      const location = origin(item);
      if (!message) {
        if (!item.parent && !view.mayOpen) return;
        const re = item.parent
          ? (posted.get(item.parent) ?? row(item.parent)?.message ?? (await find(item.parent)))
          : undefined;
        if (item.parent && !re) throw Error('Linear parent unavailable.');
        const receipt = await api<{ message: string | null }>('/sync/imports', {
          op: 'post',
          from: key,
          author: author(item.author),
          source: { key, channel, thread },
          origin: location,
          ...(re ? { re } : { channel: source.channel }),
          text,
          labels: item.labels,
          noSync: true,
          id: createHash('sha256')
            .update(JSON.stringify(['diswarm-linear', space, key, thread, item.id]))
            .digest('hex')
        });
        if (!receipt.message) throw Error('Board declined the Linear import.');
        message = receipt.message;
      } else {
        const current = await read(message);
        if (current.deleted) {
          save(item.id, message, item.updated, '', '[]', 1);
          return;
        }
        if (current.text !== text)
          await api('/sync/imports', {
            op: 'edit',
            from: key,
            author: sender,
            origin: { thread, message: item.id },
            text,
            source: { key, channel, thread }
          });
        if (item.labels) {
          const owned = (k: string) =>
            ['issue', 'state', 'priority', 'project'].includes(k) || k.startsWith('tag.') || k.startsWith('assignee.');
          const unset = Object.keys(current.labels).filter((k) => owned(k) && !Object.hasOwn(item.labels!, k));
          const set = Object.fromEntries(Object.entries(item.labels).filter(([k, v]) => current.labels[k] !== v));
          if (unset.length || Object.keys(set).length)
            await api('/sync/imports', {
              op: 'labels',
              from: key,
              author: sender,
              origin: { thread, message: item.id },
              set,
              unset
            });
        }
      }
      save(item.id, message, item.updated, digest, JSON.stringify(keys), 0);
      posted.set(item.id, message);
    }
  }
}
