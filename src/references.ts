import { fromMarkdown } from 'mdast-util-from-markdown';
import type { Nodes } from 'mdast';
import { posix } from 'node:path';
import { escapeMarkdown } from 'discord.js';
import { localReference } from './file-references.js';
import type { Artifact, Delivery } from './types.js';

const location = /(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/;
const quote = (value: string) => `\`${value.replace(/`/g, 'ˋ')}\``;

type Definition = Extract<Nodes, { type: 'definition' }>;
type Match = (value: string, url?: boolean) => string | undefined;
interface Rewrite {
  match: Match;
  definitions: Map<string, Definition>;
  used: Set<string>;
  replace: (node: Nodes, value: string) => void;
}

function visit(node: Nodes, work: (node: Nodes) => boolean) {
  const pending: Nodes[] = [node];
  for (let current = pending.pop(); current; current = pending.pop()) {
    if (work(current) && 'children' in current) pending.push(...current.children.toReversed());
  }
}

function linkDescription(node: Nodes, url: string, match: Match): string {
  let description = '';
  if ('children' in node) {
    visit(node, child => {
      if (child.type === 'text' || child.type === 'inlineCode') description += child.value;
      return true;
    });
  } else if ('alt' in node) description = node.alt ?? '';
  description = description.trim();
  return description === url || match(description, true) ? '' : description;
}

function nodeURL(node: Nodes, identifier: string | undefined, definitions: Map<string, Definition>): string | undefined {
  if (node.type === 'link' || node.type === 'image') return node.url;
  return identifier ? definitions.get(identifier)?.url : undefined;
}

const opaque = new Set<Nodes['type']>(['code', 'html', 'definition']);
const referenceIdentifier = (node: Nodes) =>
  node.type === 'linkReference' || node.type === 'imageReference' ? node.identifier.toLowerCase() : undefined;

/** Answers whether to look inside the node. */
function rewriteNode(rewrite: Rewrite, node: Nodes): boolean {
  if (opaque.has(node.type)) return false;
  if (node.type === 'inlineCode') {
    const name = rewrite.match(node.value);
    if (name) rewrite.replace(node, quote(name));
    return false;
  }
  const identifier = referenceIdentifier(node);
  const url = nodeURL(node, identifier, rewrite.definitions);
  if (url === undefined) return true;
  const name = rewrite.match(url, true);
  if (!name) return false;
  const description = linkDescription(node, url, rewrite.match);
  rewrite.replace(node, `${description && description !== name ? `${escapeMarkdown(description)} — ` : ''}${quote(name)}`);
  if (identifier) rewrite.used.add(identifier);
  return false;
}

function applyPatches(text: string, patches: Array<{ start: number; end: number; value: string }>): string {
  if (!patches.length) return text;
  const parts: string[] = []; let offset = 0;
  for (const patch of patches.toSorted((a, b) => a.start - b.start)) {
    parts.push(text.slice(offset, patch.start), patch.value); offset = patch.end;
  }
  parts.push(text.slice(offset));
  return parts.join('');
}

/** Replace only references to attachments included in this outgoing message. */
export function displayReferences(text: string, attachments: Artifact[] = []): string {
  const names = new Map<string, string>();
  for (const file of attachments) for (const reference of file.references ?? []) names.set(posix.normalize(reference), file.name);
  if (!names.size) return text;
  const match: Match = (value, url = false) => {
    const path = localReference(value, url);
    const name = path && names.get(posix.normalize(path));
    return name ? name + (value.match(location)?.[0] ?? '') : undefined;
  };
  const root = fromMarkdown(text);
  const definitions = new Map<string, Definition>();
  visit(root, node => {
    if (node.type === 'definition') definitions.set(node.identifier.toLowerCase(), node);
    return true;
  });
  const patches: Array<{ start: number; end: number; value: string }> = [];
  const replace = (node: Nodes, value: string) => {
    const start = node.position?.start.offset; const end = node.position?.end.offset;
    if (start !== undefined && end !== undefined && value !== text.slice(start, end)) patches.push({ start, end, value });
  };
  const rewrite: Rewrite = { match, definitions, used: new Set(), replace };
  visit(root, node => rewriteNode(rewrite, node));
  for (const [identifier, definition] of definitions) if (rewrite.used.has(identifier)) replace(definition, '');
  return applyPatches(text, patches);
}

export function presentDelivery(delivery: Delivery, attachments: Artifact[] = []): Delivery {
  // Metadata alone does not prove a snapshot is available or included in the upload.
  // Recognize the previous flag on pending approvals already saved in the outbox.
  if (!attachments.length || delivery.preserveReferences || ('reviewRequired' in delivery && delivery.reviewRequired === true)) return delivery;
  return { ...delivery, content: displayReferences(delivery.content, attachments),
    file: delivery.file && { ...delivery.file, content: displayReferences(delivery.file.content, attachments) } };
}
