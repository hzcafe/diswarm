import { codeBlock } from 'discord.js';
import type { RecordView } from './forum-agent.js';
import { downloadPatch } from './forum-evidence.js';
import type { Question } from './forum-question.js';
import { compact } from './render.js';

function excerpt(data: Buffer) {
  const fallback = 'Open the file in the original post.';
  if (data.length > 65536 || data.includes(0) || data.includes('GIT binary patch')) return fallback;
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); }
  catch { return fallback; }
  const plain = text.trimEnd().replaceAll('`', '`\u200b').replaceAll('@', '＠');
  return codeBlock('diff', compact(plain, 720));
}

export async function citedPatch(view: RecordView, info: Question) {
  const candidate = view.task.review;
  if (!candidate || !info.sources.some(source => source.id === candidate.message)) return undefined;
  const { data, hash } = await downloadPatch(view, candidate.message, candidate.hash);
  const caption = 'candidate.patch · SHA-256 `' + hash.slice(0, 12) + '…`';
  return { message: candidate.message, body: caption + '\n' + excerpt(data) };
}

export type CitedPatch = Awaited<ReturnType<typeof citedPatch>>;
