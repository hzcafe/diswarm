import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { boardCli } from './board-service.js';
import { taskResult, type Task } from './board.js';
import { boardRunUsage } from './board-usage.js';

export { boardRunUsage };

type BoardCall = <T>(command: string[], signal?: AbortSignal) => Promise<T>;
type Settle = (action: string, detail?: string) => Promise<Task>;
type ChildOutcome = { code: number; reason?: string };
type Interruption = { code: number; readonly signal: AbortSignal; dispose: () => void };

const workerOptions = {
  ready: { type: 'boolean' }, label: { type: 'string', multiple: true }, from: { type: 'string', multiple: true }, wait: { type: 'boolean' }, 'wait-seconds': { type: 'string' }, profile: { type: 'string' }, 'credential-file': { type: 'string' }, result: { type: 'string' }
} as const;
type WorkerValues = ReturnType<typeof parseArgs<{ options: typeof workerOptions; allowPositionals: true }>>['values'];

const passedEnv = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'XDG_STATE_HOME', 'DISWARM_CONFIG', 'DISCORDEX_CONFIG'];

function validWorkerArgs(values: WorkerValues, positionals: string[]) {
  if (values.ready) return positionals.length === 0;
  return positionals.length === 1 && !values.from && !values.label && !values.wait && !values['wait-seconds'];
}

function parseWorkerArgs(args: string[]) {
  const separator = args.indexOf('--');
  const command = separator < 0 ? undefined : args[separator + 1];
  if (!command) throw new Error(boardRunUsage);
  const { values, positionals } = parseArgs({ args: args.slice(0, separator), allowPositionals: true, options: workerOptions });
  if (!validWorkerArgs(values, positionals)) throw new Error(boardRunUsage);
  return { values, positionals, command, commandArgs: args.slice(separator + 2) };
}

function readyClaimArgs(values: WorkerValues) {
  return ['--ready', ...(values.label ?? []).flatMap(label => ['--label', label]), ...(values.from ?? []).flatMap(owner => ['--from', owner]), ...(values.wait ? ['--wait'] : []), ...(values['wait-seconds'] ? ['--wait-seconds', values['wait-seconds']] : [])];
}

function workerIdentity(values: WorkerValues) {
  const profile = values.profile ?? process.env.BOARD_PROFILE ?? process.env.CODEX_THREAD_ID ?? 'operator';
  const path = values['credential-file'];
  if (path && (values.profile || values.from)) throw new Error('A credentialed worker takes its own assignments');
  return { path, profile, args: path ? ['--credential-file', path] : ['--profile', profile] };
}

function workerEnv(task: Task, { path, profile }: ReturnType<typeof workerIdentity>) {
  const env: NodeJS.ProcessEnv = { BOARD_TASK: task.id };
  if (path) env.BOARD_ACTOR = task.holder ?? undefined;
  else env.BOARD_PROFILE = profile;
  for (const name of passedEnv) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}

function workerInterruption(): Interruption {
  const stop = new AbortController();
  const state: Interruption = { code: 0, signal: stop.signal, dispose: () => {} };
  const interrupt = (code: number) => { state.code = code; stop.abort(new Error('Worker interrupted')); };
  const sigint = () => interrupt(130); const sigterm = () => interrupt(143);
  state.dispose = () => { process.off('SIGINT', sigint); process.off('SIGTERM', sigterm); };
  process.on('SIGINT', sigint); process.on('SIGTERM', sigterm);
  return state;
}

async function renewLease({ call, task, lease, signal }: { call: BoardCall; task: Task; lease: string[]; signal: AbortSignal }): Promise<never> {
  let until = task.until;
  for (;;) {
    if (until === null) throw new Error('Worker lease has no expiry');
    await delay(Math.max(0, (until - Date.now()) / 3), undefined, { signal });
    const remaining = until - Date.now();
    if (remaining <= 0) throw new Error('Worker lease expired');
    const renewed = await call<Task>(['renew', ...lease], AbortSignal.any([signal, AbortSignal.timeout(remaining)]));
    until = renewed.until;
  }
}

async function observeLease(call: BoardCall, lease: string[], signal: AbortSignal): Promise<never> {
  const current = await call<{ state: string }>(['watch-lease', ...lease], signal);
  throw new Error('Worker lost its claim; task is ' + current.state);
}

function childExit(child: ChildProcess) {
  return new Promise<ChildOutcome>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, killed) => resolve(killed
      ? { code: 128 + constants.signals[killed], reason: `Killed by ${killed}` }
      : { code: code ?? 0, reason: code ? `Exited with code ${code}` : undefined }));
  });
}

async function killChild(child: ChildProcess, exit: Promise<ChildOutcome>) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, 'SIGKILL'); }
  catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error; }
  await exit.catch(() => {});
}

async function releaseQuietly(settle: Settle) {
  try { await settle('release'); }
  catch (error) {
    if (!(error instanceof Error && error.message.includes('no longer yours'))) console.error('Could not release worker lease:', error);
  }
}

type WorkJob = {
  call: BoardCall; task: Task; interruption: Interruption; env: NodeJS.ProcessEnv;
  command: string; commandArgs: string[]; result: string;
};

async function workTask({ call, task, interruption, env, command, commandArgs, result }: WorkJob): Promise<number> {
  const lease = [task.id, String(task.epoch)];
  const settle: Settle = (action, detail) => call<Task>([action, ...lease, ...(detail === undefined ? [] : [detail])]);
  if (interruption.code) { await settle('release'); return interruption.code; }
  const monitor = new AbortController();
  const signal = AbortSignal.any([interruption.signal, monitor.signal]);
  let child: ChildProcess;
  try { child = spawn(command, commandArgs, { detached: true, stdio: 'inherit', env }); }
  catch (error) { await settle('release'); throw error; }
  const exit = childExit(child);
  let outcome: ChildOutcome;
  try {
    outcome = await Promise.race([exit, renewLease({ call, task, lease, signal }), observeLease(call, lease, signal)]);
  } catch (error) {
    monitor.abort();
    await killChild(child, exit);
    await releaseQuietly(settle);
    if (interruption.code) return interruption.code;
    throw error;
  } finally { monitor.abort(); }
  if (interruption.code) { await settle('release'); return interruption.code; }
  if (outcome.reason) await settle('fail', outcome.reason);
  else await settle('complete', result);
  return outcome.code;
}

export async function runBoardWorker(dir: string, args: string[]): Promise<number> {
  const { values, positionals, command, commandArgs } = parseWorkerArgs(args);
  const result = taskResult(values.result);
  const identity = workerIdentity(values);
  const call: BoardCall = async <T>(board: string[], signal?: AbortSignal): Promise<T> =>
    JSON.parse(await boardCli(dir, [...board, ...identity.args], signal));
  const claimArgs = values.ready ? readyClaimArgs(values) : positionals;
  const interruption = workerInterruption();
  try {
    let task: Task;
    try { task = await call<Task>(['claim', ...claimArgs], interruption.signal); }
    catch (error) { if (interruption.code) return interruption.code; throw error; }
    return await workTask({ call, task, interruption, env: workerEnv(task, identity), command, commandArgs, result });
  } finally { interruption.dispose(); }
}
