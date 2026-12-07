import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { boundedBody } from './board-dm-upload.js';

const id = z.uuid();
const binding = z.strictObject({
  board: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[^/\0]+$/)
    .transform((s) => s.normalize('NFC').toLowerCase().normalize('NFC')),
  channel: z
    .string()
    .max(2048)
    .regex(/^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/),
  installation: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  organizationId: id,
  teamId: id,
  webhookSecretEnv: z
    .string()
    .regex(/^DISWARM_LINEAR_[A-Z0-9_]+$/)
    .optional(),
  tokenEnv: z.string().regex(/^DISWARM_LINEAR_[A-Z0-9_]+$/)
});
export type LinearSource = z.infer<typeof binding>;
export function linearSources(value: unknown): LinearSource[] | undefined {
  if (value === undefined) return;
  const parsed = z.array(binding).safeParse(value);
  if (!parsed.success)
    throw Error(
      'Invalid boardLinearSources. Supply the Board, channel, installation, organizationId, teamId and tokenEnv.'
    );
  const names = parsed.data.map((s) => JSON.stringify([s.board, s.installation]));
  if (new Set(names).size !== names.length)
    throw Error('Each Linear installation must have a single host binding per Board.');
  return parsed.data;
}
export type LinearRequest = (url: string, init: RequestInit) => Promise<Response>;
const endpoint = 'https://api.linear.app/graphql';
const pageSize = 8;
const name = z.object({ name: z.string() });
const pageCursor = z.string().min(1).max(2048);
export const linearIssue = z.object({
  id,
  identifier: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  url: z
    .string()
    .url()
    .refine((s) => new URL(s).origin === 'https://linear.app'),
  team: z.object({ id, key: z.string() }),
  state: name.extend({ type: z.string() }),
  priorityLabel: z.string(),
  assignee: name.nullable(),
  project: name.extend({ id, slugId: z.string() }).nullable(),
  labels: z.object({ nodes: z.array(name) })
});
const comment = z.object({
  id,
  body: z.string(),
  createdAt: z.string(),
  user: name.nullable(),
  issue: z.object({ id }),
  parent: z.object({ id, issue: z.object({ id }) }).nullable()
});
const list = z.object({
  issues: z.object({
    nodes: z.array(linearIssue).max(pageSize),
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: pageCursor.nullable() })
  })
});
const single = z.object({
  issue: linearIssue.extend({
    comments: z.object({
      nodes: z.array(comment).max(pageSize),
      pageInfo: z.object({ hasPreviousPage: z.boolean(), startCursor: pageCursor.nullable() })
    })
  })
});
export const linearIssueFields =
  'id identifier title description url team { id key } state { name type } priorityLabel assignee { name } project { id name slugId } labels(first: 250) { nodes { name } }';
const scope = 'organization { id urlKey } team(id: $team) { id key }';
const readList = `query DiswarmLinearIssues($team: String!, $filter: IssueFilter!, $after: String, $limit: Int!) {
  ${scope} issues(filter: $filter, first: $limit, after: $after, orderBy: createdAt) {
    nodes { ${linearIssueFields} } pageInfo { hasNextPage endCursor } } }`;
const readIssue = `query DiswarmLinearIssue($team: String!, $id: String!, $before: String, $limit: Int!) {
  ${scope} issue(id: $id) { ${linearIssueFields} comments(last: $limit, before: $before, orderBy: createdAt) {
    nodes { id body createdAt user { name } issue { id } parent { id issue { id } } } pageInfo { hasPreviousPage startCursor } } } }`;
