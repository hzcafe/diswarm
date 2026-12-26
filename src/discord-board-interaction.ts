import {
  MessageFlags, type AutocompleteInteraction, type Channel, type BaseInteraction, type ButtonInteraction, type ChatInputCommandInteraction,
  type InteractionEditReplyOptions, type ModalSubmitInteraction, type RepliableInteraction, type StringSelectMenuInteraction
} from 'discord.js';
import { compactError } from './render.js';
import type { BoardSlashRoute } from './discord-commands.js';
import type { BoardService } from './board-service.js';

export function threadIn(channel: Channel | null | undefined, parent: string | undefined) {
  if (parent && channel?.isThread() && channel.parentId === parent) return channel;
  return undefined;
}

export function inBoardForum(input: Pick<BaseInteraction, 'channelId' | 'channel'>, forum?: string) {
  return input.channelId === forum || !!threadIn(input.channel, forum);
}

export function forumPanelLocation(input: Pick<BaseInteraction, 'channelId' | 'channel' | 'user'>, forum?: string) {
  const channel = input.channelId;
  if (channel && forum && inBoardForum(input, forum)) {
    const member = input.user.id;
    return { channel, forum, member, actor: 'discord:' + member };
  }
  return undefined;
}

type Suggestions = Array<{ name: string; value: string }>;
export async function autocompleteWithin(input: AutocompleteInteraction, milliseconds: number,
  find: (signal: AbortSignal) => Promise<Suggestions>) {
  if (milliseconds <= 0) return input.respond([]);
  const stop = new AbortController(); const expired = Promise.withResolvers<[]>();
  const timer = setTimeout(() => { expired.resolve([]); stop.abort(); }, milliseconds);
  let choices: Suggestions;
  try {
    choices = await Promise.race([find(stop.signal), expired.promise]);
  } catch {
    choices = [];
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
  await input.respond(choices);
}

export async function taskControlError(input: RepliableInteraction, error: unknown, updatedMessage: boolean) {
  const response = { content: compactError(error), allowedMentions: { parse: [] } };
  if (updatedMessage) await input.followUp({ ...response, flags: MessageFlags.Ephemeral });
  else if (input.deferred) await input.editReply(response);
  else await input.reply({ ...response, flags: MessageFlags.Ephemeral });
}

export async function replyDraftError(input: RepliableInteraction, error: unknown) {
  const response = { content: compactError(error), allowedMentions: { parse: [] } };
  if (input.deferred) await input.editReply({ ...response, components: [], attachments: [] });
  else await input.reply({ ...response, flags: MessageFlags.Ephemeral });
}

export async function panelError(
  input: RepliableInteraction,
  error: unknown,
  fallback: string,
  details: Pick<InteractionEditReplyOptions, 'components' | 'embeds' | 'attachments' | 'files'> = {}
) {
  const response = {
    content: error instanceof Error ? error.message : fallback,
    components: [],
    allowedMentions: { parse: [] },
    ...details
  };
  if (input.deferred || input.replied) await input.editReply(response);
  else await input.reply({ ...response, flags: MessageFlags.Ephemeral });
}

export type PanelInput = ChatInputCommandInteraction | ButtonInteraction | ModalSubmitInteraction | StringSelectMenuInteraction;

// Interactions built without a gateway payload can lack the modal type checks.
function freshModal(input: { isModalSubmit?: () => boolean; isFromMessage?: () => boolean }) {
  return Boolean(input.isModalSubmit?.() && !input.isFromMessage?.());
}

export async function deferPanel(input: PanelInput, newReply = false) {
  if (newReply || input.isChatInputCommand() || freshModal(input))
    {await input.deferReply({ flags: MessageFlags.Ephemeral });}
  else await input.deferUpdate();
}

type ForumInput = Exclude<PanelInput, ModalSubmitInteraction>;
export type BoardButtonHandler = (input: ChatInputCommandInteraction | ButtonInteraction, board: BoardService | undefined) => Promise<void>;
type Control = ReturnType<BoardService['browser']['load']>;
type PanelSource<C> = { channel: string; request: string } & (
  | { kind: 'command'; options: ChatInputCommandInteraction['options'] }
  | { kind: 'control'; control: C; token: string; input: ButtonInteraction | StringSelectMenuInteraction });

export function savedForumPanel<K extends Control['kind'], S>(
  spec: {
    prefix: `dx:${string}:`; kinds: readonly [K, ...K[]]; location: string; stale: string; fallback: string;
    service: (board: BoardService) => S | undefined;
    clear?: Pick<InteractionEditReplyOptions, 'embeds' | 'attachments' | 'files'>;
  },
  render: (service: S, member: string, source: PanelSource<Extract<Control, { kind: K }>>,
    save: (control: Extract<Control, { kind: K }>) => string) => Promise<InteractionEditReplyOptions>
) {
  return async (input: ForumInput, board?: BoardService) => {
    await deferPanel(input);
    const defaults = { components: [], allowedMentions: { parse: [] }, ...spec.clear };
    try {
      const service = board && spec.service(board);
      const location = service && forumPanelLocation(input, board.tasks.forum);
      if (!board || !service || !input.guildId || !location)
        {throw new Error('Open ' + spec.location + ' in the Board forum or one of its posts.');}
      const { actor, member, channel } = location;
      const save = (control: Extract<Control, { kind: K }>) => spec.prefix + board.browser.save(actor, channel, control);
      let source: PanelSource<Extract<Control, { kind: K }>>;
      if (input.isChatInputCommand()) source = { kind: 'command', options: input.options, channel, request: input.id };
      else {
        const token = input.customId.slice(spec.prefix.length);
        const control = board.browser.load(actor, channel, token, spec.stale, ...spec.kinds);
        source = { kind: 'control', control, token, input, channel, request:input.id };
      }
      await input.editReply({ ...defaults, ...await render(service, member, source, save) });
    } catch (error) {
      await input.editReply({ ...defaults, content: error instanceof Error ? error.message : spec.fallback });
    }
  };
}

type Handler = (input: PanelInput) => Promise<void> | undefined;

function accepts<I extends PanelInput>(test: (input: PanelInput) => input is I) {
  return (handle: (input: I) => Promise<void>): Handler => input => test(input) ? handle(input) : undefined;
}
export const commandPanel = accepts(input => input.isChatInputCommand());
export const buttonPanel = accepts(input => input.isChatInputCommand() || input.isButton());
export const menuPanel = accepts((input): input is Exclude<PanelInput, ModalSubmitInteraction> =>
  input.isChatInputCommand() || input.isButton() || !input.isModalSubmit());
export const formPanel = accepts((input): input is Exclude<PanelInput, StringSelectMenuInteraction> =>
  input.isChatInputCommand() || input.isButton() || input.isModalSubmit());
export const componentForm = accepts(input => input.isButton() || input.isModalSubmit());
type PanelKey = BoardSlashRoute | `${'board' | 'task' | 'run'}/*` | `dx:${string}`;
export function panelRoutes(entries: Array<[keys: PanelKey[], handle: Handler]>) {
  return new Map<string, Handler>(entries.flatMap(([keys, handle]) => keys.map(key => [key, handle] as const)));
}
