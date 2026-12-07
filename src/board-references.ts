import { createHash } from 'node:crypto';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { boardProse } from './board-markdown.js';

type Reference = { kind: 'channel' | 'message'; value: string; prose: boolean };
export type Destination = { path: string; message?: string };
type Entry = Destination & { key: string };
const fold = (text: string) => text.toLowerCase();
const digest = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('base64url');

export function channelReferences(text: string, originalURL?: string) {
  const refs = new Map<string, Reference>();
  const add = (kind: Reference['kind'], value: string, prose: boolean) => {
    if (value.length > 2048) {
      if (!prose || !/^[._-]+$/.test(value.slice(2048))) return;
      value = value.slice(0,2048);
    }
    const key = JSON.stringify([kind, value, prose]);
    if (!refs.has(key)) refs.set(key, { kind, value, prose });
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
        add('channel', fold(m[1]!), true);
      }
    },
    (href) => {
      let hash: string;
      if (href.startsWith('#')) hash = href.slice(1);
      else {
        if (!origin || !/^https?:\/\//i.test(href)) return;
        let u: URL;
        try {
          u = new URL(href);
        } catch {
          return;
        }
        if (
          u.username ||
          u.password ||
          u.origin !== origin.origin ||
          u.pathname.replace(/\/$/, '') !== origin.pathname.replace(/\/$/, '')
        )
          return;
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
        if (/^[1-9]/.test(id) && Number.isSafeInteger(Number(id))) add('message', id, false);
      } else if (hash && !/[\u0000-\u001f]/.test(hash)) add('channel', fold(hash), false);
    }
  );
  return [...refs.values()];
}

// An archived spelling can have been imported into several channels. A reference within
// its own copy stays there. Any other spelling needs one currently readable destination.
export function uniqueDestination(paths: string[], source: string) {
  return paths.includes(source) ? source : paths.length === 1 ? paths[0] : undefined;
}

export async function resolveReferences(args: {
  refs: Reference[];
  context: string[];
  after?: string;
  selected?: string;
  channels: () => Promise<Map<string, string[]>>;
  message: (id: string) => Promise<Destination | undefined>;
  source: string;
}) {
  const { refs, context, selected, after, source } = args;
  const stamp = digest(context),
    pageSize = 12;
  const key = (index: number, target?: Destination) =>
    index + '.' + digest([stamp, index, target?.path, target?.message]);
  const indexOf = (token: string) => {
    const parts = /^(0|[1-9]\d{0,7})\.[\w-]{43}$/.exec(token);
    return parts ? Number(parts[1]) : -1;
  };
  const start = selected ? indexOf(selected) : after ? indexOf(after) : 0;
  if (start < 0 || ((after || selected) && start >= refs.length) || (after && key(start) !== after))
    throw Error('This reference is unavailable. Reopen the source message.');
  const entries: Entry[] = [];
  const seen = new Set<string>();
  let channels: Map<string, string[]> | undefined;
  for (let index = selected ? start : 0; index < refs.length; index++) {
    const ref = refs[index]!;
    let target: Destination | undefined;
    if (ref.kind === 'message') {
      if (index < start) continue; // Message IDs already have one occurrence per authority.
      target = await args.message(ref.value);
    } else {
      channels ??= await args.channels();
      let value = ref.value;
      while (!channels.has(value) && ref.prose && /[._-]$/.test(value)) value = value.slice(0, -1);
      const path = uniqueDestination(channels.get(value) ?? [], source);
      if (path) target = { path };
    }
    if (selected) {
      if (target && key(index, target) === selected) return { items: [{ ...target, key: selected }], next: null };
      break;
    }
    if (!target) continue;
    const dest = JSON.stringify([target.path, target.message]);
    if (seen.has(dest)) continue;
    seen.add(dest);
    if (index < start) continue;
    if (entries.length === pageSize) return { items: entries, next: key(index) };
    entries.push({ ...target, key: key(index, target) });
  }
  if (selected) throw Error('This reference is unavailable. Reopen the source message.');
  return { items: entries, next: null };
}