const unavailable = () => Error('This Linear source or target is unavailable.');
function targetOf(raw: string) {
  const value = raw.trim();
  if (value.length <= 300) {
    if (id.safeParse(value).success) return { kind: 'issue', key: value.toLowerCase() } as const;
    if (/^[a-z0-9_]+-\d+$/i.test(value)) return { kind: 'issue', key: value.toUpperCase() } as const;
    if (/^[a-z0-9_]+$/i.test(value)) return { kind: 'team', key: value.toUpperCase() } as const;
    const url = URL.canParse(value) && new URL(value);
    if (url && url.origin === 'https://linear.app' && !url.username && !url.password) {
      const match = /^\/([a-z0-9-]+)\/(issue|project)\/([^/]+)(?:\/|$)/i.exec(url.pathname);
      if (match?.[2] === 'issue' && /^[a-z0-9_]+-\d+$/i.test(match[3]!))
        return { kind: 'issue', key: match[3]!.toUpperCase(), workspace: match[1]!.toLowerCase() } as const;
      const slug = match?.[2] === 'project' && /(?:^|-)([0-9a-f]{8,})$/i.exec(match[3]!);
      if (match && slug)
        return { kind: 'project', key: slug[1]!.toLowerCase(), workspace: match[1]!.toLowerCase() } as const;
    }
  }
  throw Error('Use a Linear issue ID or link, a team key, or a Linear project link.');
}
const cursorData = z.object({ after: pageCursor, issueId: id.nullable() });
function cursors(token: string, context: string) {
  const sign = (data: string) =>
    createHmac('sha256', token)
      .update(JSON.stringify(['diswarm-linear-page', context, data]))
      .digest();
  return {
    encode(after: string, issueId: string | null) {
      const data = Buffer.from(JSON.stringify({ after, issueId })).toString('base64url');
      return data + '.' + sign(data).toString('base64url');
    },
    decode(cursor: string) {
      const match = /^([\w-]{1,4096})\.([\w-]{43})$/.exec(cursor);
      if (match && timingSafeEqual(sign(match[1]!), Buffer.from(match[2]!, 'base64url'))) {
        const parsed = cursorData.safeParse(JSON.parse(Buffer.from(match[1]!, 'base64url').toString()));
        if (parsed.success) return parsed.data;
      }
      throw Error('Reopen the Linear source to get a fresh page.');
    }
  };
}
export async function linearGraphQL(
  source: LinearSource,
  query: string,
  variables: Record<string, unknown>,
  request: LinearRequest = (url, init) => fetch(url, init),
  signal?: AbortSignal
): Promise<unknown> {
  const token = process.env[source.tokenEnv]?.trim();
  if (!token) throw unavailable();
  try {
    const response = await request(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
      headers: {
        'content-type': 'application/json',
        authorization: token.startsWith('lin_api_') ? token : 'Bearer ' + token
      },
      body: JSON.stringify({ query, variables })
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw unavailable();
    }
    const envelope = JSON.parse((await boundedBody(response, 2 * 1024 * 1024)).toString());
    if (envelope.errors?.length) throw unavailable();
    return envelope.data;
  } catch {
    throw unavailable();
  }
}
export async function readLinearSource(
  source: LinearSource,
  audience: string,
  raw: string,
  cursor?: string,
  request: LinearRequest = (url, init) => fetch(url, init)
) {
  const target = targetOf(raw);
  const token = process.env[source.tokenEnv]?.trim();
  if (!token) throw unavailable();
  const pages = cursors(
    token,
    JSON.stringify([
      source.board,
      source.installation,
      source.channel,
      source.organizationId,
      source.teamId,
      audience,
      target
    ])
  );
  const position = cursor ? pages.decode(cursor) : undefined;
  const filter = {
    team: { id: { eq: source.teamId } },
    ...(target.kind === 'project' ? { project: { slugId: { eq: target.key } } } : {})
  };
  const variables = {
    team: source.teamId,
    limit: pageSize,
    ...(target.kind === 'issue'
      ? { id: position?.issueId ?? target.key, before: position?.after ?? null }
      : { filter, after: position?.after ?? null })
  };
  let data: unknown;
  try {
    data = await linearGraphQL(source, target.kind === 'issue' ? readIssue : readList, variables, request);
    const origin = z
      .object({ organization: z.object({ id, urlKey: z.string() }), team: z.object({ id, key: z.string() }) })
      .parse(data);
    if (
      origin.organization.id !== source.organizationId ||
      (target.workspace && target.workspace !== origin.organization.urlKey.toLowerCase()) ||
      origin.team.id !== source.teamId ||
      (target.kind === 'team' && target.key !== origin.team.key)
    )
      throw unavailable();
    if (target.kind === 'issue') {
      const { comments, ...details } = single.parse(data).issue;
      const expectedId = position?.issueId ?? target.key;
      if (details.team.id !== source.teamId || (details.id !== expectedId && details.identifier !== expectedId))
        throw unavailable();
      if (comments.nodes.some((c) => c.issue.id !== details.id || (c.parent && c.parent.issue.id !== details.id)))
        throw unavailable();
      const page = comments.pageInfo;
      if (page.hasPreviousPage && !page.startCursor) throw unavailable();
      return {
        kind: 'issue' as const,
        issue: details,
        comments: comments.nodes.reverse().map((c) => ({
          id: c.id,
          body: c.body,
          createdAt: c.createdAt,
          user: c.user,
          parent: c.parent && { id: c.parent.id }
        })),
        next: page.hasPreviousPage ? pages.encode(page.startCursor!, details.id) : null
      };
    }
    const { nodes, pageInfo } = list.parse(data).issues;
    if (
      nodes.some(
        (i) => i.team.id !== source.teamId || (target.kind === 'project' && i.project?.slugId !== target.key)
      ) ||
      (pageInfo.hasNextPage && !pageInfo.endCursor)
    )
      throw unavailable();
    return {
      kind: target.kind,
      issues: nodes.map((i) => ({ ...i, description: i.description?.slice(0, 1500) ?? null })),
      next: pageInfo.hasNextPage ? pages.encode(pageInfo.endCursor!, null) : null
    };
  } catch {
    throw unavailable();
  }
}
