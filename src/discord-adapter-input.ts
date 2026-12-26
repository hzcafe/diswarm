import { shareInFlight } from './keyed-queue.js';
import { card } from './render.js';
import { InputCapacityError, type Store } from './store.js';
import { type IncomingMedia, type InputAttachment, MediaRetryError, prepareIncomingMedia } from './inbound-media.js';
import { connectedBridge, type DiscordHost } from './discord-adapter-host.js';

const mediaRetryWindowMs = 2 * 60_000;
export interface InboxSource { userId: string; name: string; content: string; attachments: Array<[string, InputAttachment]> }
type Prepared = NonNullable<ReturnType<Store['inputPreparation']>>;
type Submission = { host: DiscordHost; id: string; source: InboxSource; input: Prepared; media: IncomingMedia; expired: () => boolean };

/** Runs one message's input once, after the inputs already queued for its thread. */
export function runThreadInput(host: DiscordHost, id: string, threadId: string, work: () => Promise<unknown>): Promise<void> {
  return shareInFlight(host.incoming, id, () => {
    const prior = host.threadInputs.get(threadId);
    const active = (prior ? prior.then(work, work) : work()).then(() => {});
    host.threadInputs.set(threadId, active);
    return active.finally(() => { if (host.threadInputs.get(threadId) === active) host.threadInputs.delete(threadId); });
  });
}

function boundChannel(store: Store, threadId: string): string {
  const binding = store.binding(threadId);
  if (!binding) throw new Error('This message’s session is no longer linked.');
  return binding.channelId;
}

function submit({ host, id, source, input, media }: Submission, previews: IncomingMedia['previews']) {
  const notes = [...media.notes, ...previews.map(preview => preview.caption)];
  const text = [source.content, ...(notes.length ? [`[Discord media]\n${notes.join('\n')}`] : [])].filter(Boolean).join('\n\n');
  const notice = media.warnings.length ? card(media.warnings.join('\n'), { title: 'Media input', tone: 'warning' }) : undefined;
  return connectedBridge(host).submit({ channelId: boundChannel(host.store, input.threadId), id, userId: source.userId, name: source.name,
    text, images: previews.map(preview => preview.image), mediaNotice: notice });
}

/** Submits with image previews, and again without them when preview storage is full. */
async function submitInput(submission: Submission) {
  const { media, source, expired } = submission;
  try { return await submit(submission, media.previews); }
  catch (error) {
    if (!(error instanceof InputCapacityError) || !media.previews.length || (!expired() && !media.originals?.length)) throw error;
    const warning = media.originals?.length ? 'Image preview storage is full; saved original files are available for analysis.'
      : `Image previews unavailable for ${source.attachments.map(([, file]) => JSON.stringify(file.name)).join(', ')}: preview storage is full.`;
    media.notes.push(warning); media.warnings.push(warning);
    return await submit(submission, []);
  }
}

async function incomingMedia(host: DiscordHost, id: string, source: InboxSource, expired: () => boolean): Promise<IncomingMedia> {
  if (!source.attachments.length) return { previews: [], notes: [], warnings: [] };
  return host.media.run(() => prepareIncomingMedia(new Map(source.attachments), fetch, { cache: host.media, inputId: id, cacheOnly: expired() }));
}

/** Prepares and submits one input. Returns the reaction for its message, if any. */
export async function prepareInput(host: DiscordHost, id: string, source: InboxSource): Promise<string | undefined> {
  const input = host.store.inputPreparation(id);
  if (input?.state !== 'preparing') return undefined;
  const expired = () => input.retryUntil !== null && Date.now() >= input.retryUntil;
  try {
    // Media work is bounded and runs outside the bridge queue, so downloads do
    // not hold up approval decisions or Codex events.
    const media = await incomingMedia(host, id, source, expired);
    const result = await connectedBridge(host).serial(() => submitInput({ host, id, source, input, media, expired }));
    if (result === 'duplicate') return undefined;
    return result === 'unknown' || media.warnings.length ? '⚠️' : '📥';
  } catch (error) {
    if (!(error instanceof MediaRetryError) && !(error instanceof InputCapacityError)) throw error;
    host.store.delayInput(id, boundChannel(host.store, input.threadId), Date.now() + mediaRetryWindowMs,
      card('This attachment is delayed. Diswarm will retry automatically for up to two minutes. Later messages in this thread will follow it.', { title: 'Media delayed', tone: 'warning' }));
    return undefined;
  }
}
