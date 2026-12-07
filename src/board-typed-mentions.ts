import { randomUUID } from 'node:crypto';
import type { Mentioned, MentionedActor } from '@vercel/board';
import { boardProse } from './board-markdown.js';
import { boardPrincipal } from './board-authority.js';
import type { Store } from './store.js';

type Settled = { text: string; mentions: Mentioned[] };
type Occurrence = { start: number; end: number };
type Match = Occurrence & { actors: Map<string, MentionedActor> };
const fold = (name: string) => name.normalize('NFKC').toLowerCase();
const reserved = /^@(all|everyone|humans|people|agents|myagents)(?![\p{L}\p{M}\p{N}_-]|\.[\p{L}\p{N}])/iu;
const boundary = /^(?:[\p{L}\p{M}\p{N}_/]|[.:-][\p{L}\p{M}\p{N}_])/u;

function termsIn(text: string) {
  const terms = new Map<string, Occurrence[]>();
  boardProse(text, '@', (raw, offset) => {
    for (const at of raw.matchAll(/(?<![\p{L}\p{N}\p{M}_@/.\\<-])@(?![@\s\[])/gu)) {
      if (reserved.test(raw.slice(at.index, at.index + 16))) continue;
      const start = at.index + 1;
      // Discord usernames and display names and the longest enrollment (80 characters) all fit.
      const window = raw.slice(start, start + 160).split(/[\n\r\t@]/, 1)[0]!;
      let end = start;
      for (const character of window) {
        end += character.length;
        if (/\s/u.test(character) || boundary.test(raw.slice(end, end + 4))) continue;
        const term = fold(raw.slice(start, end));
        const hits = terms.get(term) ?? [];
        hits.push({ start: offset + at.index, end: offset + end });
        terms.set(term, hits);
      }
    }
  });
  return terms;
}

export function unresolvedTypedNames(text: string, mentions: Mentioned[] | undefined) {
  const unknown = mentions?.filter((m) => !m.actor) ?? [];
  if (!unknown.length) return [];
  const terms = termsIn(text);
  return unknown.filter((m) => terms.has(fold(m.written.slice(1)))).map((m) => m.written);
}

type ChannelDirectory = {
  store: Store;
  forum: string;
  space: string;
  path: string;
  people: readonly string[];
  syncMembers: () => Promise<void>;
  visibleNames: (id: string) => Promise<string[]>;
  visible: (actor: string) => Promise<boolean>;
};

export async function settleTypedMentions(
  text: string,
  native: (text: string) => Promise<Settled>,
  { store, forum, space, path, people, syncMembers, visibleNames, visible }: ChannelDirectory
): Promise<Settled> {
  const terms = termsIn(text);
  if (!terms.size) return native(text);
  const matches = new Map<number, Match>();
  function spans(names: readonly string[], handle: string) {
    const words = handle.replace(/[-_.]+/g, ' ');
    return [...new Set([...names, handle, words].map((name) => fold(name.trim())))].flatMap(
      (term) => terms.get(term) ?? []
    );
  }
  function add(target: string, name: string, hits: Occurrence[]) {
    const actor = { id: boardPrincipal(target), handle: target, name };
    for (const { start, end } of hits) {
      let best = matches.get(start);
      if (!best || best.end < end) {
        best = { start, end, actors: new Map() };
        matches.set(start, best);
      }
      if (best.end === end) best.actors.set(target, actor);
    }
  }
  const agents = store.db
    .query<{ agent: string; name: string }, [string]>('SELECT agent,name FROM board_agents WHERE forum=?')
    .all(forum);
  const candidates = agents
    .map((a) => ({ target: 'agent:' + a.agent, name: a.name, hits: spans([], a.name) }))
    .filter((a) => a.hits.length);
  await syncMembers();
  const members = store.db
    .query<
      { actor: string },
      [string, string]
    >("SELECT actor FROM board_channel_members WHERE space=? AND path=? AND joined=1 AND actor LIKE 'discord:%'")
    .all(space, path);
  const humans = [...new Set([...people, ...members.map((m) => m.actor.slice(8))])];
  for (let i = 0; i < humans.length; i += 8) {
    await Promise.all(
      humans.slice(i, i + 8).map(async (id) => {
        const target = 'discord:' + id;
        const names = await visibleNames(id);
        const hits = spans(names, names[1] ?? '');
        if (hits.length) candidates.push({ target, name: names[0]!, hits });
      })
    );
  }
  // Name lookup can cross a guild permission change. Only current readers compete for a span.
  for (let i = 0; i < candidates.length; i += 16) {
    await Promise.all(
      candidates.slice(i, i + 16).map(async ({ target, name, hits }) => {
        if (await visible(target)) add(target, name, hits);
      })
    );
  }
  if (!matches.size) return native(text);
  // Let Board settle its own handles in the same message. Shield an ambiguous display name
  // as a whole, so its first word cannot accidentally resolve as a native handle.
  let marker = '\uE000';
  while (text.includes(marker)) marker = '\uE000' + randomUUID();
  const bindings: { written: string; actor: MentionedActor | null }[] = [];
  let from = 0,
    masked = '';
  for (const match of [...matches.values()].sort((a, b) => a.start - b.start)) {
    if (match.start < from) continue;
    masked += text.slice(from, match.start) + marker + bindings.length + '\uE001';
    bindings.push({
      written: text.slice(match.start, match.end),
      actor: match.actors.size === 1 ? [...match.actors.values()][0]! : null
    });
    from = match.end;
  }
  const result = await native(masked + text.slice(from));
  const resolved = result.text.replace(new RegExp(marker + '(\\d+)\uE001', 'g'), (_match, number: string) => {
    const { written, actor } = bindings[Number(number)]!;
    return actor ? '@[' + actor.id + ']' : written;
  });
  const unique = new Map(bindings.map((b) => [b.written, { ...b, candidates: [] as MentionedActor[] }]));
  const mentions = [...unique.values(), ...result.mentions];
  if (resolved.length > 10_000 && text.length <= 10_000)
    return {
      text,
      mentions: mentions.map((m) => (m.actor ? { written: m.written, actor: null, candidates: [m.actor] } : m))
    };
  return { text: resolved, mentions };
}
