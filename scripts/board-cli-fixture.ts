import { boardCli } from '../src/board-service.js';

export function boardCommands(directory: string | (() => string)) {
  return (...args: string[]) => {
    const stateDir = typeof directory === 'string' ? directory : directory();
    return boardCli(stateDir, args).then(JSON.parse);
  };
}

export function credentialCommands<T>(run: (...args: string[]) => Promise<T>, key: string, ...prefix: string[]) {
  return (...args: string[]) => run(...prefix, ...args, '--credential-file', key);
}

export function releaseBoardCommands(executable: string, cwd: string, config: string) {
  return async (...args: string[]) => {
    const cmd = Bun.spawn([executable, 'board', ...args], {
      cwd,
      env: { PATH: '/usr/bin:/bin', DISWARM_CONFIG: config },
      stdout: 'pipe',
      stderr: 'pipe'
    });
    const [out, err, code] = await Promise.all([
      new Response(cmd.stdout).text(),
      new Response(cmd.stderr).text(),
      cmd.exited
    ]);
    if (code) throw new Error(err.trim());
    return JSON.parse(out);
  };
}
