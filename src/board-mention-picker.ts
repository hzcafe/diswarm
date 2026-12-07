import type { Store } from './store.js';

export type MentionOption = {
  target: string;
  name: string;
  kind: 'group' | 'person' | 'agent';
  joined: boolean;
  yours: boolean;
};
export type MentionPosition = [number, number, string, string];
export type MentionPageCursor = { kind: 'mentionCandidates'; query: string; after: MentionPosition };
export const mentionGroups = ['@myagents', '@all', '@agents', '@humans'];
const fold = (s: string) => s.normalize('NFKC').toLowerCase();
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byPosition = (a: MentionPosition, b: MentionPosition) =>
  a[0] - b[0] || a[1] - b[1] || compare(a[2], b[2]) || compare(a[3], b[3]);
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
  if (value.length > 100) throw Error('Search with up to 100 characters.');
  return fold(value.trim().replace(/^@/, ''));
}
export function groupChoices(actor: string, query: string): MentionOption[] {
  return mentionGroups
    .filter((g) => (g !== '@myagents' || actor.startsWith('discord:')) && g.slice(1).startsWith(query))
    .map((target) => ({ target, name: target, kind: 'group', joined: false, yours: false }));
}

// Only channel participants supply agent identities. A configured person can be discovered by a matching search.
type DirectoryRequest = {
  store: Store;
  forum: string;
  space: string;
  path: string;
  actor: string;
  people: readonly string[];
  query: string;
  after?: MentionPosition;
  signal?: AbortSignal;
  visibleNames: (target: string) => Promise<string[] | undefined>;
  canSee: (target: string) => Promise<boolean>;
};
export async function mentionCandidates({
  store,
  forum,
  space,
  path,
  actor,
  people,
  query,
  after,
  visibleNames,
  canSee,
  signal
}: DirectoryRequest) {
  const joined = store.db
    .query<{ actor: string; name: string | null; owner: string | null }, [string, string, string]>(
      `SELECT m.actor,a.name,a.owner FROM board_channel_members m LEFT JOIN board_agents a
     ON a.forum=? AND m.actor LIKE 'agent:%' AND a.agent=substr(m.actor,7) WHERE m.space=? AND m.path=? AND m.joined=1`
    )
    .all(forum, space, path);
  const knownPeople = new Map<string, boolean>();
  if (query) for (const id of people) knownPeople.set('discord:' + id, false);
  const matches: { row: MentionOption; position: MentionPosition }[] = [];
  const add = (row: MentionOption, aliases: string[]) => {
    if (row.target === actor) return;
    const terms = [row.target, ...aliases].map(fold);
    const score =
      query === ''
        ? 0
        : terms.some((t) => t === query)
          ? 0
          : terms.some((t) => t.startsWith(query))
            ? 1
            : terms.some((t) => t.includes(query))
              ? 2
              : -1;
    if (score < 0) return;
    const position: MentionPosition = [row.yours ? 0 : row.joined ? 1 : 2, score, fold(row.name), row.target];
    if (!after || byPosition(after, position) < 0) matches.push({ row, position });
  };
  for (const m of joined) {
    if (m.actor.startsWith('discord:')) knownPeople.set(m.actor, true);
    else if (m.name && m.owner)
      add({ target: m.actor, name: m.name, kind: 'agent', joined: true, yours: actor === 'discord:' + m.owner }, [
        m.name
      ]);
  }
  const humans = [...knownPeople].filter(([target]) => target !== actor);
  for (let i = 0; i < humans.length; i += 8) {
    signal?.throwIfAborted();
    await Promise.all(
      humans.slice(i, i + 8).map(async ([target, joined]) => {
        const id = target.slice(8),
          aliases = await visibleNames(target);
        if (!aliases) return;
        add({ target, name: aliases[0] || id, kind: 'person', joined, yours: false }, [...aliases, id]);
      })
    );
  }
  matches.sort((a, b) => byPosition(a.position, b.position));
  const eligible: typeof matches = [];
  for (let i = 0; i < matches.length && eligible.length <= 12; i += 16) {
    signal?.throwIfAborted();
    const batch = matches.slice(i, i + 16),
      visible = await Promise.all(batch.map((m) => canSee(m.row.target)));
    eligible.push(...batch.filter((_, index) => visible[index]));
  }
  return {
    items: eligible.slice(0, 12).map((m) => m.row),
    after: eligible.length > 12 ? eligible[11]!.position : undefined
  };
}
