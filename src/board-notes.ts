import { checked } from './validation.js';
import { z } from 'zod';
import { boardBearer } from './board-agent-access.js';
import { sha256Hex, sha256Json } from './digest.js';
import { KeyedQueue } from './keyed-queue.js';
import { openBoardAuthority, decodeBoardActor } from './board-authority.js';
import { join } from 'node:path';
import type { MessageView } from '@vercel/board';
import type { BoardService } from './board-service.js';
import type { Store } from './store.js';

export const maxNoteBytes = 200_000;
const mismatchedBackup = () =>
  new Error('The notes receipt and upstream history disagree. Restore the matching Board backup.');
const blank = { version: 0, author: null, date: null, bytes: 0, digest: sha256Hex('') };
export type NoteVersion = Omit<typeof blank, 'author' | 'date'> & { author: string | null; date: string | null };
export type Note = NoteVersion & { body: string };
export type NotesAccess = {
  channel: string;
  boundary: string;
  actor: string;
  check: (write: boolean) => Promise<void>;
};
export class NotesConflict extends Error {
  constructor(readonly version: number) {
    super('The notes are now at version ' + version + '. Merge your draft with that version before saving.');
  }
}
export function decodeNote(bytes: Uint8Array) {
  if (bytes.byteLength > maxNoteBytes) throw new Error('Notes exceed 200,000 UTF-8 bytes.');
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error('Use a UTF-8 Markdown file.');
  }
}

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

export function noteRevision(message: NoteMessage) {
  const invalid = 'Invalid stored note revision.';
  const { version, bytes, digest, inline } = checked(revisionPayload, JSON.parse(message.text), invalid);
  const author = decodeBoardActor(message.by.actor);
  if (message.deleted || message.re !== null || author === undefined ||
      message.labels.version !== String(version) || !/^[0-9a-f]{64}$/.test(message.labels.request ?? ''))
    throw Error(invalid);
  return {
    metadata: { version, author, date: message.createdAt, bytes, digest },
    async body(download: Download) {
      let data: Buffer;
      if (typeof inline === 'string') {
        if (message.attachments.length) throw new Error('The saved note has unexpected attachments.');
        data = Buffer.from(inline, 'base64');
      } else {
        const id = message.attachments[0]?.id;
        if (!id || message.attachments.length !== 1) throw new Error('The note attachment is missing or ambiguous.');
        const response = await download(id);
        if (!response.ok) throw new Error('The note attachment is unavailable.');
        data = Buffer.from(await response.arrayBuffer());
      }
      if (data.length !== bytes || sha256Hex(data) !== digest) throw new Error('The saved note failed verification.');
      return decodeNote(data);
    }
  };
}
export const noteMetadata = (message: NoteMessage): NoteVersion => noteRevision(message).metadata;
export const readNoteBody = async (message: NoteMessage, download: Download) => noteRevision(message).body(download);

