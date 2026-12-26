import { checkFiles, mediaFile, previews } from './forum-media.js';
import { attachmentVersion, type ForumMessage } from './forum-api.js';
import { readReply, replyHash } from './forum-reply.js';

type Part = { label: string; png?: { data: string; bytes: number } };

function plan(history: ForumMessage[], images: boolean, me: string) {
  checkFiles(history);
  return history.map(message => {
    const hash = message.author.id === me ? replyHash(message) : undefined;
    const attachments = message.attachments.map(file => {
      if (!hash) {
        const source = mediaFile(file, message.channel_id, images);
        return () => decode(source);
      }
      if (file.size > 65536) throw new Error('Conversation exceeds 64 KiB. Start a new post.');
      return async (): Promise<Part> => ({ label: 'Assistant — ' + await readReply(message, hash, 65536) });
    });
    return { message, hash, attachments };
  });
}

async function decode(source: ReturnType<typeof mediaFile>): Promise<Part> {
  const { file, read } = source;
  const value = await source.decode(await read());
  if ('text' in value) return { label: file.filename + ' — ' + value.text };
  return { label: JSON.stringify(file.filename) + ' (' + value.kind + ')', png: value.png };
}

function conversation() {
  const parts = ['Reply to the last user message in this conversation.'];
  const { pngs, add: append } = previews();
  let length = Buffer.byteLength(parts[0] ?? '');
  const add = (text: string) => {
    length += 1 + Buffer.byteLength(text);
    if (length > 65536) throw new Error('Conversation exceeds 64 KiB. Start a new post.');
    parts.push(text);
  };
  const attach = async ({ label, png }: Part) => {
    if (!png) return add(label);
    add('Image ' + await append(png) + ' — ' + label);
  };
  return { parts, pngs, add, attach };
}

// Follow-ups often refer to the same screenshot. Keep only the last prompt's decoded files.
export function chatPrompt(images = false) {
  let previous = new Map<string, Part>();
  return async (history: ForumMessage[], me: string, evidence?:string) => {
    const prompt = conversation();
    if (evidence) prompt.add(evidence);
    const files = new Map<string, Part>();
    let downloaded = false;
    for (const { message, hash, attachments } of plan(history, images, me)) {
      const name = message.author.id === me ? 'Assistant' : 'User ' + message.author.id;
      if (!hash) prompt.add(name + ' — ' + message.content);
      if (!attachments.length) continue;
      const version = attachmentVersion(message);
      for (const [index, load] of attachments.entries()) {
        const key = version + '/' + index;
        const saved = previous.get(key);
        if (!saved) downloaded = true;
        const part = saved ?? await load();
        files.set(key, part);
        await prompt.attach(part);
      }
    }
    previous = files;
    return { text: prompt.parts.join('\n'), pngs: prompt.pngs, downloaded };
  };
}
