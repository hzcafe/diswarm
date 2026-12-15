export const mention = /^<@!?([1-9]\d{16,19})>$/;

function recipient(args: string[], bot: string, publisher?: string) {
  if (args[0] !== 'ask') return { inboxBot: bot };
  args.shift();
  const member = args.shift()?.match(mention)?.[1];
  if (!publisher || !member || new Set([publisher, bot, member]).size !== 3) return undefined;
  return { inboxBot: bot, inboxFor: member };
}

export function inboxTarget(args: string[], author: { actor: string; bot?: boolean }) {
  if (args[0] !== 'via') return {};
  args.shift();
  const bot = args.shift()?.match(mention)?.[1];
  return bot ? recipient(args, bot, author.bot ? author.actor : undefined) : undefined;
}
