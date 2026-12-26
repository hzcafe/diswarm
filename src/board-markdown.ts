import { fromMarkdown } from 'mdast-util-from-markdown';
import type { RootContent, Text } from 'mdast';

type Prose = {
  text: string;
  marker: string;
  accept: (raw: string, offset: number) => void;
  link?: ((href: string) => void) | undefined;
};

function textSpan(node: Text) {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) throw new Error('Markdown text node has no source position.');
  return { start, end };
}

function collectDefinitions(node: RootContent, definitions: Map<string, string>) {
  if (node.type === 'definition' && !definitions.has(node.identifier))
    {definitions.set(node.identifier, node.url);}
  else if ('children' in node) for (const child of node.children) collectDefinitions(child, definitions);
}

function visitText(prose: Prose, node: Text) {
  const { text, marker, accept, link } = prose;
  const { start, end } = textSpan(node);
  const raw = text.slice(start, end);
  let from = 0;
  for (const url of raw.matchAll(/\b(?:https?:\/\/|www\.)[^\s<>]+/gi)) {
    const before = raw.slice(from, url.index);
    if (before.includes(marker)) accept(before, start + from);
    link?.(url[0].replace(/[.,;:!?\])]+$/u, ''));
    from = url.index + url[0].length;
  }
  if (raw.slice(from).includes(marker)) accept(raw.slice(from), start + from);
}

function visit(prose: Prose, definitions: Map<string, string>, node: RootContent) {
  if (node.type === 'link') {
    prose.link?.(node.url);
    return;
  }
  if (node.type === 'linkReference') {
    const href = definitions.get(node.identifier);
    if (href) prose.link?.(href);
    return;
  }
  if (node.type === 'text') visitText(prose, node);
  else if ('children' in node) for (const child of node.children) visit(prose, definitions, child);
}

// Keep source offsets for names that will be replaced in the original Markdown.
export function boardProse(
  text: string,
  marker: string,
  accept: (raw: string, offset: number) => void,
  link?: (href: string) => void
) {
  if (!text.includes(marker)) return;
  const tree = fromMarkdown(text);
  const definitions = new Map<string, string>();
  if (link) for (const node of tree.children) collectDefinitions(node, definitions);
  const prose: Prose = { text, marker, accept, link };
  for (const node of tree.children) visit(prose, definitions, node);
}
