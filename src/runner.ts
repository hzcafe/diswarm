import type { Bridge } from './bridge.js';
import type { CodexClient } from './codex.js';
import type { Store } from './store.js';

/** Coordinate CLI startup with signals, including a signal during Discord login. */
export interface BridgeRunnerParts {
  codex: Pick<CodexClient, 'start' | 'stop'>;
  discord: { login(token: string): Promise<void>; quiesce(): Promise<void>; close(): Promise<void> };
  bridge: Pick<Bridge, 'start' | 'stop'>;
  store: Pick<Store, 'close'>;
  prepare: () => Promise<void>;
  connect: () => void;
}

export function bridgeRunner(parts: BridgeRunnerParts) {
  const { codex, discord, bridge, store, prepare, connect } = parts;
  let stopping = false;
  const stopped = () => stopping;
  let startup: Promise<void> | undefined;
  let cleanup: Promise<void> | undefined;
  let login: Promise<void> | undefined;
  return {
    start(token: string): Promise<void> {
      if (startup) return startup;
      startup = (async () => {
        if (stopped()) return;
        await prepare();
        if (stopped()) return;
        login = discord.login(token);
        await login;
        if (stopped()) return;
        connect(); bridge.start(); codex.start();
      })();
      return startup;
    },
    stop(): Promise<void> {
      stopping = true;
      return cleanup ??= (async () => {
        // A login still in flight would otherwise bring a destroyed client back to life.
        await login?.catch(() => {});
        const errors: unknown[] = [];
        // Discord stops taking input first and disconnects last, so a session's last word, such as a paused turn, is still posted.
        for (const close of [() => codex.stop(), () => discord.quiesce(), () => bridge.stop(), () => discord.close(), () => store.close()]) {
          try { await Promise.resolve(close()); } catch (error) { errors.push(error); }
        }
        if (errors.length) throw new AggregateError(errors, 'Bridge shutdown failed');
      })();
    },
  };
}
