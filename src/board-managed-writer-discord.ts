import { isDeepStrictEqual } from 'node:util';
import { sha256Json } from './digest.js';
import { matchesFields } from './validation.js';
import { journalPost } from './board-journal.js';
import type { DiscordRemoval } from './board-managed-discord-removal.js';
import type { ManagedFile } from './board-recovered-files.js';
import type { DiscordEdit } from './board-reply-revision.js';
import { sameArtifactFile, type UploadFile } from './types.js';
import { discordFileId, type BoardEntry, type Task } from './board.js';
import { upstreamOf, type Access, type WriterCore } from './board-managed-writer-core.js';
import { mounted } from './board-managed-writer-mount.js';
import { commitRevision, reconcile } from './board-managed-writer-reconcile.js';
import { incomingCopy, intent, prior } from './board-managed-writer-records.js';
import type { NativeWriter } from './board-managed-writer-types.js';

type Previous = NonNullable<ReturnType<Access['core']['tasks']['source']>>;
type Copy = NonNullable<ReturnType<typeof incomingCopy>>;

function laterMessage(observed: Task, task: Task, message: string): observed is Task & { channel: string; recordAfter: string } {
  return !!observed.channel && !!observed.recordAfter &&
    task.channel === observed.channel && task.recordAfter === observed.recordAfter &&
    /^\d{1,20}$/.test(message) && BigInt(message) > BigInt(observed.recordAfter);
}
function removedContribution(ctx: Access, task: Task, source: { channel: string; message: string }) {
  const previous = ctx.core.tasks.source(source.channel, source.message, ctx.partition);
  if (
    !previous ||
    previous.task !== task.id ||
    previous.type === 'message.deleted' ||
    !/^discord:\d{1,20}$/.test(previous.actor)
  )
    {return undefined;}
  return previous;
}
export function removeDiscord(core: WriterCore, park: NativeWriter, observed: Task, message: string) {
  return mounted(core, park, async (ctx) => {
    const task = ctx.tasks.get(observed.id);
    if (!laterMessage(observed, task, message)) return undefined;
    const source = { channel: observed.channel, message };
    const previous = removedContribution(ctx, task, source);
    if (!previous) return undefined;
    const copy = incomingCopy(ctx, task, source, previous.actor);
    if (!copy) return 'deferred' as const;
    const root = upstreamOf(ctx, task.id);
    const thread = journalPost(ctx.journal, root);
    if (!thread) throw new Error('The native task root is unavailable.');
    const command: DiscordRemoval = {
      action: 'discord-remove',
      id: task.id,
      root,
      thread: thread.event_id,
      target: copy.target,
      original: copy.original,
      previous: previous.seq,
      revision: copy.revision,
      author: previous.actor,
      boundary: observed.recordAfter,
      source
    };
    intent(ctx, { actor: 'discord', request: 'discord-delete:' + message, command });
    await reconcile(ctx);
    return undefined;
  });
}

export type EditRequest = {
  actor: string;
  request: string;
  input: unknown;
  id: string;
  entry: BoardEntry & { source: NonNullable<BoardEntry['source']> };
  uploads: UploadFile[];
  authorize: () => Promise<unknown>;
};
type Edited = { task: Task & { recordAfter: string }; previous: Previous; copy: Copy };

function checkCopiedFiles(copy: Copy, previous: Previous, replyTo: string | undefined) {
  if (
    previous.replyTo !== replyTo ||
    copy.files.length !== previous.files.length ||
    copy.files.some(({ artifact }, i) => {
      const saved = previous.files[i];
      return !saved || !sameArtifactFile(artifact, saved) || (artifact.discordId !== undefined &&
        artifact.discordId !== discordFileId(saved, i, previous.files, previous.attachmentIds));
    })
  )
    {throw new Error('The original Discord reply or file binding changed.');}
}
async function replacedFiles(ctx: Access, { actor, request, input, entry, uploads }: EditRequest, { task, previous, copy }: Edited) {
  const { source } = entry;
  const binding = { channel: source.channel, boundary: task.recordAfter, observation: sha256Json(entry) };
  const frozen = await ctx.uploads.freeze(actor, request, { digest: sha256Json(input), binding, loadFiles: async () => uploads, limits: ctx.core.limits });
  const files: ManagedFile[] = [];
  for (const file of frozen) {
    const index = file.discordId
      ? previous.files.findIndex((old, i, all) => discordFileId(old, i, all, previous.attachmentIds) === file.discordId)
      : -1;
    const kept = copy.files[index];
    if (kept && matchesFields(kept.artifact, { hash: file.hash, name: file.name, size: file.size })) {
      files.push({ ...kept, artifact: { ...kept.artifact, discordId: file.discordId } });
    } else {
      files.push(await ctx.uploads.stage(actor, file, ctx.core.limits, source));
    }
  }
  if (!isDeepStrictEqual(files.map((f) => f.artifact), entry.files ?? []))
    {throw new Error('The frozen edit files differ from the Discord observation.');}
  return files;
}
function keptFiles({ previous, copy }: Edited): ManagedFile[] {
  return copy.files.map((f, i) => {
    const artifact = previous.files[i];
    if (!artifact) throw new Error('The original Discord reply or file binding changed.');
    return { ...f, artifact };
  });
}
function replacesFiles({ entry }: EditRequest, previous: Previous) {
  return !isDeepStrictEqual(previous.files, entry.files ?? []) ||
    !isDeepStrictEqual(previous.attachmentIds, entry.source.attachmentIds) ||
    ![entry.text, ...(entry.notices ?? [])].join('').trim();
}
function editedTask(ctx: Access, { actor, id, entry }: EditRequest) {
  const task = ctx.tasks.get(id);
  const { source } = entry;
  const previous = ctx.core.tasks.source(source.channel, source.message, ctx.partition);
  if (!previous || !matchesFields(previous, { task: id, actor }) || task.channel !== source.channel || !task.recordAfter)
    {throw new Error('The edit requires its original Discord author and task post.');}
  return { task: { ...task, recordAfter: task.recordAfter }, previous };
}
async function editCommand(ctx: Access, edit: EditRequest, edited: Edited): Promise<DiscordEdit> {
  const { id, entry } = edit;
  const { task, previous, copy } = edited;
  const replaces = replacesFiles(edit, previous);
  const files = replaces ? await replacedFiles(ctx, edit, edited) : keptFiles(edited);
  return {
    action: 'discord-edit',
    ...(replaces ? { replacesFiles: true as const } : {}),
    id,
    root: upstreamOf(ctx, id),
    target: copy.target,
    revision: copy.revision,
    original: copy.original,
    previous: previous.seq,
    boundary: task.recordAfter,
    source: entry.source,
    text: entry.text,
    notices: entry.notices ?? [],
    files
  };
}
export function editDiscord(core: WriterCore, park: NativeWriter, edit: EditRequest) {
  const { actor, request, input, entry, authorize } = edit;
  return mounted(core, park, async (ctx) => {
    await authorize();
    const accepted = prior(ctx, 'reply', { actor, request, command: input });
    if (accepted) return accepted;
    const { task, previous } = editedTask(ctx, edit);
    const { source } = entry;
    if (previous.type === 'message.deleted' || (source.editedAt ?? 0) <= previous.editedAt)
      {return { seq: previous.seq };}
    const copy = incomingCopy(ctx, task, source, actor);
    if (!copy) return 'deferred' as const;
    checkCopiedFiles(copy, previous, source.replyTo);
    const command = await editCommand(ctx, edit, { task, previous, copy });
    await authorize();
    return commitRevision(ctx, command, { actor, request, input });
  });
}
