import { basename } from 'node:path';
import { hostname } from 'node:os';
import { card } from './render.js';

const instructions = 'Send instructions in this post to reach the session.';
const prefix = 'Local session ·';

export function sessionStarter(thread: { name?: string | null; cwd: string }) {
  return card(`**Project**\n\`${thread.cwd}\`\n\n${instructions}`, {
    title: thread.name || basename(thread.cwd), subtitle: `${prefix} ${hostname()}`, tone: 'info'
  });
}

export function isSessionStarter(message: { author: { bot?: boolean }; components: unknown[] }) {
  if (!message.author.bot || !message.components.length) return false;
  const cardText = JSON.stringify(message.components);
  return cardText.includes(instructions) || cardText.includes(prefix);
}

export function chatTagIds(tags: ReadonlyArray<{ id: string; name: string }> = []) {
  return tags.filter(tag => tag.name.trim().toLowerCase() === 'diswarm chat').map(tag => tag.id);
}

export function chatTagged(tags: readonly string[], applied?: readonly string[]) {
  return tags.some(id => applied?.includes(id));
}

export function planStarter(text: string) {
  return /^!plan(?:\s|$)/.test(text.trimStart());
}

export function taskStarter(text: string) {
  return planStarter(text) || /^!task(?:\s|$)/.test(text.trimStart());
}
