import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { boardCli } from './board-service.js';
import type { Task } from './board.js';

export const boardRunUsage = 'diswarm board run (ID | --ready [--label KEY=VALUE ...] [--from OWNER ...] [--wait | --wait-seconds N]) [--profile NAME | --credential-file PATH] [--result TEXT] -- PROGRAM [ARG ...]';

export async function runBoardWorker(dir: string, args: string[]): Promise<number> {
  const separator = args.indexOf('--');
  if (separator < 0 || !args[separator + 1]) throw new Error(boardRunUsage);
  const { values, positionals } = parseArgs({ args: args.slice(0, separator), allowPositionals: true, options: {
    ready: { type: 'boolean' }, label: { type: 'string', multiple: true }, from: { type: 'string', multiple: true }, wait: { type: 'boolean' }, 'wait-seconds': { type: 'string' }, profile: { type: 'string' }, 'credential-file': { type: 'string' }, result: { type: 'string' }
  } });
  if (values.ready ? positionals.length !== 0 : positionals.length !== 1 || values.from || values.label || values.wait || values['wait-seconds']) throw new Error(boardRunUsage);
  if (values.result && values.result.length > 2000) throw new Error('Task result exceeds 2000 characters');
  const profile = values.profile ?? process.env.BOARD_PROFILE ?? process.env.CODEX_THREAD_ID ?? 'operator';
  const path = values['credential-file'];
  if (path && (values.profile || values.from)) throw new Error('A credentialed worker takes its own assignments');
  const identity = path ? ['--credential-file',path] : ['--profile',profile];
  const call = async <T>(command: string[], signal?: AbortSignal): Promise<T> =>
    JSON.parse(await boardCli(dir, [...command, ...identity], signal));
  const claimArgs = values.ready ? ['--ready', ...(values.label ?? []).flatMap(label => ['--label', label]), ...(values.from ?? []).flatMap(owner => ['--from', owner]), ...(values.wait ? ['--wait'] : []), ...(values['wait-seconds'] ? ['--wait-seconds',values['wait-seconds']] : [])] : positionals;
  const stop = new AbortController();
  let interrupted = 0;
  const interrupt = (code: number) => { interrupted = code; stop.abort(new Error('Worker interrupted')); };
  const sigint = () => interrupt(130), sigterm = () => interrupt(143);
  process.on('SIGINT', sigint); process.on('SIGTERM', sigterm);
  try {
    let task: Task;
    try { task = await call<Task>(['claim', ...claimArgs], stop.signal); }
    catch (error) { if (interrupted) return interrupted; throw error; }
    const lease = [task.id, String(task.epoch)];
    const settle = (action: string, ...result: string[]) => call<Task>([action, ...lease, ...result]);
    const monitor = new AbortController();
    const signal = AbortSignal.any([stop.signal, monitor.signal]);
    const renew = async (): Promise<never> => {
      let until = task.until!;
      for (;;) {
        await delay(Math.max(0, (until - Date.now()) / 3), undefined, { signal });
        const remaining = until - Date.now();
        if (remaining <= 0) throw new Error('Worker lease expired');
        const renewed = await call<Task>(['renew', ...lease], AbortSignal.any([signal, AbortSignal.timeout(remaining)]));
        until = renewed.until!;
      }
    };
    const observe = async (): Promise<never> => {
      const current=await call<{state:string}>(['watch-lease',...lease],signal);
      throw new Error('Worker lost its claim; task is '+current.state);
    };
    if (interrupted) { await settle('release'); return interrupted; }
    const env: NodeJS.ProcessEnv = { BOARD_TASK: task.id };
    if (path) env.BOARD_ACTOR = task.holder ?? undefined;
    else env.BOARD_PROFILE = profile;
    for (const name of ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'XDG_STATE_HOME', 'DISWARM_CONFIG', 'DISCORDEX_CONFIG']) {
      if (process.env[name] !== undefined) env[name] = process.env[name];
    }
    let child;
    try { child = spawn(args[separator + 1]!, args.slice(separator + 2), { detached: true, stdio: 'inherit', env }); }
    catch (error) { await settle('release'); throw error; }
    const exit = new Promise<{ code: number; reason?: string }>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, killed) => resolve(killed
        ? { code: 128 + constants.signals[killed], reason: `Killed by ${killed}` }
        : { code: code!, reason: code ? `Exited with code ${code}` : undefined }));
    });
    let outcome;
    try {
      outcome = await Promise.race([exit, renew(), observe()]);
    } catch (error) {
      monitor.abort();
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (killError) { if ((killError as NodeJS.ErrnoException).code !== 'ESRCH') throw killError; }
        await exit.catch(() => {});
      }
      try { await settle('release'); }
      catch (releaseError) {
        if (!(releaseError instanceof Error && releaseError.message.includes('no longer yours'))) console.error('Could not release worker lease:', releaseError);
      }
      if (interrupted) return interrupted;
      throw error;
    } finally { monitor.abort(); }
    if (interrupted) { await settle('release'); return interrupted; }
    if (outcome.reason) await settle('fail', outcome.reason);
    else await settle('complete', values.result ?? '');
    return outcome.code;
  } finally { process.off('SIGINT', sigint); process.off('SIGTERM', sigterm); }
}
