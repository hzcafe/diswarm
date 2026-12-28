import { isDeepStrictEqual } from 'node:util';
import type { Message } from 'discord.js';
import { sha256Hex } from './digest.js';
import { discordBotId } from './discord-directory.js';
import { historyPartition } from './board-managed-history.js';
import type { BoardEntry } from './board.js';
import { card } from './render.js';
import { prepareDiscordPayload, renderedFooter } from './components.js';
import { discordMediaURL, downloadBoardAttachment } from './inbound-media.js';
import { InactiveBoardPost } from './chat.js';
import { sameNamedFile, type Delivery, type DeliveryReceipt, type UploadFile } from './types.js';
import type { DiscordHost } from './discord-adapter-host.js';
import { containerText, fileReceipt, messageFiles, withoutFiles, type DiscordPayload } from './discord-adapter-messages.js';

type BoardTask = NonNullable<Delivery['boardTask']>;
type Correction = NonNullable<NonNullable<BoardTask['contributor']>['correction']>;
type Copy = {
  host: DiscordHost; current: Message; plan: DiscordPayload; task: BoardTask;
  presentation: NonNullable<Delivery['card']>; actual: string[]; previousFooter?: string;
};

function requireField<T>(value: T | undefined, problem: string): T {
  if (value === undefined) throw new InactiveBoardPost(problem);
  return value;
}

const displayed = (host: DiscordHost, delivery: Delivery, files: UploadFile[] = []) =>
  containerText(prepareDiscordPayload(delivery, files, [], host.config.artifacts).payload.components);

/** A correction edits the reply it revises, so the shown copy is checked against that earlier revision and its files. */
async function checkCorrectionBase({ host, current, task, presentation, actual, previousFooter }: Copy, correction: Correction) {
  const contributor = requireField(task.contributor, 'The original reply revision is unavailable.');
  const entry = requireField(task.entry, 'The original reply revision is unavailable.');
  const old = host.store.db
    .query<{ fact: string }, [string, string, string, number, string, number, number]>(
      `SELECT fact FROM board_events WHERE forum IN (?,?) AND root=? AND seq=? AND actor=?
     AND (seq=? OR json_extract(fact,'$.revises')=?) AND json_extract(fact,'$.type') IN ('message.replied','message.edited')`
    )
    .get(
      task.forum,
      correction.ticket ? historyPartition(task.forum, correction.ticket) : task.forum,
      task.id,
      correction.previous,
      'discord:' + contributor.member,
      entry,
      entry
    );
  if (!old) throw new InactiveBoardPost('The original reply revision is unavailable.');
  const prior: BoardEntry = JSON.parse(old.fact);
  const before = { ...card(prior.text || 'Attached evidence',{...presentation,footer:previousFooter},'reply.txt'), artifacts:prior.files };
  const files = (prior.files ?? []).map(f=>({...f,data:Buffer.alloc(0)}));
  const visible = messageFiles(current);
  if (actual[0] !== displayed(host, before,files)[0] ||
      visible.length !== correction.previousFiles.length ||
      !visible.every(f=>correction.previousFiles.some(p=>p.id===f.id && p.name===f.name)))
    {throw new InactiveBoardPost('The previous Discord reply or its files changed independently.');}
}

/** A publication edit starts from the copy recorded before its last revision. */
function checkPublicationBase({ host, task, actual }: Copy) {
  const publication = task.publication;
  if (!publication?.revision) throw new InactiveBoardPost('The previous Discord revision is unavailable.');
  const old = host.store.db
    .query<
      { before_copy: string },
      [string, string, string, number]
    >('SELECT before_copy FROM board_native_copy_edits WHERE forum=? AND origin=? AND native=? AND revision<=? AND before_copy IS NOT NULL ORDER BY revision DESC LIMIT 1')
    .get(task.forum, publication.origin, publication.native, publication.revision);
  if (!old) throw new InactiveBoardPost('The previous Discord revision is unavailable.');
  const before: Delivery = JSON.parse(old.before_copy).delivery;
  if (before.card?.footer !== publication.previousFooter || actual[0] !== displayed(host, before)[0])
    {throw new InactiveBoardPost('The previous Discord text changed independently.');}
}

