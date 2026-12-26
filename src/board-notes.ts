import { boardBearer } from './board-agent-access.js';
import { sha256Hex, sha256Json } from './digest.js';
import { KeyedQueue } from './keyed-queue.js';
import { nativeRequest, openBoardAuthority } from './board-authority.js';
import { join } from 'node:path';
import type { MessageView } from '@vercel/board';
import type { BoardService } from './board-service.js';
import type { Store } from './store.js';
import { blank, noteMetadata, noteRevision, type NoteVersion } from './board-notes-revision.js';

import { decodeNote, maxNoteBytes } from './note-text.js';
export { decodeNote, maxNoteBytes };
export { noteMessage, noteRevision, noteMetadata, readNoteBody, type NoteVersion } from './board-notes-revision.js';
const mismatchedBackup = () =>
  new Error('The notes receipt and upstream history disagree. Restore the matching Board backup.');
export type Note = NoteVersion & { body: string };
export type NotesAccess = {
  channel: string;
  boundary: string;
  actor: string;
  check: (write: boolean) => Promise<void>;
};
export type NoteCommand = { localActor: string; authorization: string | null; args: string[]; request: string; body: unknown };
type TaskNotes = { token: string | undefined; actor: string; id: string; channel: string; boundary: string };
type Save = { access: NotesAccess; request: string; base: number; data: Buffer; scope: string; digest: string; key: string; input: string };
export class NotesConflict extends Error {
  constructor(readonly version: number) {
    super('The notes are now at version ' + version + '. Merge your draft with that version before saving.');
  }
}