export class BoardNotes {
  private authority?: ReturnType<typeof openBoardAuthority>;
  private lanes = new KeyedQueue();
  private requests = new Set<Promise<Response>>();
  private checkedScopes = new Set<string>();
  constructor(
    private store: Store,
    private service: BoardService,
    private dir: string
  ) {
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS board_note_receipts (scope TEXT, actor TEXT, request TEXT, input TEXT, version INTEGER, PRIMARY KEY(scope,actor,request)); CREATE INDEX IF NOT EXISTS board_note_receipts_latest ON board_note_receipts(scope,version DESC)'
    );
  }
  private async request(actor: string, path: string, init?: RequestInit) {
    this.service.checkOpen();
    this.authority ??= openBoardAuthority(join(this.dir, 'board', 'upstream')).catch((error) => {
      this.authority = undefined;
      throw error;
    });
    const mount = await this.authority;
    this.service.checkOpen();
    const pending = mount.request(actor, path, init);
    this.requests.add(pending);
    try {
      return await pending;
    } finally {
      this.requests.delete(pending);
    }
  }
  member(member: string, channel: string, boundary?: string): NotesAccess {
    const original = this.service.tasks.inThread(channel)?.recordAfter;
    if (!original || (boundary && boundary !== original)) throw new Error('Open the notes from the current task post.');
    return {
      channel,
      boundary: original,
      actor: 'discord:' + member,
      check: async (write) => {
        if (
          !(await this.service.postAccess(member, channel, write ? 'write' : 'read')) ||
          this.service.tasks.inThread(channel)?.recordAfter !== original
        )
          throw new Error('These notes are unavailable in this post.');
        this.service.checkOpen();
      }
    };
  }
  async command(localActor: string, authorization: string | null, args: string[], request: string, body: unknown) {
    const [action, id, position, base] = args;
    if (!id) throw new Error('Supply a task ID.');
    const token = boardBearer(authorization);
    if (authorization !== null && !token) throw new Error('Invalid agent credential.');
    const actor = token ? 'agent:' + this.service.decisions.agentIdentity(token) : localActor;
    const task = token ? undefined : this.service.tasks.get(id);
    const { channel, boundary } = task
      ? { channel: task.channel, boundary: task.recordAfter }
      : this.service.assigned.notePost(actor, id);
    if (!channel || !boundary || (action === 'save-notes' && position !== boundary))
      throw new Error('Open the notes from the current task post.');
    const access: NotesAccess = {
      actor,
      channel,
      boundary,
      check: async (write) => {
        if (token) await this.service.assigned.checkNotes(token, actor, id, channel, boundary, write);
        this.service.checkOpen();
        const current = this.service.tasks.inThread(channel);
        if (current?.id !== id || current.recordAfter !== boundary)
          throw new Error('Open the notes from the current task post.');
      }
    };
    if (action === 'notes' && args.length <= 3)
      return { boundary, ...(await this.read(access, position === undefined ? undefined : Number(position))) };
    if (action === 'note-history' && args.length <= 3) return { boundary, ...(await this.history(access, position)) };
    if (action === 'save-notes' && args.length === 4 && typeof body === 'string')
      return { boundary, ...(await this.save(access, request, Number(base), body)) };
    throw new Error(
      'Use notes TASK [VERSION], note-history TASK [BEFORE], or save-notes TASK BOUNDARY VERSION --file NOTES.md.'
    );
  }
  private scope(access: NotesAccess) {
    return 'notes/' + [this.service.tasks.forum, access.channel, access.boundary].map(encodeURIComponent).join('/');
  }
  private async versions(access: NotesAccess, limit: number, label?: string, before?: string) {
    const query = new URLSearchParams({ channel: this.scope(access), limit: String(limit) });
    if (label) query.set('label', label);
    if (before) query.set('before', before);
    const response = await this.request(access.actor, '/threads?' + query);
    if (!response.ok) throw new Error('The Board could not read the note history.');
    const result: { threads: { message: MessageView }[]; older: string | null } = await response.json();
    return { messages: result.threads.map((t) => t.message).reverse(), older: result.older };
  }
  private async checkBackup(access: NotesAccess) {
    const scope = this.scope(access);
    if (this.checkedScopes.has(scope)) return;
    const receipt = this.store.db
      .query<
        { version: number; input: string },
        [string]
      >('SELECT version,input FROM board_note_receipts WHERE scope=? ORDER BY version DESC LIMIT 1')
      .get(scope);
    if (receipt && receipt.version > 0) {
      const [message] = (await this.versions(access, 1, 'version=' + receipt.version)).messages;
      if (!message) throw mismatchedBackup();
      const { version, digest } = noteMetadata(message);
      // Saving an identical body acknowledges the existing version. Other saves advance the base by one.
      if (
        version !== receipt.version ||
        ![version, version - 1].some((base) => sha256Json([base, digest]) === receipt.input)
      )
        throw mismatchedBackup();
    }
    this.checkedScopes.add(scope);
  }
  async history(access: NotesAccess, before?: string) {
    await access.check(false);
    await this.checkBackup(access);
    const { messages, older } = await this.versions(access, 10, undefined, before);
    await access.check(false);
    return { versions: messages.map(noteMetadata), older };
  }
  private async find(access: NotesAccess, version?: number) {
    if (version === 0) return;
    if (version !== undefined && (!Number.isSafeInteger(version) || version < 0))
      throw new Error('Use a nonnegative note version.');
    const [message] = (await this.versions(access, 1, version === undefined ? undefined : 'version=' + version))
      .messages;
    if (!message && version !== undefined) throw new Error('That note version is unavailable.');
    return message;
  }
  async read(access: NotesAccess, version?: number): Promise<Note> {
    await access.check(false);
    await this.checkBackup(access);
    const message = await this.find(access, version);
    const revision = message && noteRevision(message);
    const body = revision ? await revision.body(async id => {
      await access.check(false);
      return this.request(access.actor, '/attachments/' + encodeURIComponent(id));
    }) : '';
    await access.check(false);
    return { ...(revision?.metadata ?? blank), body };
  }
  async save(access: NotesAccess, request: string, base: number, body: string): Promise<NoteVersion> {
    if (!Number.isSafeInteger(base) || base < 0 || typeof body !== 'string' || !request || request.length > 200)
      throw new Error('Supply the version you edited and a request ID.');
    const data = Buffer.from(body);
    if (decodeNote(data) !== body) throw new Error('Use valid Unicode in notes.');
    await access.check(true);
    return this.lanes.run(this.scope(access), () => this.commit(access, request, base, data));
  }
  private async commit(access: NotesAccess, request: string, base: number, data: Buffer): Promise<NoteVersion> {
    await access.check(true);
    await this.checkBackup(access);
    const scope = this.scope(access),
      actor = access.actor,
      digest = sha256Hex(data);
    const key = sha256Json([actor, request]),
      input = sha256Json([base, digest]);
    const prior = this.store.db
      .query<
        { input: string; version: number },
        [string, string, string]
      >('SELECT input,version FROM board_note_receipts WHERE scope=? AND actor=? AND request=?')
      .get(scope, actor, request);
    const recovered = (message: MessageView) => {
      const saved = noteMetadata(message);
      if (saved.version !== base + 1 || saved.digest !== digest || saved.author !== actor)
        throw new Error('This notes request ID was already used for different content.');
      return saved;
    };
    let result: NoteVersion;
    if (prior) {
      if (prior.input !== input) throw new Error('This notes request ID was already used for different content.');
      const message = await this.find(access, prior.version);
      result = message ? noteMetadata(message) : blank;
      if (result.digest !== digest) throw mismatchedBackup();
    } else {
      // A process can stop after the upstream commit and before the local receipt.
      const previous = (await this.versions(access, 1, 'request=' + key)).messages[0];
      if (previous) {
        result = recovered(previous);
      } else {
        const head = await this.find(access);
        result = head ? noteMetadata(head) : blank;
        if (result.version !== base) {
          await access.check(false);
          throw new NotesConflict(result.version);
        }
        if (result.digest !== digest) {
          let inline: string | undefined,
            attachments: string[] = [];
          if (data.length <= 6000) inline = data.toString('base64');
          else {
            await access.check(true);
            const response = await this.request(actor, '/attachments', {
              method: 'POST',
              headers: { 'content-type': 'text/plain', 'x-board-filename': 'notes.md' },
              body: new Uint8Array(data)
            });
            if (!response.ok) throw new Error('The Board could not store the notes file.');
            attachments = [(await response.json()).attachment.id];
          }
          const version = base + 1;
          await access.check(true);
          const response = await this.request(actor, '/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              channel: scope,
              id: 'discordex-note-' + sha256Json([scope, version]),
              noSync: true,
              text: JSON.stringify({ version, bytes: data.length, digest, inline }),
              labels: { version: String(version), request: key },
              attachments
            })
          });
          if (response.status === 409) {
            await access.check(false);
            const [committed] = (await this.versions(access, 1, 'request=' + key)).messages;
            if (!committed) {
              const latest = await this.find(access);
              throw new NotesConflict(latest ? noteMetadata(latest).version : 0);
            }
            result = recovered(committed);
          } else {
            if (!response.ok) throw new Error('The Board could not save the notes revision.');
            result = recovered((await response.json()).message);
          }
        }
      }
      this.store.db
        .query('INSERT INTO board_note_receipts VALUES (?,?,?,?,?) ON CONFLICT(scope,actor,request) DO NOTHING')
        .run(scope, actor, request, input, result.version);
    }
    await access.check(false);
    return result;
  }
  async close() {
    await this.lanes.settled();
    await Promise.allSettled(this.requests);
    await (await this.authority)?.close();
  }
}
