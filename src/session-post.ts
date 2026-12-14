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
