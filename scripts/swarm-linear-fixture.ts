import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import type { LinearRequest, LinearSource } from '../src/board-linear.js';

const uuid = (n: number) => '51de0000-0000-4100-8000-' + String(n).padStart(12, '0');
export function startLinearFixture(mirroring = false) {
  const tokenEnv = 'DISWARM_LINEAR_PILOT_' + randomUUID().replaceAll('-', '').toUpperCase();
  const secret = 'lin_api_' + randomUUID();
  const hookEnv = tokenEnv + '_WEBHOOK',
    hookSecret = randomUUID();
  if (mirroring) process.env[hookEnv] = hookSecret;
  process.env[tokenEnv] = secret;
  const source: LinearSource = {
    board: 'review-room',
    channel: 'integrations/linear',
    installation: 'linear-pilot',
    organizationId: uuid(1),
    teamId: uuid(2),
    ...(mirroring ? { webhookSecretEnv: hookEnv } : {}),
    tokenEnv
  };
  const team = { id: source.teamId, key: 'ENG' };
  const project = { id: uuid(3), name: 'Preview', slugId: 'cafe1234' };
  const issueId = uuid(20);
  let marker = 'Reviewed forum patch',
    count = 0;
  const human = { id: uuid(50), name: 'Artist' },
    bot = uuid(51);
  const mirrorIssue = {
    id: issueId,
    identifier: 'ENG-100',
    title: 'Select a preview',
    description: '',
    team,
    creator: human,
    updatedAt: new Date().toISOString(),
    state: { name: 'Review', type: 'started' },
    priorityLabel: 'High',
    assignee: null,
    project,
    labels: { nodes: [{ name: 'preview' }] },
    url: 'https://linear.app/pilot/issue/ENG-100'
  };
  const mirrorComments = new Map<
    string,
    {
      id: string;
      body: string;
      parent: { id: string; issue: { id: string } } | null;
      user: typeof human;
      updatedAt: string;
    }
  >();
  const addComment = (n: number, body: string, parent?: number) => {
    const id = uuid(n);
    mirrorComments.set(id, {
      id,
      body,
      parent: parent ? { id: uuid(parent), issue: { id: issueId } } : null,
      user: human,
      updatedAt: new Date().toISOString()
    });
    return id;
  };
  let offline = false;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (req.headers.get('authorization') !== secret || req.method !== 'POST')
        return new Response(null, { status: 401 });
      const { query, variables: v } = await req.json();
      if (query.includes('query DiswarmMirror')) {
        if (offline) return new Response(null, { status: 503 });
        count++;
        if (query.includes('query DiswarmMirrorIssue'))
          return Response.json({
            data: {
              organization: { id: source.organizationId },
              viewer: { id: bot },
              issue: v.id === issueId ? { ...mirrorIssue } : null
            }
          });
        const comment = mirrorComments.get(v.id);
        return Response.json({
          data: {
            organization: { id: source.organizationId },
            comment: comment ? { ...comment, issue: { id: issueId, team } } : null
          }
        });
      }
      if (v.team !== source.teamId || v.limit !== 8 || !query.includes('organization { id urlKey }'))
        return Response.json({ errors: [{ message: 'bad scope' }] });
      ++count;
      const issues = Array.from({ length: 11 }, (_, i) => ({
        id: uuid(20 + i),
        identifier: 'ENG-' + (100 - i),
        team,
        project,
        title: 'Preview ' + i,
        description: i === 0 ? marker : 'Review rendering',
        url: 'https://linear.app/pilot/issue/ENG-' + (100 - i),
        state: { name: 'Review', type: 'started' },
        priorityLabel: 'High',
        assignee: { name: 'Pilot' },
        labels: { nodes: [{ name: 'preview' }] }
      }));
      const scope = { organization: { id: source.organizationId, urlKey: 'pilot' }, team };
      if (query.includes('query DiswarmLinearIssues(') && v.filter?.team?.id?.eq === team.id) {
        const filtered = issues.filter((i) => !v.filter.project || i.project.slugId === v.filter.project.slugId.eq);
        const start = v.after === null ? 0 : filtered.findIndex((i) => i.id === v.after) + 1;
        if (v.after !== null && !start) return Response.json({ errors: [{ message: 'invalid page' }] });
        const nodes = filtered.slice(start, start + v.limit);
        return Response.json({
          data: {
            ...scope,
            issues: {
              nodes,
              pageInfo: { hasNextPage: start + nodes.length < filtered.length, endCursor: nodes.at(-1)?.id ?? null }
            }
          }
        });
      }
      if (!query.includes('query DiswarmLinearIssue(')) return new Response(null, { status: 400 });
      const issue = issues.find((i) => [i.id, i.identifier].includes(v.id));
      if (!issue) return Response.json({ data: { ...scope, issue: null } });
      const comments = Array.from({ length: issue.id === issueId ? 11 : 0 }, (_, i) => ({
        id: uuid(100 + i),
        body: marker + ' · ' + (i + 1),
        createdAt: new Date(1_750_000_000_000 + i * 1000).toISOString(),
        user: { name: 'Reviewer' },
        issue: { id: issue.id },
        parent: i ? { id: uuid(99 + i), issue: { id: issue.id } } : null
      }));
      const start = v.before === null ? 0 : comments.findIndex((c) => c.id === v.before) + 1;
      if (v.before !== null && !start) return Response.json({ errors: [{ message: 'invalid page' }] });
      const nodes = comments.slice(start, start + v.limit).reverse();
      return Response.json({
        data: {
          ...scope,
          issue: {
            ...issue,
            comments: {
              nodes,
              pageInfo: { hasPreviousPage: start + nodes.length < comments.length, startCursor: nodes[0]?.id ?? null }
            }
          }
        }
      });
    }
  });
  const request: LinearRequest = (url, init) => {
    assert.equal(url, 'https://api.linear.app/graphql');
    return fetch(new URL('/graphql', server.url), init);
  };
  return {
    source,
    request,
    issueId,
    project,
    mirrorIssue,
    mirrorComments,
    human,
    bot,
    addComment,
    offline(value: boolean) {
      offline = value;
    },
    event(type: 'Issue' | 'Comment', action: 'create' | 'update' | 'remove', id = issueId) {
      return {
        type,
        action,
        actor: { ...human, type: 'user' },
        organizationId: source.organizationId,
        webhookTimestamp: Date.now(),
        data: type === 'Issue' ? { id, teamId: source.teamId } : { id, issueId }
      };
    },
    async send(port: number, event: unknown, delivery = randomUUID() as string, bad = false) {
      const raw = JSON.stringify(event);
      const response = await fetch(
        'http://127.0.0.1:' + port + '/webhooks/linear/' + source.board + '/' + source.installation,
        {
          method: 'POST',
          body: raw,
          headers: {
            'content-type': 'application/json',
            'linear-delivery': delivery,
            'linear-signature': bad ? '0'.repeat(64) : createHmac('sha256', hookSecret).update(raw).digest('hex')
          }
        }
      );
      return response.status;
    },
    setMarker(value: string) {
      marker = value;
    },
    get requests() {
      return count;
    },
    close() {
      server.stop(true);
      delete process.env[tokenEnv];
      if (mirroring) delete process.env[hookEnv];
    }
  };
}
