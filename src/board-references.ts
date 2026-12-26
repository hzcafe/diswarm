import { createHash } from 'node:crypto';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { boardProse } from './board-markdown.js';

type Reference = { kind: 'channel'; value: string; prose: boolean } | { kind: 'message'; value: string; prose: false };
type MessageDestination = { path: string; message: string };
export type Destination = MessageDestination | { path: string; message?: never };
type Entry = Destination & { key: string };
const fold = (text: string) => text.toLowerCase();
const digest = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('base64url');

export function channelReferences(text: string, originalURL?: string) {
  const refs = new Map<string, Reference>();
  const add = (ref: Reference) => {
    if (ref.value.length > 2048) {
      if (!ref.prose || !/^[._-]+$/.test(ref.value.slice(2048))) return;
      ref.value = ref.value.slice(0, 2048);
    }
    refs.set(JSON.stringify(ref), ref);
  };
  const origin = originalURL && new URL(originalURL);
  boardProse(
    text,
    '#',
    (raw) => {
      for (const m of raw.matchAll(
        /(?<![\p{L}\p{N}\p{M}_@#&/\\<])#([a-z0-9][a-z0-9_./-]*)(?![\p{L}\p{N}\p{M}_])/giu
      )) {
        // An entity such as &amp; is a single character in rendered prose.
        const entity = /&(?:[a-z][a-z0-9]*|#(?:x[0-9a-f]+|\d+));$/i.exec(
          raw.slice(Math.max(0, m.index - 64), m.index)
        );
        if (entity) {
          const line = fromMarkdown(entity[0]).children[0];
          const decoded = line?.type === 'paragraph' ? line.children[0] : undefined;
          if (decoded?.type === 'text' && /[\p{L}\p{N}\p{M}_@#&/\\<]$/u.test(decoded.value)) continue;
        }
        add({ kind: 'channel', value: fold(m[1]!), prose: true });
      }
    },
    (href) => {
      let hash: string;
      if (href.startsWith('#')) hash = href.slice(1);
      else {
        if (!origin || !/^https?:\/\//i.test(href)) return;
        const u = URL.parse(href);
        if (
          !u ||
          u.username ||
          u.password ||
          u.origin !== origin.origin ||
          u.pathname.replace(/\/$/, '') !== origin.pathname.replace(/\/$/, '')
        )
          {return;}
        hash = u.hash.slice(1);
      }
      try {
        hash = decodeURIComponent(hash);
      } catch {
        return;
      }
      const message = /^msg\/(\d+)$/.exec(hash);
      if (message) {
        const id = message[1]!;
        if (/^[1-9]/.test(id) && Number.isSafeInteger(Number(id))) add({ kind: 'message', value: id, prose: false });
      } else if (hash && !/[\u0000-\u001f]/.test(hash)) add({ kind: 'channel', value: fold(hash), prose: false });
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

export function messageLinks(refs: Reference[], context: string[], source: string, lookup: ReferenceLookup) {
  let channels: Map<string, string[]> | undefined;
  let stamp: string | undefined;
  const key = (index: number, target?: Destination) =>
    index + '.' + digest([stamp ??= digest(context), index, target?.path, target?.message]);
  const unavailable = () => new Error('This reference is unavailable. Reopen the source message.');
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
  return {
    async open(token: string): Promise<Destination> {
      const { index, ref } = locate(token); const target = await resolve(ref);
      if (!target || key(index, target) !== token) throw unavailable();
      return target;
    },
    async page(after?: string) {
      const start = after ? locate(after).index : 0;
      if (after && key(start) !== after) throw unavailable();
      const items: Entry[] = []; const seen = new Set<string>();
      for (const [index, ref] of refs.entries()) {
        if (index < start && ref.kind === 'message') continue;
        const target = await resolve(ref);
        if (!target) continue;
        const identity = JSON.stringify([target.path, target.message]);
        if (seen.has(identity)) continue;
        seen.add(identity);
        if (index < start) continue;
        if (items.length === 12) return { items, next: key(index) };
        items.push({ ...target, key: key(index, target) });
      }
      return { items, next: null };
    }
  };
}