export class BoardNotes {
  private authority?: ReturnType<typeof openBoardAuthority>;
  private readonly lanes = new KeyedQueue();
  private readonly requests = new Set<Promise<Response>>();
  private readonly checkedScopes = new Set<string>();
  constructor(
    private readonly store: Store,
    private readonly service: BoardService,
    private readonly dir: string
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
          {throw new Error('These notes are unavailable in this post.');}
        this.service.checkOpen();
      }
    };
  }
  private commandActor(localActor: string, authorization: string | null) {
    const token = boardBearer(authorization);
    if (authorization !== null && !token) throw new Error('Invalid agent credential.');
    return token ? { token, actor: 'agent:' + this.service.decisions.agentIdentity(token) } : { token, actor: localActor };
  }
  private commandPost(token: string | undefined, actor: string, id: string) {
    const task = token ? undefined : this.service.tasks.get(id);
    return task
      ? { channel: task.channel, boundary: task.recordAfter }
      : this.service.assigned.notePost(actor, id);
  }
  private taskAccess({ token, actor, id, channel, boundary }: TaskNotes): NotesAccess {
    return {
      actor,
      channel,
      boundary,
      check: async (write) => {
        if (token) await this.service.assigned.checkNotes(token, actor, id, { channel, boundary, write });
        this.service.checkOpen();
        const current = this.service.tasks.inThread(channel);
        if (current?.id !== id || current.recordAfter !== boundary)
          {throw new Error('Open the notes from the current task post.');}
      }
    };
  }
  async command(input: NoteCommand) {
    const [action, id, position] = input.args;
    if (!id) throw new Error('Supply a task ID.');
    const { token, actor } = this.commandActor(input.localActor, input.authorization);
    const { channel, boundary } = this.commandPost(token, actor, id);
    if (!channel || !boundary || (action === 'save-notes' && position !== boundary))
      {throw new Error('Open the notes from the current task post.');}
    const access = this.taskAccess({ token, actor, id, channel, boundary });
    return { boundary, ...(await this.dispatch(access, input)) };
  }
  private async dispatch(access: NotesAccess, { args, request, body }: NoteCommand) {
    const [action, , position, base] = args;
    if (action === 'notes' && args.length <= 3)
      {return this.read(access, position === undefined ? undefined : Number(position));}
    if (action === 'note-history' && args.length <= 3) return this.history(access, position);
    if (action === 'save-notes' && args.length === 4 && typeof body === 'string')
      {return this.save(access, request, Number(base), body);}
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
    const result: { threads: Array<{ message: MessageView }>; older: string | null } = await response.json();
    return { messages: result.threads.map((t) => t.message).toReversed(), older: result.older };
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
        {throw mismatchedBackup();}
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
    if (version === 0) return undefined;
    if (version !== undefined && (!Number.isSafeInteger(version) || version < 0))
      {throw new Error('Use a nonnegative note version.');}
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
      {throw new Error('Supply the version you edited and a request ID.');}
    const data = Buffer.from(body);
    if (decodeNote(data) !== body) throw new Error('Use valid Unicode in notes.');
    await access.check(true);
    return this.lanes.run(this.scope(access), () => this.commit(access, request, base, data));
  }
  private async commit(access: NotesAccess, request: string, base: number, data: Buffer): Promise<NoteVersion> {
    await access.check(true);
    await this.checkBackup(access);
    const scope = this.scope(access);
    const actor = access.actor;
    const digest = sha256Hex(data);
    const save: Save = { access, request, base, data, scope, digest, key: sha256Json([actor, request]), input: sha256Json([base, digest]) };
    const prior = this.store.db
      .query<
        { input: string; version: number },
        [string, string, string]
      >('SELECT input,version FROM board_note_receipts WHERE scope=? AND actor=? AND request=?')
      .get(scope, actor, request);
    let result: NoteVersion;
    if (prior) result = await this.replay(save, prior);
    else {
      result = await this.advance(save);
      this.store.db
        .query('INSERT INTO board_note_receipts VALUES (?,?,?,?,?) ON CONFLICT(scope,actor,request) DO NOTHING')
        .run(scope, actor, request, save.input, result.version);
    }
    await access.check(false);
    return result;
  }
  private recovered(save: Save, message: MessageView) {
    const saved = noteMetadata(message);
    if (saved.version !== save.base + 1 || saved.digest !== save.digest || saved.author !== save.access.actor)
      {throw new Error('This notes request ID was already used for different content.');}
    return saved;
  }
  private async replay(save: Save, prior: { input: string; version: number }) {
    if (prior.input !== save.input) throw new Error('This notes request ID was already used for different content.');
    const message = await this.find(save.access, prior.version);
    const result = message ? noteMetadata(message) : blank;
    if (result.digest !== save.digest) throw mismatchedBackup();
    return result;
  }
  private async advance(save: Save): Promise<NoteVersion> {
    // A process can stop after the upstream commit and before the local receipt.
    const previous = (await this.versions(save.access, 1, 'request=' + save.key)).messages[0];
    if (previous) return this.recovered(save, previous);
    const head = await this.find(save.access);
    const result = head ? noteMetadata(head) : blank;
    if (result.version !== save.base) {
      await save.access.check(false);
      throw new NotesConflict(result.version);
    }
    if (result.digest === save.digest) return result;
    return this.publish(save);
  }
  private async upload({ access, data }: Save): Promise<{ inline: string | undefined; attachments: string[] }> {
    if (data.length <= 6000) return { inline: data.toString('base64'), attachments: [] };
    await access.check(true);
    const response = await this.request(access.actor, '/attachments', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'x-board-filename': 'notes.md' },
      body: new Uint8Array(data)
    });
    if (!response.ok) throw new Error('The Board could not store the notes file.');
    return { inline: undefined, attachments: [(await response.json()).attachment.id] };
  }
  private async publish(save: Save) {
    const { access, scope, data, digest, key } = save;
    const { inline, attachments } = await this.upload(save);
    const version = save.base + 1;
    await access.check(true);
    const response = await this.request(access.actor, '/messages', nativeRequest({
      channel: scope,
      id: 'discordex-note-' + sha256Json([scope, version]),
      noSync: true,
      text: JSON.stringify({ version, bytes: data.length, digest, inline }),
      labels: { version: String(version), request: key },
      attachments
    }));
    if (response.status === 409) return this.raced(save);
    if (!response.ok) throw new Error('The Board could not save the notes revision.');
    return this.recovered(save, (await response.json()).message);
  }
  private async raced(save: Save) {
    await save.access.check(false);
    const [committed] = (await this.versions(save.access, 1, 'request=' + save.key)).messages;
    if (committed) return this.recovered(save, committed);
    const latest = await this.find(save.access);
    throw new NotesConflict(latest ? noteMetadata(latest).version : 0);
  }
  async close() {
    await this.lanes.settled();
    await Promise.allSettled(this.requests);
    await (await this.authority)?.close();
  }
}
