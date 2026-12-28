import { randomUUID } from 'node:crypto';
import type { Mentioned, MentionedActor } from '@vercel/board';
import { boardProse } from './board-markdown.js';
import { boardPrincipal } from './board-authority.js';
import { namedPeople, visibleRecipients, type ChannelDirectory } from './board-mention-picker.js';

type Settled = { text: string; mentions: Mentioned[] };
type Occurrence = { start: number; end: number };
type Match = Occurrence & { actors: Map<string, MentionedActor> };
const fold = (name: string) => name.normalize('NFKC').toLowerCase();
const reserved = /^@(all|everyone|humans|people|agents|myagents)(?![\p{L}\p{M}\p{N}_-]|\.[\p{L}\p{N}])/iu;
const boundary = /^(?:[\p{L}\p{M}\p{N}_/]|[.:-][\p{L}\p{M}\p{N}_])/u;

function termsIn(text: string) {
  const terms = new Map<string, Occurrence[]>();
  boardProse(text, '@', (raw, offset) => {
    for (const at of raw.matchAll(/(?<![\p{L}\p{N}\p{M}_@/.\\<-])@(?![@\s[])/gu)) {
      if (reserved.test(raw.slice(at.index, at.index + 16))) continue;
      const start = at.index + 1;
      // Discord usernames and display names and the longest enrollment (80 characters) all fit.
      const window = raw.slice(start, start + 160).split(/[\n\r\t@]/, 1)[0] ?? '';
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

type Candidate = { target: string; name: string; hits: Occurrence[] };
type Binding = { written: string; actor: MentionedActor | null };
type Directory = ChannelDirectory & { syncMembers: () => Promise<void> };

function spansIn(terms: Map<string, Occurrence[]>, names: readonly string[], handle: string) {
  const words = handle.replace(/[-_.]+/g, ' ');
  return [...new Set([...names, handle, words].map((name) => fold(name.trim())))].flatMap(
    (term) => terms.get(term) ?? []
  );
}

function addMatches(matches: Map<number, Match>, { target, name, hits }: Candidate) {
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

async function candidatesFor(terms: Map<string, Occurrence[]>, directory: Directory) {
  const { store, forum, space, path, people, syncMembers, visibleNames } = directory;
  const agents = store.db
    .query<{ agent: string; name: string }, [string]>('SELECT agent,name FROM board_agents WHERE forum=?')
    .all(forum);
  const candidates: Candidate[] = agents
    .map((a) => ({ target: 'agent:' + a.agent, name: a.name, hits: spansIn(terms, [], a.name) }))
    .filter((a) => a.hits.length);
  await syncMembers();
  const members = store.db
    .query<
      { actor: string },
      [string, string]
    >("SELECT actor FROM board_channel_members WHERE space=? AND path=? AND joined=1 AND actor LIKE 'discord:%'")
    .all(space, path);
  const humans = new Set([...people.map(id => 'discord:' + id), ...members.map(m => m.actor)]);
  for await (const { target, names } of namedPeople([...humans], visibleNames)) {
    const hits = spansIn(terms, names, names[1] ?? '');
    if (hits.length) candidates.push({ target, name: names[0] ?? '', hits });
  }
  return candidates;
}

function soleActor(actors: Map<string, MentionedActor>) {
  return actors.size === 1 ? actors.values().next().value ?? null : null;
}

// Let Board settle its own handles in the same message. An ambiguous display name is masked
// as a whole: unmasked, its first word would be read as a native handle.
function maskMatches(text: string, matches: Map<number, Match>) {
  let marker = '\uE000';
  while (text.includes(marker)) marker = '\uE000' + randomUUID();
  const bindings: Binding[] = [];
  let from = 0;
  let masked = '';
  for (const match of [...matches.values()].toSorted((a, b) => a.start - b.start)) {
    if (match.start < from) continue;
    masked += text.slice(from, match.start) + marker + bindings.length + '\uE001';
    bindings.push({ written: text.slice(match.start, match.end), actor: soleActor(match.actors) });
    from = match.end;
  }
  return { marker, bindings, masked: masked + text.slice(from) };
}

export async function settleTypedMentions(
  text: string,
  native: (text: string) => Promise<Settled>,
  directory: Directory
): Promise<Settled> {
  const terms = termsIn(text);
  if (!terms.size) return native(text);
  const matches = new Map<number, Match>();
  const candidates = await candidatesFor(terms, directory);
  // Name lookup can cross a guild permission change. Only current readers compete for a span.
  for await (const candidate of visibleRecipients(candidates, c => directory.canSee(c.target))) addMatches(matches, candidate);
  if (!matches.size) return native(text);
  const { marker, bindings, masked } = maskMatches(text, matches);
  const result = await native(masked);
  const resolved = result.text.replace(new RegExp(marker + '(\\d+)\uE001', 'g'), (match, number: string) => {
    const binding = bindings[Number(number)];
    if (!binding) return match;
    return binding.actor ? '@[' + binding.actor.id + ']' : binding.written;
  });
  const unique = new Map(bindings.map((b) => [b.written, { ...b, candidates: [] as MentionedActor[] }]));
  const mentions = [...unique.values(), ...result.mentions];
  if (resolved.length > 10_000 && text.length <= 10_000)
    {return {
      text,
      mentions: mentions.map((m) => (m.actor ? { written: m.written, actor: null, candidates: [m.actor] } : m))
    };}
  return { text: resolved, mentions };
}
