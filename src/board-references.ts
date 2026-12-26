import { createHash } from 'node:crypto';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { boardProse } from './board-markdown.js';

type Reference = { kind: 'channel'; value: string; prose: boolean } | { kind: 'message'; value: string; prose: false };
type MessageDestination = { path: string; message: string };
export type Destination = MessageDestination | { path: string; message?: never };
type Entry = Destination & { key: string };
const fold = (text: string) => text.toLowerCase();
const digest = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('base64url');

const entityBefore = /&(?:[a-z][a-z0-9]*|#(?:x[0-9a-f]+|\d+));$/i;
const proseChannel = /(?<![\p{L}\p{N}\p{M}_@#&/\\<])#([a-z0-9][a-z0-9_./-]*)(?![\p{L}\p{N}\p{M}_])/giu;

// An entity such as &amp; is a single character in rendered prose.
function joinsEntity(raw: string, index: number) {
  const entity = entityBefore.exec(raw.slice(Math.max(0, index - 64), index));
  if (!entity) return false;
  const line = fromMarkdown(entity[0]).children[0];
  const decoded = line?.type === 'paragraph' ? line.children[0] : undefined;
  return decoded?.type === 'text' && /[\p{L}\p{N}\p{M}_@#&/\\<]$/u.test(decoded.value);
}

function proseReferences(raw: string, add: (ref: Reference) => void) {
  for (const m of raw.matchAll(proseChannel)) {
    const [, name] = m;
    if (name !== undefined && !joinsEntity(raw, m.index)) add({ kind: 'channel', value: fold(name), prose: true });
  }
}

const trimSlash = (path: string) => path.replace(/\/$/, '');
function sameDocument(u: URL | null, origin: URL) {
  return !!u && !u.username && !u.password && u.origin === origin.origin &&
    trimSlash(u.pathname) === trimSlash(origin.pathname);
}

function hrefHash(href: string, origin: URL | undefined) {
  if (href.startsWith('#')) return href.slice(1);
  if (!origin || !/^https?:\/\//i.test(href)) return undefined;
  const u = URL.parse(href);
  return u && sameDocument(u, origin) ? u.hash.slice(1) : undefined;
}

function decodedHash(hash: string) {
  try {
    return decodeURIComponent(hash);
  } catch {
    return undefined;
  }
}

function linkReference(href: string, origin: URL | undefined): Reference | undefined {
  const raw = hrefHash(href, origin);
  const hash = raw === undefined ? undefined : decodedHash(raw);
  if (!hash) return undefined;
  const message = /^msg\/(\d+)$/.exec(hash);
  if (message) {
    const [, id = ''] = message;
    return /^[1-9]/.test(id) && Number.isSafeInteger(Number(id)) ? { kind: 'message', value: id, prose: false } : undefined;
  }
  return /[\u0000-\u001f]/.test(hash) ? undefined : { kind: 'channel', value: fold(hash), prose: false };
}

export function channelReferences(text: string, originalURL?: string) {
  const refs = new Map<string, Reference>();
  const add = (ref: Reference) => {
    if (ref.value.length > 2048) {
      if (!ref.prose || !/^[._-]+$/.test(ref.value.slice(2048))) return;
      ref.value = ref.value.slice(0, 2048);
    }
    refs.set(JSON.stringify(ref), ref);
  };
  const origin = originalURL ? new URL(originalURL) : undefined;
  boardProse(
    text,
    '#',
    (raw) => { proseReferences(raw, add); },
    (href) => {
      const ref = linkReference(href, origin);
      if (ref) add(ref);
    }
  );
  return [...refs.values()];
}

// An archived spelling can have been imported into several channels. A reference within
// its own copy stays there. Any other spelling needs one currently readable destination.
export function uniqueDestination(paths: string[], source: string) {
  return paths.includes(source) ? source : paths.length === 1 ? paths[0] : undefined;
}

export type ReferenceLookup = {
  channels: () => Promise<Map<string, string[]>>;
  message: (id: string) => Promise<MessageDestination | undefined>;
};

function firstSighting(seen: Set<string>, target: Destination) {
  const identity = JSON.stringify([target.path, target.message]);
  if (seen.has(identity)) return false;
  seen.add(identity);
  return true;
}

const unavailable = () => new Error('This reference is unavailable. Reopen the source message.');

export function messageLinks(refs: Reference[], context: string[], source: string, lookup: ReferenceLookup) {
  let channels: Map<string, string[]> | undefined;
  let stamp: string | undefined;
  const key = (index: number, target?: Destination) =>
    index + '.' + digest([stamp ??= digest(context), index, target?.path, target?.message]);
  const locate = (token: string) => {
    const match = /^(0|[1-9]\d{0,7})\.[\w-]{43}$/.exec(token);
    const index = Number(match?.[1]); const ref = refs[index];
    if (!ref) throw unavailable();
    return { index, ref };
  };
  const resolve = async (ref: Reference): Promise<Destination | undefined> => {
    if (ref.kind === 'message') return lookup.message(ref.value);
    channels ??= await lookup.channels();
    let value = ref.value;
    while (!channels.has(value) && ref.prose && /[._-]$/.test(value)) value = value.slice(0, -1);
    const path = uniqueDestination(channels.get(value) ?? [], source);
    return path ? { path } : undefined;
  };
  const pageStart = (after?: string) => {
    if (!after) return 0;
    const { index } = locate(after);
    if (key(index) !== after) throw unavailable();
    return index;
  };
  return {
    async open(token: string): Promise<Destination> {
      const { index, ref } = locate(token); const target = await resolve(ref);
      if (!target || key(index, target) !== token) throw unavailable();
      return target;
    },
    async page(after?: string) {
      const start = pageStart(after);
      const items: Entry[] = []; const seen = new Set<string>();
      for (const [index, ref] of refs.entries()) {
        if (index < start && ref.kind === 'message') continue;
        const target = await resolve(ref);
        if (!target || !firstSighting(seen, target) || index < start) continue;
        if (items.length === 12) return { items, next: key(index) };
        items.push({ ...target, key: key(index, target) });
      }
      return { items, next: null };
    }
  };
}