async function checkAuthorship(copy: Copy, correction: Correction | undefined, sameRevision: boolean) {
  const { host, current, task, presentation, actual, previousFooter } = copy;
  const author = await discordBotId(host.client);
  const footer = actual.at(-1);
  if (
    current.author.id !== author || (correction && current.id !== correction.message) ||
    current.reference?.messageId !== task.replyTo ||
    (!sameRevision &&
      (!previousFooter || footer !== renderedFooter(previousFooter, presentation.tone)))
  )
    {throw new InactiveBoardPost('The Discord copy no longer matches the expected publication revision.');}
}

type Shown = { current: Message; file: UploadFile; seen: ReturnType<typeof messageFiles>[number]; retained: DiscordPayload['retained'] };

/** A retained upload is trusted by ID; any other is downloaded and compared by size and hash. */
async function showsFile({ current, file, seen, retained }: Shown): Promise<boolean> {
  if (retained.some((f) => sameNamedFile(f, file) && f.id === seen.id)) return true;
  const url = seen.url && discordMediaURL(seen.url);
  if (!url || !new URL(url).pathname.startsWith('/attachments/' + current.channelId + '/' + seen.id + '/')) return false;
  const bytes=await downloadBoardAttachment({name:file.name,url,size:file.size,contentType:null},file.size);
  return bytes.length===file.size && sha256Hex(bytes)===file.hash;
}

/** The receipt when the copy already shows the planned text and files; undefined when it still needs an edit. */
async function settledFiles({ host, current, plan }: Copy): Promise<DeliveryReceipt | undefined> {
  const { source: delivery, files: wanted, retained } = plan;
  const visible = messageFiles(current);
  if (visible.length !== wanted.length || delivery.artifacts?.some(a => !wanted.some(f => sameNamedFile(f, a)))) return undefined;
  for (const file of wanted) {
    const seen = visible.find((f) => f.name === file.name);
    if (!seen || !(await showsFile({ current, file, seen, retained }))) return undefined;
  }
  return fileReceipt(host.store, current.channelId, { plan, message: current });
}

const mismatch = 'The Discord copy no longer matches the expected publication revision.';

function shownCopy(host: DiscordHost, current: Message, plan: DiscordPayload) {
  const delivery = plan.source;
  const task = requireField(delivery.boardTask, mismatch);
  const presentation = requireField(delivery.card, mismatch);
  const correction = task.contributor?.correction;
  const previousFooter = correction?.previousFooter ?? task.publication?.previousFooter;
  const actual = containerText(current.components);
  const sameRevision = actual.at(-1) === renderedFooter(requireField(presentation.footer, mismatch), presentation.tone);
  const copy: Copy = { host, current, plan, task, presentation, actual, previousFooter };
  return { copy, correction, sameRevision };
}

/**
 * Checks that the Discord copy is the one this edit revises. Returns a receipt when the
 * copy already matches the plan, so no edit is needed.
 */
export async function inspectPublicationEdit(host: DiscordHost, current: Message, plan: DiscordPayload): Promise<DeliveryReceipt | undefined> {
  const delivery = plan.source;
  const { copy, correction, sameRevision } = shownCopy(host, current, plan);
  const { actual } = copy;
  const expected = containerText(plan.payload.components);
  await checkAuthorship(copy, correction, sameRevision);
  if (correction && !sameRevision) await checkCorrectionBase(copy, correction);
  else if (!sameRevision) checkPublicationBase(copy);
  else if (actual[0] !== expected[0] && actual[0] !== displayed(host, withoutFiles(delivery, true))[0]) {
    throw new InactiveBoardPost('The published Discord text changed independently.');
  }
  if (!isDeepStrictEqual(expected, actual)) return undefined;
  return settledFiles(copy);
}
