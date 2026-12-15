import { z } from 'zod';
import type { ForumMessage } from './forum-api.js';
import type { Harness } from './forum-native.js';
import type { ForumTask } from './forum-task.js';

const names = { codex:'Codex', claude:'Claude Code' };
const receipt = /^-# (Codex|Claude Code) · ([1-9]\d{0,9}) tokens · ([12])\/([12]) turns measured$/;
const outcome = /^!(?:done|block|submit|ask|reject|accept)\s/;

export function meter(task:ForumTask, harness:Harness) {
  const turns:number[] = [];
  function turn() {
    if (!task.usage) return undefined;
    const index = turns.push(0) - 1;
    return (tokens:number) => {
      if (Number.isSafeInteger(tokens) && tokens > (turns[index] ?? 0)) turns[index] = tokens;
    };
  }
  function report() {
    const measured = turns.filter(Boolean);
    if (!measured.length) return undefined;
    const tokens = measured.reduce((a,b)=>a+b,0);
    const line = '-# ' + names[harness] + ' · ' + tokens + ' tokens · ' + measured.length + '/' + turns.length + ' turns measured';
    return receipt.test(line) ? line : undefined;
  }
  return { turn, report };
}

const embedSchema = z.strictObject({ type:z.literal('rich').optional(), flags:z.literal(0).optional(), description:z.string() });

export function measurement(task:ForumTask, message:ForumMessage) {
  if (!task.usage || !message.author.bot || message.webhook_id || message.edited_timestamp ||
      !outcome.test(message.content) || message.embeds.length !== 1) return undefined;
  return parseReceipt(message.embeds[0]);
}

function parseReceipt(value:unknown) {
  const embed = embedSchema.safeParse(value);
  if (!embed.success) return undefined;
  const match = receipt.exec(embed.data.description);
  if (!match || Number(match[3]) > Number(match[4])) return undefined;
  return { harness:match[1] === 'Codex' ? 'codex' : 'claude', tokens:Number(match[2]), measured:Number(match[3]), turns:Number(match[4]) } as const;
}
