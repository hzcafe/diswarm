import { checked } from './validation.js';
import { z } from 'zod';
import { sha256Hex } from './digest.js';
import { decodeBoardActor } from './board-authority.js';
import { decodeNote, maxNoteBytes } from './note-text.js';

export const blank = { version: 0, author: null, date: null, bytes: 0, digest: sha256Hex('') };
export type NoteVersion = Omit<typeof blank, 'author' | 'date'> & { author: string | null; date: string | null };
export const noteMessage = z.object({
  channel: z.string(), text: z.string(), createdAt: z.string(), deleted: z.boolean(), re: z.string().nullable(),
  by: z.object({ actor: z.string() }), labels: z.record(z.string(), z.string()), attachments: z.array(z.object({ id: z.string() }))
});
type NoteMessage = z.infer<typeof noteMessage>;

const revisionPayload = z.object({
  version: z.int().positive(), bytes: z.int().min(0).max(maxNoteBytes), digest: z.string().regex(/^[0-9a-f]{64}$/),
  inline: z.unknown().optional()
});
type Download = (id: string) => Promise<Response>;

async function attachedNote(message: NoteMessage, download: Download) {
  const id = message.attachments[0]?.id;
  if (!id || message.attachments.length !== 1) throw new Error('The note attachment is missing or ambiguous.');
  const response = await download(id);
  if (!response.ok) throw new Error('The note attachment is unavailable.');
  return Buffer.from(await response.arrayBuffer());
}

export function noteRevision(message: NoteMessage) {
  const invalid = 'Invalid stored note revision.';
  const { version, bytes, digest, inline } = checked(revisionPayload, JSON.parse(message.text), invalid);
  const author = decodeBoardActor(message.by.actor);
  if (message.deleted || message.re !== null || author === undefined ||
      message.labels.version !== String(version) || !/^[0-9a-f]{64}$/.test(message.labels.request ?? ''))
    {throw new Error(invalid);}
  return {
    metadata: { version, author, date: message.createdAt, bytes, digest },
    async body(download: Download) {
      let data: Buffer;
      if (typeof inline === 'string') {
        if (message.attachments.length) throw new Error('The saved note has unexpected attachments.');
        data = Buffer.from(inline, 'base64');
      } else data = await attachedNote(message, download);
      if (data.length !== bytes || sha256Hex(data) !== digest) throw new Error('The saved note failed verification.');
      return decodeNote(data);
    }
  };
}
export const noteMetadata = (message: NoteMessage): NoteVersion => noteRevision(message).metadata;
export const readNoteBody = async (message: NoteMessage, download: Download) => noteRevision(message).body(download);
