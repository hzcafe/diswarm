import { fromMarkdown } from 'mdast-util-from-markdown';
import type { RootContent } from 'mdast';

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
  const collect = (node: RootContent) => {
    if (node.type === 'definition' && !definitions.has(node.identifier))
      {definitions.set(node.identifier, node.url);}
    else if ('children' in node) for (const child of node.children) collect(child);
  };
  if (link) for (const node of tree.children) collect(node);
  const visit = (node: RootContent) => {
    if (node.type === 'link') {
      link?.(node.url);
      return;
    }
    if (node.type === 'linkReference') {
      const href = definitions.get(node.identifier);
      if (href) link?.(href);
      return;
    }
    if (node.type === 'text') {
      const start = node.position!.start.offset!;
        const raw = text.slice(start, node.position!.end.offset);
      let from = 0;
      for (const url of raw.matchAll(/\b(?:https?:\/\/|www\.)[^\s<>]+/gi)) {
        const before = raw.slice(from, url.index);
        if (before.includes(marker)) accept(before, start + from);
        link?.(url[0].replace(/[.,;:!?\])]+$/u, ''));
        from = url.index + url[0].length;
      }
      if (raw.slice(from).includes(marker)) accept(raw.slice(from), start + from);
    } else if ('children' in node) for (const child of node.children) visit(child);
  };
  for (const node of tree.children) visit(node);
}
