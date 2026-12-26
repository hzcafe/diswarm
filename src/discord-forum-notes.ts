import { ButtonBuilder, ButtonStyle, MessageFlags, type InteractionEditReplyOptions } from 'discord.js';
import { buttonRows, discordButton } from './components.js';
import { connect, link, type Reader } from './discord-forum-inbox.js';
import type { PanelInput } from './discord-board-interaction.js';
import { readNotes } from './forum-notes.js';
import { discordId } from './forum-task.js';

export function notesPage(input: PanelInput, prefix: string) {
  if (input.isChatInputCommand()) {
    if (input.options.getSubcommand() === 'inbox' && input.options.getString('view') === 'notes')
      {return { kind: 'notes' as const, version: undefined };}
    return undefined;
  }
  const match = /^note:(\d+):(\d+)$/.exec(input.customId.slice(prefix.length));
  if (!match || !input.customId.startsWith(prefix)) return undefined;
  if (!input.isButton() || !input.message.flags.has(MessageFlags.Ephemeral) || input.channelId !== match[1]) return null;
  return { kind: 'notes' as const, version: match[2] === '0' ? undefined : match[2] };
}

async function readable({ owner, channel, board, exclude }: Reader, version: number) {
  if (exclude(channel) || board.transferred() || !await board.postAccess(owner, channel, 'read')) throw new Error();
  const access = board.memberAccess.status(owner);
  if (access.suspended || access.version !== version || exclude(channel) || board.transferred()) throw new Error();
}

type Document = Awaited<ReturnType<typeof readNotes>>;
function panel(reader: Reader, { log, note }: Document): InteractionEditReplyOptions {
  const { channel, prefix } = reader;
  const index = log.revisions.findIndex(r => r.version === note.version);
  const current = index === log.revisions.length - 1;
  const heading = note.author ? ' · ' + (index + 1) + '/' + log.revisions.length + ' · <@' + discordId(note.author) + '>' : ' · Off';
  const anchor = note.author ? note.version : log.opening;
  const jump = new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(note.author ? 'Open version' : 'Open task')
    .setURL(link(reader, { post: channel }, anchor));
  const id = prefix + 'note:' + channel + ':';
  const previous = log.revisions[index - 1]; const next = log.revisions[index + 1];
  const controls = [jump];
  if (previous) controls.push(discordButton(id + previous.version, 'Older'));
  if (next && next !== log.latest) controls.push(discordButton(id + next.version, 'Newer'));
  controls.push(discordButton(id + '0', current ? 'Refresh' : 'Current'));
  return {
    content: '**Public forum notes**' + heading + excerpt(note.body) + guidance(log, current) + conflicts(log, note.version, reader),
    components: buttonRows(controls), embeds: [], allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds
  };
}

function excerpt(body: string) {
  if (!body) return '\nEmpty document';
  const safe = body.replaceAll('`', 'ˋ');
  const text = safe.length > 1300 ? safe.slice(0, 1299).replace(/[\uD800-\uDBFF]$/, '') + '…' : safe;
  return '\n```\n' + text + '\n```';
}

function conflicts(log: Document['log'], version: string, reader: Reader) {
  const skipped = log.conflicts.filter(c => c.current === version);
  const last = skipped.at(-1);
  if (!last) return '';
  const url = link(reader, { post: reader.channel }, last.message);
  return '\nSkipped ' + skipped.length + ' stale ' + (skipped.length === 1 ? 'edit' : 'edits') + '. [Check latest draft](' + url + ')';
}

function guidance({ thread, latest }: Document['log'], current: boolean) {
  if (!current) return '\nEarlier version. Open Current before editing.';
  if (thread.thread_metadata?.archived || thread.thread_metadata?.locked) return '\nRead only.';
  const action = latest ? 'Reply to this version' : 'The creator can reply to the task command';
  return '\n' + action + ' with `!notes` and the full text on the next line. Anyone who can post can then replace the notes.';
}

export async function notesPanel(input: PanelInput, reader: Reader, version?: string, enabled = true) {
  if (!enabled) throw new Error();
  const member = reader.board.memberAccess.status(reader.owner);
  const post = discordId(reader.channel);
  if (member.suspended || post === reader.board.tasks.forum) throw new Error();
  await readable(reader, member.version);
  const agent = await connect(input, reader);
  const document = await readNotes(() => agent.snapshot(reader.exclude)(post), version);
  await readable(reader, member.version);
  return panel(reader, document);
}
