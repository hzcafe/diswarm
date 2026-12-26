import { MessageFlags, type ChatInputCommandInteraction, type Message } from 'discord.js';

// Interactions built by hand, as the tests build them, can lack the newer discord.js
// helpers. These read a helper only when the object has it.

export const hasAutocomplete = (input: object) => 'isAutocomplete' in input;
export const hasSelectMenu = (input: object) => 'isStringSelectMenu' in input;

type Options = ChatInputCommandInteraction['options'];

export function subcommandGroup(options: Options): string | null | undefined {
  return 'getSubcommandGroup' in options ? options.getSubcommandGroup(false) : undefined;
}

export function booleanOption(options: Options, name: string): boolean | null | undefined {
  return 'getBoolean' in options ? options.getBoolean(name) : undefined;
}

/** Whether a message is private to its reader. A partial message can arrive without flags. */
export function ephemeral(message: { flags?: Message['flags'] } | null | undefined): boolean | undefined {
  return message?.flags?.has(MessageFlags.Ephemeral);
}
