import assert from 'node:assert/strict';
import { Events, MessageFlags, type ClientEvents, type ModalBuilder } from 'discord.js';
import { withDeadline } from '../../src/deadline.js';
import type { discordEditPayload } from '../../src/components.js';
import type { DiscordAdapter } from '../../src/discord.js';
import { owner, forum, guild, other as post } from './forum.js';

export const member = '111111111111111111';

export function gateway(adapter: DiscordAdapter) {
  const cards = new Map<string, string>();
  let next = 300000000000000000n; let edits = 0; let starters = 0;
  function write(id: string, payload: { components: unknown[] }) {
    if (cards.has(id)) edits++;
    cards.set(id, JSON.stringify(payload.components));
    return { id, attachments: new Map(), components: [] };
  }
  const channel = {
    id: post, guildId: guild, parentId: forum, archived: false, isThread: () => true,
    send: async (payload: { components: unknown[] }) => write(String(++next), payload),
    messages: { fetch: async () => new Map(), edit: async (id: string, payload: { components: unknown[] }) => write(id, payload) }
  };
  const create = async ({ message }: { message: unknown }) => {
    assert(JSON.stringify(message).includes('Local session'));
    assert.equal(++starters, 1);
    return channel;
  };
  Object.assign(adapter, { sessionForum: { id: forum, threads: { create } } });
  adapter.client.channels.fetch = (async (id: string) => {
    assert.equal(id, post);
    return channel;
  }) as unknown as typeof adapter.client.channels.fetch;
  return {
    cards,
    completed: () => [...cards].filter(([, body]) => body.includes(' · Complete')),
    edits: () => edits,
    say(content: string) {
      const id = String(++next);
      const message = { id, channelId: post, channel, guildId: guild, author: { id: owner, bot: false, username: 'Tester' },
        content, attachments: new Map(), webhookId: null, react: async () => {}, reply: async () => {} };
      for (let i = 0; i < 2; i++) adapter.client.emit(Events.MessageCreate, message as unknown as ClientEvents[Events.MessageCreate][0]);
      return id;
    }
  };
}

let sequence = 400000000000000000n;

export async function privateMode(adapter: DiscordAdapter, actor: string, mode?: string) {
  const answer = Promise.withResolvers<ReturnType<typeof discordEditPayload>>();
  let flags = 0;
  const command = {
    id: String(++sequence), commandName: 'diswarm', guildId: guild, channelId: post, user: { id: actor },
    isChatInputCommand: () => true, isButton: () => false,
    options: {
      getSubcommand: () => 'mode',
      getString(name: string, required?: boolean) {
        assert.equal(name, 'mode');
        assert(!required);
        return mode ?? null;
      }
    },
    get deferred() { return flags !== 0; },
    deferReply: async (options: { flags: number }) => { flags = options.flags; },
    editReply: async (payload: ReturnType<typeof discordEditPayload>) => answer.resolve(payload),
    reply: async () => answer.reject(new Error('Unexpected immediate reply to /diswarm mode'))
  };
  adapter.client.emit(Events.InteractionCreate, command as unknown as ClientEvents[Events.InteractionCreate][0]);
  const payload = await withDeadline(answer.promise, 10000, 'Missing mode response');
  assert.equal(flags, MessageFlags.Ephemeral);
  assert.deepEqual(payload.allowedMentions.parse, []);
  return { body: JSON.stringify(payload.components), files: payload.files };
}

type Options = { message?: string; actor?: string; channel?: string; id?: string; fields?: Array<string | string[]>; privateSource?: boolean; guildId?: string };
type Response = { flags?: number; content?: string; components?: unknown[] };

export function press(adapter: DiscordAdapter, customId: string, options: Options = {}) {
  const response = { id: options.id ?? String(++sequence), messages: [] as Response[], modal: '', form: undefined as ReturnType<ModalBuilder['toJSON']> | undefined, deferred: false };
  const record = async (payload: Response) => { response.messages.push(payload); };
  const interaction = {
    id: response.id, customId, channelId: options.channel ?? post, guildId: options.guildId ?? guild, user: { id: options.actor ?? owner, username: 'Tester' },
    message: { id: options.message, flags: { has: (f: MessageFlags) => f === MessageFlags.Ephemeral && !!options.privateSource } },
    isChatInputCommand: () => false, isButton: () => !options.fields, isModalSubmit: () => !!options.fields, isFromMessage: () => true,
    get deferred() { return response.deferred; },
    deferUpdate: async () => { response.deferred = true; },
    reply: record, followUp: record, editReply: record, update: record,
    showModal: async (modal: ModalBuilder) => { response.form = modal.toJSON(); response.modal = response.form.custom_id; },
    fields: {
      getTextInputValue: (i: string) => {
        const value = options.fields?.[Number(i)];
        assert(typeof value === 'string');
        return value;
      },
      getStringSelectValues: (i: string) => {
        const value = options.fields?.[Number(i)];
        assert(Array.isArray(value));
        return value;
      }
    }
  };
  adapter.client.emit(Events.InteractionCreate, interaction as unknown as ClientEvents[Events.InteractionCreate][0]);
  return response;
}

type Component = { components?: Component[]; label?: string; custom_id?: string };

export function buttonId(card: string, label: string) {
  const find = (value: Component): string | undefined => {
    if (value.label === label) return value.custom_id;
    return value.components?.map(find).find(Boolean);
  };
  const id = find({ components: JSON.parse(card) });
  assert(id, 'Missing button ' + label);
  return id;
}
