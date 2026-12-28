import { withDeadline } from './deadline.js';
import { messageUuid, type ClaudeCore, type Live } from './claude-sdk-state.js';
import type { Binding } from './types.js';

/** True when the text starts with a slash command this Claude process lists, such as `/goal` or a skill. */
export async function isCommand(core: ClaudeCore, live: Live, text: string): Promise<boolean> {
  const name = /^\/([A-Za-z0-9][\w:.-]*)(?:\s|$)/.exec(text)?.[1];
  if (!name) return false;
  live.commands ??= (async () => {
    try {
      const commands = await withDeadline(live.query.supportedCommands(), 5000);
      return new Set(commands.map(c => c.name));
    } catch (error) {
      core.log('Claude slash commands: ' + String(error));
      live.commands = undefined;
      return new Set<string>();
    }
  })();
  return (await live.commands).has(name);
}

/** Confirm uncertain inputs that Claude's saved history holds, as Codex history confirms one. */
export async function confirmFromHistory(core: ClaudeCore, binding: Binding, ids: string[]): Promise<void> {
  try {
    const received = await core.sdk.received(core.nativeIn(binding), binding.cwd);
    const confirmed = ids.filter(id => received.has(messageUuid(id)));
    if (!confirmed.length) return;
    await core.host.serial(async () => {
      if (core.stopped) return;
      for (const id of confirmed) if (core.store.input(id)?.state === 'unknown') core.store.confirmInput(id);
      void core.host.flush();
    });
  } catch (error) { core.log('Claude history for ' + binding.threadId + ': ' + String(error)); }
}
