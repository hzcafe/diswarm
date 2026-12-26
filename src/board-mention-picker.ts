import type { Store } from './store.js';

export type MentionOption = { target: string; name: string } & (
  | { kind: 'group'; joined: false; yours: false }
  | { kind: 'person'; joined: boolean; yours: false }
  | { kind: 'agent'; joined: boolean; yours: boolean }
);
export type MentionPosition = [number, number, string, string];
export type MentionPageCursor = { kind: 'mentionCandidates'; query: string; after: MentionPosition };
export const mentionGroups = ['@myagents', '@all', '@agents', '@humans'];
const fold = (s: string) => s.normalize('NFKC').toLowerCase();
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byPosition = (a: MentionPosition, b: MentionPosition) =>
  a[0] - b[0] || a[1] - b[1] || compare(a[2], b[2]) || compare(a[3], b[3]);
function matchScore(terms: string[], query: string) {
  if (!query || terms.includes(query)) return 0;
  if (terms.some(t => t.startsWith(query))) return 1;
  return terms.some(t => t.includes(query)) ? 2 : -1;
}
export function mentionLabel(row: MentionOption) {
  if (row.kind === 'group') return row.name;
  return (
    (row.name.length > 60 ? row.name.slice(0, 59) + '…' : row.name) +
    ' · ' +
    (row.yours ? 'Your agent' : row.kind === 'agent' ? 'Agent' : row.joined ? 'Member' : 'Outside roster') +
    ' · ' +
    row.target.slice(-8)
  );
}
export function pickerQuery(value: string) {
  if (value.length > 100) throw new Error('Search with up to 100 characters.');
  return fold(value.trim().replace(/^@/, ''));
}
export function groupChoices(actor: string, query: string): MentionOption[] {
  return mentionGroups
    .filter((g) => (g !== '@myagents' || actor.startsWith('discord:')) && g.slice(1).startsWith(query))
    .map((target) => ({ target, name: target, kind: 'group', joined: false, yours: false }));
}

export interface ChannelDirectory {
  store: Store;
  forum: string;
  space: string;
  path: string;
  people: readonly string[];
  visibleNames: (target: string) => Promise<string[] | undefined>;
  canSee: (target: string) => Promise<boolean>;
}
async function* directoryMatches<T, R>(items: readonly T[], size: number, lookup: (item: T) => Promise<R | undefined>, signal?: AbortSignal) {
  for (let i = 0; i < items.length; i += size) {
    signal?.throwIfAborted();
    const batch = await Promise.all(items.slice(i, i + size).map(lookup));
    for (const result of batch) if (result !== undefined) yield result;
  }
}
export function namedPeople(targets: readonly string[], namesFor: ChannelDirectory['visibleNames'], signal?: AbortSignal) {
  return directoryMatches(targets, 8, async target => {
    const names = await namesFor(target);
    return names && { target, names };
  }, signal);
}
export function visibleRecipients<T>(items: readonly T[], canSee: (item: T) => Promise<boolean>, signal?: AbortSignal) {
  return directoryMatches(items, 16, async item => (await canSee(item)) ? item : undefined, signal);
}
// Only channel participants supply agent identities. A configured person can be discovered by a matching search.
type DirectoryRequest = ChannelDirectory & { actor: string; query: string; after?: MentionPosition; signal?: AbortSignal };
type Match = { row: MentionOption; position: MentionPosition };
function joinedMembers({ store, forum, space, path }: DirectoryRequest) {
  return store.db
    .query<{ actor: string; name: string | null; owner: string | null }, [string, string, string]>(
      `SELECT m.actor,a.name,a.owner FROM board_channel_members m LEFT JOIN board_agents a
     ON a.forum=? AND m.actor LIKE 'agent:%' AND a.agent=substr(m.actor,7) WHERE m.space=? AND m.path=? AND m.joined=1`
    )
    .all(forum, space, path);
}
function matcher({ actor, query, after }: DirectoryRequest, matches: Match[]) {
  return (row: MentionOption, aliases: string[]) => {
    if (row.target === actor) return;
    const terms = [row.target, ...aliases].map(fold);
    const score = matchScore(terms, query);
    if (score < 0) return;
    const position: MentionPosition = [row.yours ? 0 : row.joined ? 1 : 2, score, fold(row.name), row.target];
    if (!after || byPosition(after, position) < 0) matches.push({ row, position });
  };
}
async function candidateMatches(request: DirectoryRequest) {
  const { actor, people, query, visibleNames, signal } = request;
  const knownPeople = new Map<string, boolean>();
  if (query) for (const id of people) knownPeople.set('discord:' + id, false);
  const matches: Match[] = [];
  const add = matcher(request, matches);
  for (const m of joinedMembers(request)) {
    if (m.actor.startsWith('discord:')) knownPeople.set(m.actor, true);
    else if (m.name && m.owner)
      {add({ target: m.actor, name: m.name, kind: 'agent', joined: true, yours: actor === 'discord:' + m.owner }, [m.name]);}
  }
  knownPeople.delete(actor);
  for await (const { target, names } of namedPeople([...knownPeople.keys()], visibleNames, signal)) {
    const id = target.slice(8);
    add({ target, name: names[0] || id, kind: 'person', joined: knownPeople.get(target) ?? false, yours: false }, [...names, id]);
  }
  return matches.toSorted((a, b) => byPosition(a.position, b.position));
}
export async function mentionCandidates(request: DirectoryRequest) {
  const { canSee, signal } = request;
  const matches = await candidateMatches(request);
  const eligible: Match[] = [];
  for await (const match of visibleRecipients(matches, m => canSee(m.row.target), signal)) {
    eligible.push(match);
    if (eligible.length > 12) break;
  }
  return {
    items: eligible.slice(0, 12).map((m) => m.row),
    after: eligible.length > 12 ? eligible[11]?.position : undefined
  };
}
